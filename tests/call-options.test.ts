// timeoutMs and restrictPermissions of a call to an APP.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const cli = (args: string[]) => new Promise<{code: number; out: string; err: string}>(resolve =>
  execFile('python3', ['src/pappai', ...args], (e, out, err) => resolve({code: e ? (e as any).code ?? 1 : 0, out, err})));

test('the caller shortens a call, never prolongs it', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const app = await w.app({handlers: {slow: {...sh('sleep 3'), concurrency: 1}}, features: {'x.slow': method('slow'), 'x.short': method('slow', {timeoutMs: 300})}});
  const timed = async (name: string, timeoutMs: number) => {
    const at = Date.now();
    const {error} = await w.owner.req('call', {node: app, method: name, input: {}, timeoutMs});
    return {code: error?.code, ms: Date.now() - at};
  };
  const own = await timed('x.slow', 300);
  assert.equal(own.code, 'pappai.timeout');
  assert.ok(own.ms < 2500, String(own.ms));
  const authors = await timed('x.short', 60_000);
  assert.equal(authors.code, 'pappai.timeout');
  assert.ok(authors.ms < 2500, String(authors.ms));
  // Waiting in the queue counts.
  const first = w.owner.call(app, 'x.slow');
  assert.equal((await timed('x.slow', 300)).code, 'pappai.timeout');
  assert.deepEqual((await first).result, {});
});

test('pappai call --timeout and --restrict', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  const app = await w.app({handlers: {slow: sh('sleep 3'), ok: sh('true')}, features: {'x.slow': method('slow'), 'x.ok': method('ok')}});
  const weak = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: app, methods: 'x.slow'}]}).id;
  const slow = await cli(['--socket', path, 'call', app, 'x.slow', '--timeout', '300']);
  assert.equal(JSON.parse(slow.err).code, 'pappai.timeout');
  assert.equal((await cli(['--socket', path, 'call', app, 'x.ok', '--timeout', 'soon'])).code, 2);
  assert.equal((await cli(['--socket', path, 'call', app, 'x.ok'])).code, 0);
  assert.equal(JSON.parse((await cli(['--socket', path, 'call', app, 'x.ok', '--restrict', weak])).err).code, 'pappai.permission_denied');
});

test('restrictPermissions on an APP: the caller stays from, the APP learns who restricts it', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const app = await w.app({handlers: {meta: sh('cat', {stdout: 'json', stdin: {$json: {$: 'call'}}})}, features: {'x.meta': method('meta'), 'x.other': method('meta')}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a', permissions: []}).id;
  const author = w.ctx.tree.create('~', 'user', {name: 'l', account: 'b', permissions: null}).id;
  const lease = (await w.owner.call(`${author}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: [{node: app, methods: 'x.meta'}]})).result.id;
  const cronId = w.ctx.tree.create('~', 'app', {name: 'cron', permissions: null}).id;
  const cron = w.open(cronId);
  const meta = (await cron.req('call', {node: app, method: 'x.meta', input: {}, restrictPermissions: [lease, author, lease]})).result;
  assert.equal(meta.from, cronId);
  assert.equal(meta.lease, null);
  assert.deepEqual(meta.restrictedBy, [{id: lease, type: 'lease', lessor: author}, {id: author, type: 'user'}]);
  assert.deepEqual((await cron.req('call', {node: app, method: 'x.meta', input: {}})).result.restrictedBy, []);
  assert.equal((await cron.req('call', {node: app, method: 'x.other', input: {}, restrictPermissions: [lease]})).error.code, 'pappai.permission_denied');
  assert.ok((await cron.req('call', {node: app, method: 'x.other', input: {}, restrictPermissions: [author]})).result);
});
