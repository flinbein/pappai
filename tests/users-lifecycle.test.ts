// $.lifecycle of a USER: running, stopped, error; what a stop closes and refuses; rights; persistence.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { createHttpServer } from '../src/http.ts';
import { McpSession } from '../src/mcp.ts';
import { launch } from '../src/process.ts';
import { appWorld } from './apps-helpers.ts';
import { authenticator, client, firstSignIn } from './webauthn-helpers.ts';

const tick = () => new Promise(r => setTimeout(r, 30));

function world() {
  const w = appWorld();
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const ana = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id, permissions: [{node: '~/**', lease: true}]}).id;
  const bob = w.ctx.tree.create('~', 'user', {name: 'Bob', account: acc.id}).id;
  return {...w, acc, ana, bob};
}

test('a USER has $.lifecycle: running by default, stop and start, events, persisted', async t => {
  const w = world(); t.after(() => w.stopAll());
  assert.deepEqual((await w.owner.call(w.ana, '$.lifecycle.get')).result, {status: 'running', reason: null});
  const watcher = w.open('~', true);
  await watcher.req('subscriptions.add', {subscriptions: [{id: 's', node: w.ana, events: '$.lifecycle.changed'}]});
  assert.deepEqual((await w.owner.call(w.ana, '$.lifecycle.stop')).result, {status: 'stopped'});
  assert.deepEqual((await w.owner.call(w.ana, '$.lifecycle.get')).result, {status: 'stopped', reason: null});
  // A restart keeps the status.
  const again = createContext(openDatabase(join(w.dir, 'pappai.sqlite')));
  assert.equal(again.users.status(w.ana).status, 'stopped');
  assert.deepEqual((await w.owner.call(w.ana, '$.lifecycle.start')).result, {status: 'running'});
  assert.deepEqual(watcher.out.filter(m => m.method === '$.event').map(m => m.params.data.status), ['stopped', 'running']);
});

test('a stop closes the USER\'s connections and those of leases it holds; it is refused as an identity', async t => {
  const w = world(); t.after(() => w.stopAll());
  const own = w.open(w.ana);
  const other = w.open(w.bob);
  const lessor = w.ctx.tree.create('~', 'app', {name: 'l', permissions: [{node: w.ana, lease: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'x', to: [w.ana], rpc: true})).result.id;
  w.ctx.tree.setStatus(lessor, 'running');
  const through = w.open(w.ana);
  assert.ok((await through.req('as', {node: lease})).result);
  await w.owner.call(w.ana, '$.lifecycle.stop');
  await tick();
  assert.ok(own.conn.closed && through.conn.closed, 'connections acting as the USER close');
  assert.ok(!other.conn.closed, 'another USER of the account keeps its connection');
  // An owner connection switching to the USER (administrator --as, pappai mcp) is refused.
  const admin = w.open('~', true);
  const r = await admin.req('as', {node: w.ana});
  assert.equal(r.error.code, 'pappai.permission_denied');
  assert.equal(r.error.message, 'This user is stopped');
  // A connection that somehow still acts as the USER gets every operation refused.
  const late = w.open(w.ana);
  assert.equal((await late.req('me', {})).error.message, 'This user is stopped');
  // An MCP session as the USER answers with an error instead of hanging.
  const mcp = new McpSession(w.ctx, {nodeId: w.ana, owner: false});
  const reply: any = await mcp.handle({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'pappai_me', arguments: {}}});
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /This user is stopped/);
  mcp.close();
});

test('an open MCP session as the USER fails its pending and later requests when the USER stops', async t => {
  const w = world(); t.after(() => w.stopAll());
  const mcp = new McpSession(w.ctx, {nodeId: w.ana, owner: false});
  assert.equal((await mcp.request('me', {}) as any).id, w.ana);
  await w.owner.call(w.ana, '$.lifecycle.stop');
  await tick();
  assert.ok(mcp.conn.closed);
  await assert.rejects(mcp.request('me', {}), (e: any) => e.pappai?.code === 'pappai.permission_denied');
});

test('leases lent by a stopped USER are suspended with lessorStopped and resume on start', async t => {
  const w = world(); t.after(() => w.stopAll());
  const lease = (await w.owner.call(`${w.ana}/+`, '$.new.lease', {name: 'x', to: [w.bob], rpc: true})).result.id;
  const holder = w.open(w.bob);
  const through = w.open(w.bob);
  assert.ok((await through.req('as', {node: lease})).result);
  await w.owner.call(w.ana, '$.lifecycle.stop');
  await tick();
  assert.ok(through.conn.closed, 'a connection through the lease closes');
  const events = () => holder.out.filter(m => m.method === '$.event' && m.params.name.startsWith('pappai.lease.')).map(m => [m.params.name, m.params.data.reason]);
  assert.deepEqual(events(), [['pappai.lease.suspended', 'lessorStopped']]);
  assert.throws(() => w.ctx.leases.check(lease), (e: any) => e.code === 'pappai.lease_suspended');
  assert.equal(w.ctx.leases.status(lease).status, 'suspended');
  await w.owner.call(w.ana, '$.lifecycle.start');
  assert.deepEqual(events(), [['pappai.lease.suspended', 'lessorStopped'], ['pappai.lease.resumed', undefined]]);
  w.ctx.leases.check(lease);
  // A restart remembers a stopped lessor as down, so the next stop is not taken for a new one.
  await w.owner.call(w.ana, '$.lifecycle.stop');
  const again = createContext(openDatabase(join(w.dir, 'pappai.sqlite')));
  assert.throws(() => again.leases.check(lease), (e: any) => e.code === 'pappai.lease_suspended');
});

