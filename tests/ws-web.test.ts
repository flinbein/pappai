import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { createAccount } from '../src/accounts.ts';
import { createSession, elevate, endSession, sha256 } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { attachWebSockets } from '../src/web-socket.ts';
import { appWorld } from './apps-helpers.ts';
import { listen, wsClient } from './ws-helpers.ts';

const ORIGIN = 'http://localhost:3000';

async function world(t: any) {
  const w = appWorld();
  const ana = createAccount(w.ctx, 'ana@example.test', false, null);
  const bob = createAccount(w.ctx, 'bob@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: ana.id, permissions: [{node: '~/**', events: true, methods: true}]}).id;
  const bobUser = w.ctx.tree.create('~', 'user', {name: 'Bob', account: bob.id}).id;
  const token = createSession(w.ctx, ana.id);
  const server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); w.stopAll(); });
  const open = (as: string, headers: Record<string, string> = {}) =>
    wsClient(port, `/api/ws/web?as=${as}`, {origin: ORIGIN, cookie: `pappai_session=${token}`, ...headers});
  return {...w, ana, user, bobUser, token, port, open};
}

test('the web socket serves the protocol as the chosen identity', async t => {
  const w = await world(t);
  const c = w.open(w.user);
  assert.equal(await c.opened, true);
  assert.deepEqual((await c.req('me')).result, {id: w.user, type: 'user', name: 'Ana'});
  assert.equal((await c.req('account.get')).result.email, 'ana@example.test');
  await c.req('subscriptions.add', {subscriptions: [{id: 's', node: w.user}]});
  await w.owner.call(w.user, '$.node.set', {name: 'Ana2'});
  for (let i = 0; i < 100 && !c.out.some(m => m.method === '$.event'); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(c.out.find(m => m.method === '$.event')?.params.name, '$.node.changed');
  c.ws.close();
});

test('refused without a session, from a foreign origin or for a foreign identity', async t => {
  const w = await world(t);
  const anon = w.open(w.user, {cookie: ''});
  assert.equal(await anon.opened, false);
  assert.equal(anon.status, 401);
  const evil = w.open(w.user, {origin: 'https://evil.example'});
  assert.equal(await evil.opened, false);
  assert.equal(evil.status, 403);
  const foreign = w.open(w.bobUser);
  assert.equal(await foreign.opened, false);
  assert.equal(foreign.status, 403);
});

test('a session ended elsewhere closes the socket at the next request', async t => {
  const w = await world(t);
  const c = w.open(w.user);
  await c.opened;
  endSession(w.ctx, sha256(w.token));
  const r = await c.req('me');
  assert.equal(r?.error?.code ?? 'closed', r ? 'pappai.permission_denied' : 'closed');
  for (let i = 0; i < 100 && c.ws.readyState !== WebSocket.CLOSED; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(c.ws.readyState, WebSocket.CLOSED);
});

test('a socket whose first message is a stream header carries raw bytes', async t => {
  const w = await world(t);
  const key = 'k'.repeat(32);
  const pending = w.ctx.streams.expect(key, w.user, ['stdout'], 5000);
  const c = w.open(w.user);
  await c.opened;
  c.ws.send(JSON.stringify({stream: {key, channel: 'stdout'}}));
  const sockets = await pending;
  const got = new Promise<string>(r => c.ws.once('message', d => r(String(d))));
  sockets.get('stdout')!.write('bytes');
  assert.equal(await got, 'bytes');
  c.ws.close();
});

test('an elevated owner opens the web socket with elevation= in the URL (browsers cannot set headers on upgrades)', async t => {
  const w = await world(t);
  w.ctx.db.prepare('UPDATE accounts SET owner = 1 WHERE id = ?').run(w.ana.id);
  const {elevation} = elevate(w.ctx, sha256(w.token));
  const c = w.open(`~&elevation=${encodeURIComponent(elevation)}`);
  assert.equal(await c.opened, true, `refused with ${c.status}`);
  assert.equal((await c.req('me')).result.id, '~');
  c.ws.close();
  const without = w.open('~');
  assert.equal(await without.opened, false);
  assert.equal(without.status, 403);
});

// Proxies close a web socket without traffic (Cloudflare after 100 s); a call in the panel lives as long as its socket.
test('a quiet web socket and a quiet stream get pings', async t => {
  const w = await world(t);
  w.ctx.webPingMs = 50;
  const quiet = w.open(w.user);
  const stream = w.open(w.user);
  t.after(() => { quiet.ws.terminate(); stream.ws.terminate(); });
  let pings = 0, streamPings = 0;
  quiet.ws.on('ping', () => { pings++; });
  stream.ws.on('ping', () => { streamPings++; });
  assert.equal(await quiet.opened && await stream.opened, true);
  const key = 'p'.repeat(32);
  const pending = w.ctx.streams.expect(key, w.user, ['stdout'], 5000);
  stream.ws.send(JSON.stringify({stream: {key, channel: 'stdout'}}));
  await pending;
  streamPings = 0;
  for (let i = 0; i < 100 && (pings < 2 || streamPings < 2); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(pings >= 2 && streamPings >= 2, `${pings} and ${streamPings} pings`);
});
