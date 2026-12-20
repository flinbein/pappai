import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { createSession } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { appWorld } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const ORIGIN = 'http://localhost:3000';

async function world(t: any) {
  const w = appWorld();
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id, permissions: [{node: '~/**', methods: true, discover: true}]}).id;
  const cookie = `pappai_session=${createSession(w.ctx, acc.id)}`;
  const server = createHttpServer(w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); w.stopAll(); });
  const base = `http://127.0.0.1:${port}`;
  const json = async (r: Response) => { const text = await r.text(); return text ? JSON.parse(text) : null; };
  return {...w, user, cookie, base, json};
}

async function connect(w: Awaited<ReturnType<typeof world>>, template = 'full') {
  const reg = await (await fetch(`${w.base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({client_name: 'Desk Client', redirect_uris: ['http://127.0.0.1:9999/callback']})})).json();
  assert.ok(reg.client_id);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({response_type: 'code', client_id: reg.client_id, redirect_uri: 'http://127.0.0.1:9999/callback', code_challenge: challenge, code_challenge_method: 'S256', state: 'st'});
  const auth = await fetch(`${w.base}/oauth/authorize?${q}`, {redirect: 'manual'});
  assert.equal(auth.status, 302);
  const page = new URL(auth.headers.get('location')!, ORIGIN);
  assert.equal(page.pathname, '/connect');
  const request = page.searchParams.get('request')!;
  const info = await (await fetch(`${w.base}/api/oauth/request?id=${request}`, {headers: {cookie: w.cookie}})).json();
  assert.deepEqual({client: info.clientName, host: info.redirectHost}, {client: 'Desk Client', host: '127.0.0.1'});
  const consent = await (await fetch(`${w.base}/api/oauth/consent`, {method: 'POST', headers: {cookie: w.cookie, origin: ORIGIN, 'content-type': 'application/json'},
    body: JSON.stringify({request, as: w.user, template, approve: true})})).json();
  const back = new URL(consent.redirect);
  assert.equal(back.searchParams.get('state'), 'st');
  const code = back.searchParams.get('code')!;
  const token = async (v: string) => fetch(`${w.base}/oauth/token`, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:9999/callback', client_id: reg.client_id, code_verifier: v})});
  return {reg, verifier, token};
}

const mcp = (w: Awaited<ReturnType<typeof world>>, token: string, body: object, session?: string) => fetch(`${w.base}/api/mcp`, {method: 'POST',
  headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? {'mcp-session-id': session} : {})}, body: JSON.stringify(body)});

test('metadata, registration, consent to a lease and a PKCE token exchange', async t => {
  const w = await world(t);
  const meta = await (await fetch(`${w.base}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  assert.equal((await (await fetch(`${w.base}/.well-known/oauth-protected-resource`)).json()).resource, `${ORIGIN}/api/mcp`);
  const c = await connect(w);
  assert.equal((await c.token('wrong-verifier-wrong-verifier-wrong-verifier')).status, 400);
  const c2 = await connect(w);
  const tok = await (await c2.token(c2.verifier)).json();
  assert.ok(tok.access_token && tok.refresh_token);
  assert.equal(w.ctx.leases.ofLessor(w.user).length, 2, 'each consent creates its lease');
  assert.equal((await c2.token(c2.verifier)).status, 400, 'a code works once');
});

test('the MCP endpoint works through the lease; revoking or suspending it stops the client', async t => {
  const w = await world(t);
  const c = await connect(w, 'readOnly');
  const tok = await (await c.token(c.verifier)).json();
  assert.equal((await mcp(w, 'bad', {jsonrpc: '2.0', id: 1, method: 'ping'})).status, 401);
  const init = await mcp(w, tok.access_token, {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'x', version: '1'}}});
  assert.equal(init.status, 200);
  const session = init.headers.get('mcp-session-id')!;
  const me = await (await mcp(w, tok.access_token, {jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'pappai_me', arguments: {}}}, session)).json();
  const who = JSON.parse(me.result.content[0].text);
  assert.equal(who.id, w.user);
  const lease = who.lease;
  const row = w.ctx.leases.get(lease)!;
  assert.deepEqual({holders: row.holders.map(h => h.node), host: row.clientHost, exec: row.exec}, {holders: [w.user], host: '127.0.0.1', exec: null});
  await w.owner.call(lease, '$.lifecycle.stop');
  const stopped = await (await mcp(w, tok.access_token, {jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'pappai_me', arguments: {}}}, session)).json();
  assert.equal(JSON.parse(stopped.result.content[0].text).code, 'pappai.lease_suspended');
  await w.owner.call(lease, '$.node.delete');
  assert.equal((await mcp(w, tok.access_token, {jsonrpc: '2.0', id: 4, method: 'ping'}, session)).status, 401);
});

