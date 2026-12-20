import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { createHttpServer } from '../src/http.ts';
import { appWorld } from './apps-helpers.ts';
import { authenticator, client } from './webauthn-helpers.ts';

const ORIGIN = 'http://localhost:3000';

const servers: import('node:http').Server[] = [];
const serve = (w: ReturnType<typeof appWorld>) => { const s = createHttpServer(w.ctx); servers.push(s); return s; };
test.after(() => { for (const s of servers) s.close(); });

async function signedIn(w: ReturnType<typeof appWorld>, email: string, mails: {text: string}[]) {
  const c = await client(serve(w), ORIGIN);
  const key = authenticator(ORIGIN);
  await c.req('POST', '/api/auth/code', {email});
  const code = /\b(\d{6})\b/.exec(mails.at(-1)!.text)![1];
  const start = await c.req('POST', '/api/auth/code/verify', {email, code});
  await c.req('POST', '/api/auth/passkey/register', {challengeId: start.body.challengeId, response: key(start.body.options.challenge, true)});
  return {c, key};
}

async function world() {
  const w = appWorld();
  const mails: {to: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const ownerAcc = createAccount(w.ctx, 'owner@example.test', true, null);
  const ana = createAccount(w.ctx, 'ana@example.test', false, null);
  const ownerUser = w.ctx.tree.create('~', 'user', {name: 'O', account: ownerAcc.id}).id;
  const anaUser = w.ctx.tree.create('~', 'user', {name: 'Ana', account: ana.id, permissions: [{node: '~/**', lease: true}]}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'L', account: ownerAcc.id, permissions: [{node: anaUser, lease: true}]}).id;
  const a = await signedIn(w, 'ana@example.test', mails);
  const o = await signedIn(w, 'owner@example.test', mails);
  const who = (c: typeof a.c, as: string, elevation?: string) => c.req('GET', `/api/auth/identity?as=${encodeURIComponent(as)}`, undefined, elevation ? {'x-pappai-elevation': elevation} : {});
  return {...w, mails, ownerAcc, ana, ownerUser, anaUser, lessor, a, o, who};
}

test('as: own users and leases held by them; nothing else', async t => {
  const w = await world(); t.after(() => w.stopAll());
  assert.deepEqual((await w.who(w.a.c, w.anaUser)).body, {id: w.anaUser, type: 'user', name: 'Ana'});
  assert.equal((await w.who(w.a.c, w.ownerUser)).status, 403);
  assert.equal((await w.who(w.a.c, '~')).status, 403);
  const lease = (await w.owner.call(`${w.lessor}/+`, '$.new.lease', {name: 'l', to: [w.anaUser], rpc: true})).result.id;
  const through = (await w.who(w.a.c, lease)).body;
  assert.deepEqual({id: through.id, lease: through.lease, holder: through.holder}, {id: w.lessor, lease, holder: w.anaUser});
  assert.equal((await w.who(w.o.c, lease)).status, 403, 'the owner account is not a holder');
  w.ctx.tree.setStatus(w.anaUser, 'error', 'account deleted');
  assert.equal((await w.who(w.a.c, w.anaUser)).status, 403);
  const anon = await client(serve(w), ORIGIN);
  assert.equal((await w.who(anon, w.anaUser)).status, 401);
});

test('owners elevate per tab with a passkey; the elevation ends after 15 idle minutes', async t => {
  const w = await world(); t.after(() => w.stopAll());
  const start = await w.o.c.req('POST', '/api/auth/elevate/options', {});
  const up = await w.o.c.req('POST', '/api/auth/elevate', {challengeId: start.body.challengeId, response: w.o.key(start.body.options.challenge, false)});
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const token = up.body.elevation;
  assert.deepEqual((await w.who(w.o.c, '~', token)).body, {id: '~', type: 'workspace', name: 'Workspace'});
  assert.equal((await w.who(w.o.c, '~')).status, 403, 'not without the tab token');
  assert.equal((await w.who(w.a.c, '~', token)).status, 403, 'not from another session');
  w.ctx.db.prepare('UPDATE elevations SET idle_until = ?').run(Date.now() - 1);
  assert.equal((await w.who(w.o.c, '~', token)).status, 403);
  const s = await w.a.c.req('POST', '/api/auth/elevate/options', {});
  assert.equal(s.status, 403, 'only owners elevate');
});

test('the elevation token rides in the URL only on downloads; elsewhere only the header counts', async t => {
  const w = await world(); t.after(() => w.stopAll());
  const start = await w.o.c.req('POST', '/api/auth/elevate/options', {});
  const token = (await w.o.c.req('POST', '/api/auth/elevate', {challengeId: start.body.challengeId, response: w.o.key(start.body.options.challenge, false)})).body.elevation;
  assert.equal((await w.o.c.req('GET', `/api/auth/identity?as=~&elevation=${token}`)).status, 403, 'not in the query of an API route');
  assert.equal((await w.who(w.o.c, '~', token)).status, 200);
  // A download accepts ?elevation=: a missing file is 404 (identity accepted), not 403.
  assert.equal((await w.o.c.req('GET', `/api/files/nonexistent-${Date.now()}?as=~&elevation=${token}`)).status, 404);
  assert.equal((await w.o.c.req('GET', `/api/files/nonexistent-${Date.now()}?as=~`)).status, 403);
});
