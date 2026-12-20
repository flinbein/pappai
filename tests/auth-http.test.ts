import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { createHttpServer } from '../src/http.ts';
import { appWorld } from './apps-helpers.ts';
import { authenticator, client } from './webauthn-helpers.ts';

const ORIGIN = 'http://localhost:3000';

async function world() {
  const w = appWorld();
  const mails: {to: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const account = createAccount(w.ctx, 'ana@example.test', true, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: account.id}).id;
  const server = createHttpServer(w.ctx);
  const c = await client(server, ORIGIN);
  const key = authenticator(ORIGIN);
  const register = async () => {
    await c.req('POST', '/api/auth/code', {email: 'ana@example.test'});
    const code = /\b(\d{6})\b/.exec(mails.at(-1)!.text)![1];
    const start = await c.req('POST', '/api/auth/code/verify', {email: 'ana@example.test', code});
    assert.equal(start.status, 200, JSON.stringify(start.body));
    return c.req('POST', '/api/auth/passkey/register', {challengeId: start.body.challengeId, response: key(start.body.options.challenge, true), name: 'Laptop'});
  };
  const login = async (opts = {}) => {
    const start = await c.req('POST', '/api/auth/passkey/options', {});
    return c.req('POST', '/api/auth/passkey/login', {challengeId: start.body.challengeId, response: key(start.body.options.challenge, false, opts)});
  };
  return {...w, server, c, account, user, register, login, mails};
}

test('a code registers a passkey and opens a session; sign out; sign in with the passkey', async t => {
  const w = await world(); t.after(() => { w.server.close(); w.stopAll(); });
  const reg = await w.register();
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.match(reg.setCookie!, /pappai_session=[^;]+;.*HttpOnly/i);
  assert.match(reg.setCookie!, /SameSite=Strict/i);
  const s = await w.c.req('GET', '/api/auth/session');
  assert.deepEqual({id: s.body.account.id, users: s.body.account.users}, {id: w.account.id, users: [w.user]});
  assert.deepEqual(s.body.leases, [], 'the session lists the leases its USERs hold');
  assert.equal((await w.c.req('POST', '/api/auth/logout', {})).status, 200);
  assert.equal((await w.c.req('GET', '/api/auth/session')).status, 401);
  const mailsBefore = w.mails.length;
  assert.equal((await w.login()).status, 200);
  assert.equal(w.mails.length, mailsBefore, 'no email for a passkey sign-in');
  assert.equal((await w.c.req('GET', '/api/auth/session')).status, 200);
});

test('a bad signature, a foreign Origin and an expired session are refused', async t => {
  const w = await world(); t.after(() => { w.server.close(); w.stopAll(); });
  await w.register();
  await w.c.req('POST', '/api/auth/logout', {});
  assert.equal((await w.login({badSignature: true})).status, 401);
  assert.equal((await w.c.req('POST', '/api/auth/code', {email: 'ana@example.test'}, {origin: 'https://evil.example'})).status, 403);
  assert.equal((await w.login()).status, 200);
  w.ctx.db.prepare('UPDATE sessions SET idle_until = 0').run();
  assert.equal((await w.c.req('GET', '/api/auth/session')).status, 401);
});
