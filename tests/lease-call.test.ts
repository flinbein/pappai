import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const cli = (args: string[], stdin = '') => new Promise<{code: number; out: string; err: string}>(resolve => {
  const p = execFile('python3', ['src/pappai', ...args], (e, out, err) => resolve({code: e ? (e as any).code ?? 1 : 0, out, err}));
  p.stdin!.end(stdin);
});

test('pappai call --read lends a file for the duration of the call', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  const reader = await w.app({handlers: {read: sh('pappai --as "$LEASE" files read /tmp/in.txt', {stdout: 'text', env: {LEASE: '{{call.lent}}'}})},
    features: {'x.read': method('read', {lease: true})}});
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: reader, methods: true}]}).id;
  const tmp = join(w.dir, 't', user);
  mkdirSync(tmp, {recursive: true});
  writeFileSync(join(tmp, 'in.txt'), 'LENT');
  const r = await cli(['--socket', path, '--as', user, 'call', reader, 'x.read', '--read', '/tmp/in.txt']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out || 'null'), 'LENT', r.err + r.out);
  assert.deepEqual(w.ctx.leases.ofLessor(user), [], 'the lease ends with the call');
  const rpc = await cli(['--socket', path, '--as', user, 'call', reader, 'x.read', '--lease', '{"rpc": true}']);
  assert.equal(JSON.parse(rpc.err).code, 'pappai.permission_denied', 'rpc needs the lend permit');
  const plain = await cli(['--socket', path, '--as', user, 'call', reader, 'x.read']);
  assert.notEqual(plain.code, 0, 'without the lease the handler cannot read the file');
});

test('no ephemeral lease through a lease', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const target = await w.app({handlers: {ok: sh('true')}, features: {'x.ok': method('ok', {lease: true})}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}, {node: target, methods: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true})).result.id;
  const H = w.open(holder);
  await H.req('as', {node: lease});
  assert.deepEqual((await H.req('call', {node: target, method: 'x.ok', input: {}})).result, {});
  assert.equal((await H.req('call', {node: target, method: 'x.ok', input: {}, lease: {files: true}})).error.code, 'pappai.permission_denied');
});

const META = (extra: object = {}) => ({handlers: {meta: sh('cat', {stdout: 'json', stdin: {$json: {$: 'call'}}})}, features: {'x.meta': method('meta', extra)}});

test('a string lease is refused', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const target = await w.app(META({lease: 'What to pass.'}));
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: target, methods: true, lease: true}]}).id;
  const id = (await w.owner.call(`${user}/+`, '$.new.lease', {name: 'l', to: [target], files: {open: []}})).result.id;
  const r = await w.open(user).req('call', {node: target, method: 'x.meta', input: {}, lease: id});
  assert.equal(r.error?.code, 'pappai.invalid_input', JSON.stringify(r));
  assert.equal(r.error.message, 'lease is an object {files?, rpc?, exec?, delegate?}');
  assert.equal(r.error.data.path, '/lease');
});

test('the lent lease comes as call.lent, call.lease stays null', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const target = await w.app(META({lease: true}));
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: target, methods: true}]}).id;
  const r = await w.open(user).req('call', {node: target, method: 'x.meta', input: {}, lease: {files: {open: []}}});
  assert.equal(typeof r.result?.lent, 'string', JSON.stringify(r));
  assert.deepEqual([r.result.lease, r.result.holder, r.result.from], [null, null, user]);
  assert.equal((await w.open(user).call(target, 'x.meta')).result.lent, null);
});

test('pappai call --lease takes JSON only', {skip: !linux}, async () => {
  for (const value of ['abc', '"abc"', '[1]']) {
    const r = await cli(['--socket', '/nonexistent', 'call', 'N', 'x.y', '--lease', value]);
    assert.equal(r.code, 2);
    assert.match(r.err, /--lease takes JSON/);
  }
});

test('a lease for a method that does not declare one is refused', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const target = await w.app(META());
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: target, methods: true}]}).id;
  const c = w.open(user);
  for (const name of ['x.meta', '$.app.get']) {
    const r = await c.req('call', {node: target, method: name, input: {}, lease: {files: {open: []}}});
    assert.equal(r.error?.code, 'pappai.invalid_input', JSON.stringify(r));
    assert.equal(r.error.message, 'The method does not accept a lease');
    assert.equal(r.error.data.path, '/lease');
  }
  assert.deepEqual(w.ctx.leases.ofLessor(user), []);
  const none = w.open(w.ctx.tree.create('~', 'user', {name: 'n', account: 'b', permissions: []}).id);
  assert.equal((await none.req('call', {node: target, method: 'x.meta', input: {}, lease: {}})).error.code, 'pappai.permission_denied', 'no oracle without the right to call');
});

