import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AppsRuntime } from '../src/apps.ts';
import { createContext } from '../src/context.ts';
import { builtinOps } from '../src/ops.ts';
import { bwrapArgs, pinPath } from '../src/sandbox.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// A lessor USER that may lend to a holder USER; the holder may lend onwards under a schema permit.
function world() {
  const w = appWorld();
  const third = w.ctx.tree.create('~', 'user', {name: 'third', account: 'a3', permissions: []}).id;
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1',
    permissions: [{node: third, lease: {type: 'object', required: ['exec'], properties: {exec: {const: false}}}}]}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}, {node: '~/**', methods: true}, {network: true}]}).id;
  const admin = w.ctx.tree.create('~', 'user', {name: 'admin', account: 'a4', permissions: [{node: '~/**', methods: true}]}).id;
  const tmp = join(w.dir, 't', lessor);
  mkdirSync(tmp, {recursive: true});
  const lease = async (input: object) => {
    const r = await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], ...input});
    if (r.error) throw new Error(JSON.stringify(r.error));
    return r.result.id as string;
  };
  const through = async (id: string) => { const c = w.open(holder); assert.equal((await c.req('as', {node: id})).result.id, lessor); return c; };
  const shell = async (c: Awaited<ReturnType<typeof through>>, script: string) => {
    const r = await c.req('run', {argv: ['sh', '-c', script]});
    return r.error ? r.error.code : r.result.exitCode;
  };
  return {...w, third, holder, lessor, admin, tmp, lease, through, shell};
}

test('a holder adding a holder is checked against a schema lend permit with the lease as data', async t => {
  const w = world(); t.after(() => w.stopAll());
  const H = w.open(w.holder);
  const plain = await w.lease({delegate: true});
  assert.deepEqual((await H.call(plain, '$.lease.holders.add', {node: w.third})).result, {}, 'the schema matches a lease without exec');
  const withExec = await w.lease({delegate: true, files: true, exec: true});
  assert.equal((await H.call(withExec, '$.lease.holders.add', {node: w.third})).error.code, 'pappai.permission_denied', 'and refuses one with exec');
});

test('only the lessor sets delegate; administrators keep the other fields', async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({});
  const A = w.open(w.admin);
  assert.equal((await A.call(id, '$.lease.set', {delegate: true})).error.code, 'pappai.permission_denied');
  assert.deepEqual((await A.call(id, '$.lease.set', {expires: new Date(Date.now() + 3600_000).toISOString()})).result, {});
  assert.deepEqual((await w.open(w.lessor).call(id, '$.lease.set', {delegate: true})).result, {});
  assert.equal(w.ctx.leases.get(id)!.delegate, true);
});

test('an expired lease is refused at once, before the expiry timer', async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({rpc: true, expires: new Date(Date.now() + 3600_000).toISOString()});
  w.ctx.db.prepare('UPDATE leases SET expires = ? WHERE node_id = ?').run(Date.now() - 1, id);
  assert.throws(() => w.ctx.leases.check(id), (e: any) => e.code === 'pappai.lease_revoked');
  assert.equal(w.ctx.leases.get(id), undefined, 'and revoked');
});

test('lessors without leases are not remembered; bind: "app" goes only when a running APP stops, across restarts', async t => {
  const w = world(); t.after(() => w.stopAll());
  for (let i = 0; i < 20; i++) w.ctx.bus.emit(w.ctx.tree.create('~', 'app', {name: `a${i}`}).id, '$.lifecycle.changed', {status: 'stopped'});
  assert.equal(w.ctx.leases.lessorsDown, 0, 'nothing is remembered for lessors without leases');
  const app = w.ctx.tree.create('~', 'app', {name: 'L', permissions: [{node: w.holder, lease: true}]}).id;
  const bound = (await w.owner.call(`${app}/+`, '$.new.lease', {name: 'b', to: [w.holder], bind: 'app'})).result.id;
  w.ctx.bus.emit(app, '$.lifecycle.changed', {status: 'stopped'});
  assert.ok(w.ctx.leases.get(bound), 'created while the APP was down: a repeated stop is not a stop');
  // A restart rebuilds the state from the database.
  const ctx2 = createContext(w.ctx.db, {config: w.ctx.config});
  ctx2.apps = new AppsRuntime(ctx2, builtinOps);
  t.after(() => ctx2.leases.close());
  ctx2.bus.emit(app, '$.lifecycle.changed', {status: 'error'});
  assert.ok(ctx2.leases.get(bound));
  w.ctx.tree.setStatus(app, 'running');
  ctx2.bus.emit(app, '$.lifecycle.changed', {status: 'running'});
  w.ctx.tree.setStatus(app, 'stopped');
  ctx2.bus.emit(app, '$.lifecycle.changed', {status: 'stopped'});
  assert.equal(ctx2.leases.get(bound), undefined, 'a running APP that stops takes its bound leases');
  assert.equal(ctx2.leases.lessorsDown, 0, 'and is forgotten with its last lease');
});

