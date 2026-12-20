import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const cli = (args: string[]) => new Promise<{code: number; out: string; err: string}>(resolve =>
  execFile('python3', ['src/pappai', ...args], (e, out, err) => resolve({code: e ? (e as any).code ?? 1 : 0, out, err})));

test('pappai setup: a configurator writes secrets and submits a manifest through the setup lease', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  const app = w.ctx.tree.create('~', 'app', {name: 'a', permissions: []}).id;
  const manifest = JSON.stringify({handlers: {h: {run: {command: '/bin/true'}}}, features: {'x.h': {type: 'method', handler: 'h', description: 'H.'}}});
  const script = `pappai --socket ${path} --as "$PAPPAI_SETUP" secret set token abc && pappai --socket ${path} --as "$PAPPAI_SETUP" submit '${manifest}'`;
  const r = await cli(['--socket', path, 'setup', app, '--', 'sh', '-c', script]);
  assert.equal(r.code, 0, r.err + r.out);
  assert.deepEqual(JSON.parse(r.out.trim().split('\n').pop()!), {configured: true}, 'the last line is the session result');
  assert.equal(w.ctx.tree.app(app).status, 'stopped');
  assert.deepEqual(Object.keys((w.ctx.tree.app(app).manifest as any).features), ['x.h']);
  assert.deepEqual((await w.owner.call(app, '$.secrets.list')).result.secrets.map((s: any) => s.key), ['token']);
  assert.deepEqual(w.ctx.leases.ofLessor(app), [], 'the setup lease ends with the session');
  const other = w.ctx.tree.create('~', 'app', {name: 'b', permissions: []}).id;
  const none = await cli(['--socket', path, 'setup', other, '--', 'true']);
  assert.deepEqual(JSON.parse(none.out), {configured: false});
  assert.equal(w.ctx.tree.app(other).status, 'unconfigured');
  assert.deepEqual(w.ctx.leases.ofLessor(other), []);
});

test('a setup session needs the right to configure the app', async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const app = w.ctx.tree.create('~', 'app', {name: 'a', permissions: []}).id;
  const user = w.ctx.tree.create('~', 'user', {name: 'u', permissions: [{node: app, methods: '$.app.setup'}]}).id;
  assert.equal((await w.open(user).call(app, '$.app.setup')).error.code, 'pappai.permission_denied');
  const admin = w.ctx.tree.create('~', 'user', {name: 'v', permissions: [{node: app, methods: ['$.app.setup', '$.app.configure']}]}).id;
  const A = w.open(admin);
  const lease = (await A.call(app, '$.app.setup')).result.lease;
  assert.ok(lease);
  assert.equal((await A.req('as', {node: lease})).result.id, app);
  assert.deepEqual((await A.req('secret.set', {key: 'k', value: 'v'})).result, {});
  A.conn.close();
  assert.equal(w.ctx.tree.get(lease), undefined, 'closing the session connection ends it');
});

test('on an APP\'s own socket, secret writes through a setup lease go to the APP being set up', async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const { Connection } = await import('../src/connection.ts');
  const { builtinOps } = await import('../src/ops.ts');
  const target = w.ctx.tree.create('~', 'app', {name: 'target', permissions: []}).id;
  const configurator = w.ctx.tree.create('~', 'app', {name: 'configurator', permissions: [{node: target, methods: true}]}).id;
  // The configurator's own socket: built-in operations with its own operations on top, as a process socket has them.
  const out: any[] = [];
  const conn = new Connection(w.ctx, {nodeId: configurator, owner: false}, l => out.push(JSON.parse(l)), new Map([...builtinOps, ...(w.ctx.apps as any).selfOps(configurator)]));
  let n = 0;
  const req = async (method: string, params: unknown) => {
    const id = ++n;
    conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
    for (let i = 0; i < 100 && !out.some(m => m.id === id); i++) await new Promise(r => setTimeout(r, 10));
    return out.find(m => m.id === id);
  };
  const lease = (await req('call', {node: target, method: '$.app.setup', input: {}})).result.lease;
  assert.equal((await req('as', {node: lease})).result.id, target);
  assert.deepEqual((await req('secret.set', {key: 'token', value: 'abc'})).result, {});
  assert.deepEqual((await req('secret.list', {})).result.secrets.map((s: any) => s.key), ['token']);
  assert.deepEqual((await w.owner.call(target, '$.secrets.list')).result.secrets.map((s: any) => s.key), ['token']);
  assert.deepEqual((await w.owner.call(configurator, '$.secrets.list')).result.secrets, []);
  conn.close();
});