// first adds second to the lease of its call; second works through it and tries to pass it on.
async function chain(t: any, lend: object, {mayLend = true} = {}) {
  const w = appWorld(); t.after(() => w.stopAll());
  const env = {L: '{{input.lease}}', T: '{{input.third}}'};
  const third = await w.app(META());
  const second = await w.app({handlers: {
    work: sh('pappai --as "$L" run /bin/sh -c "echo through-the-lease"', {stdout: 'text', env}),
    hold: sh('pappai --as "$L" run /bin/sh -c "sleep 61.7" & echo $! > /tmp/started; wait $!', {env}),
    pass: sh('pappai call "$L" \'$.lease.holders.add\' "{\\"node\\":\\"$T\\"}" 2>&1 || true', {stdout: 'text', env}),
  }, features: {'x.work': method('work'), 'x.hold': method('hold'), 'x.pass': method('pass')}});
  const script = 'pappai call "$L" \'$.lease.holders.add\' "{\\"node\\":\\"$S\\"}" 2>&1 >/dev/null || exit 0; pappai call "$S" "x.$DO" "{\\"lease\\":\\"$L\\",\\"third\\":\\"$T\\"}"';
  const first = await w.app({handlers: {go: sh(script, {stdout: 'text', env: {L: '{{call.lent}}', S: '{{input.second}}', T: '{{input.third}}', DO: '{{input.do}}'}})}, features: {'x.go': method('go', {lease: true})}});
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: first, methods: true, ...(mayLend ? {lease: true} : {})}]}).id;
  const c = w.open(user);
  return {w, second, user, c, go: (what: string) => c.req('call', {node: first, method: 'x.go', input: {second, third, do: what}, lease: lend})};
}
const ALL = {files: true, rpc: true, exec: true};

test('with delegate the target passes the lease of the call on, one step', {skip: !linux}, async t => {
  const x = await chain(t, {...ALL, delegate: 1});
  const r = await x.go('work');
  assert.match(r.result ?? JSON.stringify(r), /through-the-lease/);
  assert.match((await x.go('pass')).result, /permission_denied/);
  assert.deepEqual(x.w.ctx.leases.ofLessor(x.user), []);
});

test('without delegate the lease of a call stays with its target', {skip: !linux}, async t => {
  for (const lend of [ALL, {...ALL, delegate: false}]) {
    const r = await (await chain(t, lend)).go('work');
    assert.match(r.result ?? JSON.stringify(r), /permission_denied/);
  }
});

test('the end of the call takes the lease from everybody and ends their processes', {skip: !linux}, async t => {
  const x = await chain(t, {...ALL, delegate: 1});
  void x.go('hold');
  const until = async (what: string, fn: () => boolean) => { for (let i = 0; i < 500; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 20)); } assert.fail(what); };
  const sleeps = () => readdirSync('/proc').some(p => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'latin1') === 'sleep\x0061.7\0'; } catch { return false; } });
  await until('the process of the second holder', sleeps);
  x.c.conn.close();
  await until('its end', () => !sleeps());
  await until('the end of the lease', () => !x.w.ctx.leases.ofLessor(x.user).length);
});

test('delegate needs the lend permit and is refused through a lease', {skip: !linux}, async t => {
  const x = await chain(t, {files: {open: []}, delegate: 1}, {mayLend: false});
  assert.equal((await x.go('work')).error?.code, 'pappai.permission_denied');
  const w = appWorld(); t.after(() => w.stopAll());
  const target = await w.app(META({lease: true}));
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: [holder, target], lease: true}, {node: target, methods: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true, files: {open: []}})).result.id;
  const H = w.open(holder);
  await H.req('as', {node: lease});
  assert.equal((await H.req('call', {node: target, method: 'x.meta', input: {}, lease: {files: {open: []}, delegate: 1}})).error?.code, 'pappai.permission_denied');
  assert.equal((await H.req('call', {node: target, method: 'x.meta', input: {}, lease: {files: {open: []}, delegate: 'x'}})).error?.code, 'pappai.permission_denied');
});