const refresh = (w: Awaited<ReturnType<typeof world>>, clientId: string, token: string) => fetch(`${w.base}/oauth/token`, {method: 'POST',
  headers: {'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({grant_type: 'refresh_token', refresh_token: token, client_id: clientId})});
const INIT = {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'x', version: '1'}}};

test('authorization errors before consent show an error instead of redirecting', async t => {
  const w = await world(t);
  const reg = await (await fetch(`${w.base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({redirect_uris: ['https://evil.example/cb']})})).json();
  for (const extra of [{response_type: 'token', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256'}, {response_type: 'code', code_challenge_method: 'plain', code_challenge: 'x'}]) {
    const q = new URLSearchParams({client_id: reg.client_id, redirect_uri: 'https://evil.example/cb', state: 's', ...extra});
    const r = await fetch(`${w.base}/oauth/authorize?${q}`, {redirect: 'manual'});
    assert.equal(r.status, 400);
    assert.equal(r.headers.get('location'), null);
  }
});

test('a refresh rotates the pair; reusing a rotated refresh token revokes the grant', async t => {
  const w = await world(t);
  const c = await connect(w);
  const first = await (await c.token(c.verifier)).json();
  const second = await (await refresh(w, c.reg.client_id, first.refresh_token)).json();
  assert.ok(second.access_token && second.refresh_token);
  assert.equal((await mcp(w, first.access_token, INIT)).status, 401, 'the previous access token is revoked');
  assert.equal((await mcp(w, second.access_token, INIT)).status, 200);
  assert.equal((await refresh(w, c.reg.client_id, first.refresh_token)).status, 400, 'a rotated refresh token is refused');
  assert.equal((await mcp(w, second.access_token, INIT)).status, 401, 'reuse revokes the whole grant');
  assert.equal((await refresh(w, c.reg.client_id, second.refresh_token)).status, 400);
});

test('clients without live grants are removed after a day', async t => {
  const w = await world(t);
  const c = await connect(w);
  await (await c.token(c.verifier)).json();
  const stale = await (await fetch(`${w.base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({redirect_uris: ['https://a.example/cb']})})).json();
  w.ctx.db.prepare('UPDATE oauth_clients SET created_at = ?').run(Date.now() - 2 * 24 * 3600_000);
  await fetch(`${w.base}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({redirect_uris: ['https://b.example/cb']})});
  const ids = (w.ctx.db.prepare('SELECT id FROM oauth_clients').all() as {id: string}[]).map(r => r.id);
  assert.ok(ids.includes(c.reg.client_id), 'a client with tokens stays');
  assert.ok(!ids.includes(stale.client_id), 'a stale client without tokens goes');
});

test('MCP sessions: initialize opens one, requests need it, DELETE ends it, a lease has at most 16', async t => {
  const w = await world(t);
  const c = await connect(w);
  const tok = (await (await c.token(c.verifier)).json()).access_token;
  const ping = {jsonrpc: '2.0', id: 2, method: 'ping'};
  assert.equal((await mcp(w, tok, ping)).status, 400, 'no session and not initialize');
  assert.equal((await mcp(w, tok, ping, 'no-such-session')).status, 404);
  const sid = (await mcp(w, tok, INIT)).headers.get('mcp-session-id')!;
  assert.equal((await mcp(w, tok, ping, sid)).status, 200);
  const get = await fetch(`${w.base}/api/mcp`, {headers: {authorization: `Bearer ${tok}`, accept: 'text/event-stream', 'mcp-session-id': sid}});
  assert.equal(get.status, 405);
  const del = await fetch(`${w.base}/api/mcp`, {method: 'DELETE', headers: {authorization: `Bearer ${tok}`, 'mcp-session-id': sid}});
  assert.equal(del.status, 204);
  assert.equal((await mcp(w, tok, ping, sid)).status, 404);
  const sids: string[] = [];
  for (let i = 0; i < 17; i++) sids.push((await mcp(w, tok, INIT)).headers.get('mcp-session-id')!);
  assert.equal((await mcp(w, tok, ping, sids[0])).status, 404, 'the least recently used session is closed');
  assert.equal((await mcp(w, tok, ping, sids[16])).status, 200);
});