test('pinPath binds only what was checked: no links, by descriptor', {skip: process.platform !== 'linux'}, async t => {
  const w = world(); t.after(() => w.stopAll());
  writeFileSync(join(w.tmp, 'real'), 'R');
  symlinkSync(join(w.tmp, 'real'), join(w.tmp, 'link'));
  mkdirSync(join(w.tmp, 'd'));
  symlinkSync(join(w.tmp, 'd'), join(w.tmp, 'dl'));
  writeFileSync(join(w.tmp, 'd', 'f'), 'F');
  assert.ok(pinPath(join(w.tmp, 'real')) > 2);
  assert.throws(() => pinPath(join(w.tmp, 'link')), (e: any) => e.data?.reason === 'unsafe_path');
  assert.throws(() => pinPath(join(w.tmp, 'dl', 'f')), (e: any) => e.data?.reason === 'unsafe_path', 'a link in a parent');
  const args = bwrapArgs({node: 'n', plan: [], tmp: {size: 1024}, network: false, cwd: '/tmp', env: {}, forward: [{src: '/x', dst: '/tmp/x', mode: 'ro', fd: 4}], masks: [{path: '/tmp/x/s', file: false}]});
  assert.deepEqual(args.slice(args.indexOf('--size'), args.indexOf('--size') + 3), ['--size', '1024', '--tmpfs']);
  assert.ok(args.join(' ').includes('--ro-bind-fd 4 /tmp/x --tmpfs /tmp/x/s'));
});

test('a lease process gets a sized tmpfs as /tmp; exclusions of /tmp keys are hidden', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  mkdirSync(join(w.tmp, 'dir', 'secret'), {recursive: true});
  writeFileSync(join(w.tmp, 'dir', 'ok'), 'OK');
  writeFileSync(join(w.tmp, 'dir', 'secret', 's'), 'S');
  writeFileSync(join(w.tmp, 'dir', 'hidden.txt'), 'H');
  const id = await w.lease({files: {open: [], keys: {d: {path: '/tmp/dir', access: 'R', exclude: ['/secret', '/hidden.txt', '/later']}}}, exec: true});
  w.ctx.tree.setLimits(id, {tmp: 1024 * 1024});
  const c = await w.through(id);
  assert.equal(await w.shell(c, 'awk \'$2=="/tmp" && $3=="tmpfs"\' /proc/mounts | grep -q size=1024k'), 0, 'tmpfs of the lease\'s size');
  assert.equal(await w.shell(c, 'grep -q OK /tmp/dir/ok && ! test -e /tmp/dir/secret/s && ! grep -q H /tmp/dir/hidden.txt'), 0);
});

test('/tmp keys of a lease made by a call\'s process name that call\'s /tmp with its tempFiles', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const reader = await w.app({handlers: {read: sh('pappai --as "$LEASE" files read /tmp/in.txt', {stdout: 'text', env: {LEASE: '{{call.lease}}'}})},
    features: {'x.read': method('read')}});
  const lease = JSON.stringify({files: {open: [], keys: {k: {path: '/tmp/in.txt', access: 'R'}}}});
  const giver = await w.app({handlers: {give: sh(`pappai call ${reader} x.read --lease '${lease}'`, {stdout: 'text', tempFiles: {'/tmp/in.txt': {content: 'TEMPFILE'}}})},
    features: {'x.give': method('give')}});
  const r = await w.owner.call(giver, 'x.give');
  assert.match(String(r.result ?? JSON.stringify(r.error)), /TEMPFILE/);
});

test('revoking a lease given to a call by ID cancels the call', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const target = await w.app({handlers: {wait: sh('sleep 30')}, features: {'x.wait': method('wait')}});
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a', permissions: [{node: target, lease: true}, {node: target, methods: true}]}).id;
  const id = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [target], files: {open: []}})).result.id;
  const L = w.open(lessor);
  const started = Date.now();
  const pending = L.req('call', {node: target, method: 'x.wait', input: {}, lease: id});
  await sleep(500);
  await w.owner.call(id, '$.node.delete');
  const r = await pending;
  assert.equal(r.error?.code, 'pappai.lease_revoked', JSON.stringify(r));
  assert.ok(Date.now() - started < 15_000);
});

test('narrowing a lease closes the streams of requests through it', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const target = await w.app({handlers: {talk: sh('sleep 30')}, features: {'x.talk': method('talk', {streams: {stdout: 'optional'}})}});
  const id = await w.lease({files: true, exec: true, rpc: true});
  const c = await w.through(id);
  const key = 's'.repeat(32);
  const pending = c.req('call', {node: target, method: 'x.talk', input: {}, streams: ['stdout'], streamKey: key});
  await sleep(200);
  let destroyed = false;
  const sock = new PassThrough() as any;
  const destroy = sock.destroy.bind(sock);
  sock.destroy = (e?: Error) => { destroyed = true; return destroy(e); };
  assert.equal(w.ctx.streams.accept(sock, {nodeId: w.holder, owner: false}, {key, channel: 'stdout'}), true);
  await sleep(500);
  assert.equal(destroyed, false, JSON.stringify(c.out));
  await w.owner.call(id, '$.files.set', {files: {open: []}});
  assert.equal(destroyed, true, 'narrowing files closed the stream');
  await w.owner.call(target, '$.lifecycle.stop');
  await pending;
});

test('narrowing exec while a launch is under way stops the process', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({files: true, exec: true});
  const c = await w.through(id);
  const started = Date.now();
  // Narrow right after the launch has checked the lease, before it registers its process.
  const check = w.ctx.leases.check.bind(w.ctx.leases);
  let narrowed = false;
  w.ctx.leases.check = (lid: string) => {
    const row = check(lid);
    if (!narrowed && new Error().stack!.includes('launch')) { narrowed = true; w.ctx.leases.set(id, {exec: false}); }
    return row;
  };
  const pending = c.req('run', {argv: ['sleep', '30'], rpc: true});
  const r = await pending;
  assert.ok(r && Date.now() - started < 15_000, 'the process did not keep running');
  assert.ok(narrowed);
  assert.notEqual(r.result?.exitCode, 0);
});
