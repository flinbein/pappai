import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AppsRuntime } from '../src/apps.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

function world() {
  const w = appWorld();
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}, {node: '~/**', methods: true}, {network: true}]}).id;
  const tmp = join(w.dir, 't', lessor);
  mkdirSync(tmp, {recursive: true});
  const lease = async (input: object) => (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], ...input})).result.id as string;
  const through = async (id: string) => { const c = w.open(holder); assert.equal((await c.req('as', {node: id})).result.id, lessor); return c; };
  return {...w, holder, lessor, tmp, lease, through};
}

test('ephemeral and process-bound leases do not survive a restart', async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({});
  w.ctx.db.prepare("UPDATE leases SET ephemeral = 1 WHERE node_id = ?").run(id);
  const ctx2 = createContext(w.ctx.db, {config: w.ctx.config});
  ctx2.apps = new AppsRuntime(ctx2, builtinOps);
  assert.equal(ctx2.tree.get(id), undefined);
});

test('a lease connection cannot change any lease', async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({rpc: true, expires: new Date(Date.now() + 3600_000).toISOString()});
  const c = await w.through(id);
  for (const [m, input] of [['$.lease.set', {expires: null}], ['$.files.set', {files: {open: [{action: 'open'}]}}], ['$.permissions.set', {permissions: null}], ['$.lifecycle.stop', {}], ['$.node.delete', {}]] as const)
    assert.equal((await c.call(id, m, input)).error?.code, 'pappai.permission_denied', m);
  assert.ok((await c.call(id, '$.lease.get')).result, 'reading stays allowed');
});

test('$.files.set withdraws the lessor\'s whole /tmp; files: true lends it again', async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({files: true});
  await w.owner.call(id, '$.files.set', {files: {open: []}});
  assert.equal((await w.owner.call(id, '$.lease.get')).result.tmp, false);
  await w.owner.call(id, '$.files.set', {files: true});
  assert.equal((await w.owner.call(id, '$.lease.get')).result.tmp, true);
});

test('streams of run and call work through a lease from the holder\'s socket', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({files: true, exec: true});
  const c = await w.through(id);
  const key = 'k'.repeat(32);
  const pending = c.req('run', {argv: ['echo', 'hi'], streams: ['stdout'], streamKey: key});
  await new Promise(r => setTimeout(r, 100));
  const sock = new PassThrough() as any;
  sock.destroy = () => {};
  assert.equal(w.ctx.streams.accept(sock, {nodeId: w.holder, owner: false}, {key, channel: 'stdout'}), true);
  assert.equal((await pending).result.exitCode, 0);
});

test('a lease key on a missing /tmp path does not block launches; RW creates the file', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const id = await w.lease({files: {open: [], keys: {out: {path: '/tmp/out.txt', access: 'RW'}, inp: {path: '/tmp/none.txt', access: 'R'}}}, exec: true});
  const c = await w.through(id);
  const r = await c.req('run', {argv: ['sh', '-c', 'echo OUT > /tmp/out.txt']});
  assert.equal(r.result?.exitCode, 0, JSON.stringify(r));
  assert.ok(existsSync(join(w.tmp, 'out.txt')));
});

test('an ephemeral lease with exec needs the lend permit', async t => {
  const w = world(); t.after(() => w.stopAll());
  const target = w.ctx.tree.create('~', 'app', {name: 't', permissions: []}).id;
  w.ctx.tree.setPermissions(w.lessor, [{node: '~/**', methods: true}]);
  await w.owner.call(target, '$.app.configure', {manifest: {handlers: {main: sh('true')}, features: {'x.y': method('main', {lease: true})}}});
  const c = w.open(w.lessor);
  assert.equal((await c.req('call', {node: target, method: 'x.y', input: {}, lease: {files: true, exec: true}})).error.code, 'pappai.permission_denied');
  writeFileSync(join(w.tmp, 'unused'), '');
});