test('ordinary permits decide who stops and starts a USER; a USER that stopped itself is started by the owner', async t => {
  const w = world(); t.after(() => w.stopAll());
  const admin = w.ctx.tree.create('~', 'user', {name: 'Adm', account: w.acc.id, permissions: [{node: w.ana, methods: ['$.lifecycle.*']}]}).id;
  assert.equal((await w.open(w.bob).call(w.ana, '$.lifecycle.stop')).error.code, 'pappai.permission_denied');
  assert.deepEqual((await w.open(admin).call(w.ana, '$.lifecycle.stop')).result, {status: 'stopped'});
  assert.deepEqual((await w.open(admin).call(w.ana, '$.lifecycle.start')).result, {status: 'running'});
  w.ctx.tree.setPermissions(w.ana, [{node: '.', methods: ['$.lifecycle.*']}]);
  const self = w.open(w.ana);
  assert.deepEqual((await self.call(w.ana, '$.lifecycle.stop')).result, {status: 'stopped'}, 'the reply arrives before the connection closes');
  await tick();
  assert.ok(self.conn.closed);
  assert.deepEqual((await w.owner.call(w.ana, '$.lifecycle.start')).result, {status: 'running'});
});

test('a USER in error starts again only when its account exists', async t => {
  const w = world(); t.after(() => w.stopAll());
  const acc = createAccount(w.ctx, 'gone@example.test', false, null);
  const u = w.ctx.tree.create('~', 'user', {name: 'G', account: acc.id}).id;
  const conn = w.open(u);
  await w.owner.call('~', '$.accounts.delete', {account: acc.id});
  await tick();
  assert.ok(conn.conn.closed, 'an account deletion closes the USER\'s connections');
  assert.deepEqual((await w.owner.call(u, '$.lifecycle.get')).result, {status: 'error', reason: 'account deleted'});
  assert.deepEqual((await w.owner.call(u, '$.lifecycle.stop')).result, {status: 'error'}, 'stop leaves error as it is');
  const r = await w.owner.call(u, '$.lifecycle.start');
  assert.equal(r.error.code, 'pappai.failed');
  assert.equal(r.error.message, 'The account of this user was deleted; the user cannot start');
  // Bound to an existing account again (the binding is fixed, so only by restoring the account row).
  w.ctx.db.prepare('INSERT INTO accounts (id, email, owner, created_at) VALUES (?, ?, 0, 0)').run(acc.id, 'back@example.test');
  assert.deepEqual((await w.owner.call(u, '$.lifecycle.start')).result, {status: 'running'});
});

test('a stopped USER launches nothing', async t => {
  const w = world(); t.after(() => w.stopAll());
  await w.owner.call(w.ana, '$.lifecycle.stop');
  await assert.rejects(launch(w.ctx, {nodeId: w.ana, owner: false}, ['/bin/true'], {stdio: {}}), (e: any) => e.message === 'This user is stopped');
});

test('a stop ends the USER\'s running processes', {skip: process.env.PAPPAI_TEST_BWRAP !== '1'}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const started = Date.now();
  const run = launch(w.ctx, {nodeId: w.ana, owner: false}, ['/bin/sh', '-c', 'sleep 30'], {stdio: {}});
  await new Promise(r => setTimeout(r, 500));
  await w.owner.call(w.ana, '$.lifecycle.stop');
  const result = await run;
  assert.ok(Date.now() - started < 15_000, 'the process ended long before sleep would');
  assert.ok(result.signal !== null || result.exitCode !== 0);
});

test('the panel sees USER statuses; a stopped USER is refused on the web', async t => {
  const w = world(); t.after(() => w.stopAll());
  const mails: {to: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const c = await client(server, 'http://localhost:3000');
  await firstSignIn(c, authenticator('http://localhost:3000'), 'ana@example.test', mails);
  const lessor = w.ctx.tree.create('~', 'user', {name: 'L', account: createAccount(w.ctx, 'l@example.test', false, null).id, permissions: [{node: w.bob, lease: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'x', to: [w.bob], rpc: true})).result.id;
  await w.owner.call(w.ana, '$.lifecycle.stop');
  await w.owner.call(lessor, '$.lifecycle.stop');
  const session = (await c.req('GET', '/api/auth/session')).body;
  assert.deepEqual(session.account.userStatus, {[w.ana]: 'stopped', [w.bob]: 'running'});
  const held = session.leases.find((l: any) => l.id === lease);
  assert.deepEqual({active: held.active, reason: held.reason, holderStatus: held.holderStatus}, {active: false, reason: 'lessorStopped', holderStatus: 'running'});
  const who = await c.req('GET', `/api/auth/identity?as=${w.ana}`);
  assert.equal(who.status, 403);
  assert.equal(who.body.message, 'This user is stopped');
  assert.equal((await c.req('GET', `/api/auth/identity?as=${w.bob}`)).status, 200);
});

test('help lists $.lifecycle methods on a USER', async t => {
  const w = world(); t.after(() => w.stopAll());
  const r = (await w.owner.req('help', {node: w.ana, features: '$.lifecycle.*'})).result;
  assert.deepEqual(Object.keys(r).sort(), ['$.lifecycle.changed', '$.lifecycle.get', '$.lifecycle.start', '$.lifecycle.stop']);
});
