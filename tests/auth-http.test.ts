import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { createHttpServer } from '../src/http.ts';
import { appWorld } from './apps-helpers.ts';
import { authenticator, client, enroll, linkOf, passkeyLogin } from './webauthn-helpers.ts';

const ORIGIN = 'http://localhost:3000';
const USED = 'This link has expired or was already used';

async function world() {
  const w = appWorld();
  const mails: {to: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const account = createAccount(w.ctx, 'ana@example.test', true, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: account.id}).id;
  const server = createHttpServer(w.ctx);
  const c = await client(server, ORIGIN);
  const key = authenticator(ORIGIN);
  const link = async () => {
    assert.deepEqual((await c.req('POST', '/api/auth/link', {email: 'ana@example.test'})).body, {sent: true});
    return linkOf(mails).token;
  };
  const login = (opts = {}) => passkeyLogin(c, key, opts);
  return {...w, server, c, account, user, key, link, login, mails};
}

test('a link lets a new person create a passkey without signing in; the passkey then signs in', async t => {
  const w = await world(); t.after(() => { w.server.close(); w.stopAll(); });
  const token = await w.link();
  const first = await w.c.req('POST', '/api/auth/enroll/options', {token});
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.email, 'ana@example.test');
  assert.ok(first.body.challengeId && first.body.options.challenge);
  assert.equal(first.body.options.user.name, 'ana@example.test');
  assert.equal((await w.c.req('POST', '/api/auth/enroll/options', {token})).status, 200, 'asking for options does not use the link');
  const made = await enroll(w.c, token, w.key, 'Laptop');
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual(made.body, {});
  assert.equal(made.setCookie, null, 'creating a passkey opens no session');
  assert.equal((await w.c.req('GET', '/api/auth/session')).status, 401);
  const again = await w.c.req('POST', '/api/auth/enroll/options', {token});
  assert.deepEqual({status: again.status, message: again.body.message}, {status: 401, message: USED}, 'a link works once');
  assert.deepEqual((w.ctx.db.prepare('SELECT name FROM passkeys').all() as any[]).map(r => r.name), ['Laptop']);
  const signed = await w.login();
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  assert.match(signed.setCookie!, /pappai_session=[^;]+;.*HttpOnly/i);
  assert.match(signed.setCookie!, /SameSite=Strict/i);
  const s = await w.c.req('GET', '/api/auth/session');
  assert.deepEqual({id: s.body.account.id, users: s.body.account.users}, {id: w.account.id, users: [w.user]});
  assert.deepEqual(s.body.leases, [], 'the session lists the leases its USERs hold');
  assert.equal((await w.c.req('POST', '/api/auth/logout', {})).status, 200);
  assert.equal((await w.c.req('GET', '/api/auth/session')).status, 401);
  const mailsBefore = w.mails.length;
  assert.equal((await w.login()).status, 200);
  assert.equal(w.mails.length, mailsBefore, 'no email for a passkey sign-in');
});

test('an expired or unknown link is refused; a failed registration does not use the link; recovery adds a passkey', async t => {
  const w = await world(); t.after(() => { w.server.close(); w.stopAll(); });
  const unknown = await w.c.req('POST', '/api/auth/enroll/options', {token: 'A'.repeat(43)});
  assert.deepEqual({status: unknown.status, message: unknown.body.message}, {status: 401, message: USED});
  const token = await w.link();
  const start = await w.c.req('POST', '/api/auth/enroll/options', {token});
  const bad = await w.c.req('POST', '/api/auth/enroll/verify', {token, challengeId: start.body.challengeId, response: w.key('wrong-challenge', true)});
  assert.equal(bad.status, 401);
  assert.equal((await enroll(w.c, token, w.key)).status, 200, 'the link survives a failed registration');
  // Recovery: a person with a passkey asks for a new link and adds another passkey.
  const second = authenticator(ORIGIN);
  const recover = await w.link();
  assert.equal((await enroll(w.c, recover, second)).status, 200);
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM passkeys').get() as any).n, 2);
  assert.equal((await passkeyLogin(w.c, second)).status, 200);
  const late = await w.link();
  w.ctx.db.prepare('UPDATE email_links SET expires = 1').run();
  const expired = await enroll(w.c, late, authenticator(ORIGIN));
  assert.deepEqual({status: expired.status, message: expired.body.message}, {status: 401, message: USED});
});

test('sign-in codes are gone: no code routes, no session from a link', async t => {
  const w = await world(); t.after(() => { w.server.close(); w.stopAll(); });
  for (const path of ['/api/auth/code', '/api/auth/code/verify', '/api/auth/passkey/register'])
    assert.equal((await w.c.req('POST', path, {email: 'ana@example.test'})).status, 404, path);
});

test('a bad signature, a foreign Origin and an expired session are refused', async t => {
  const w = await world(); t.after(() => { w.server.close(); w.stopAll(); });
  assert.equal((await enroll(w.c, await w.link(), w.key)).status, 200);
  assert.equal((await w.login({badSignature: true})).status, 401);
  assert.equal((await w.c.req('POST', '/api/auth/link', {email: 'ana@example.test'}, {origin: 'https://evil.example'})).status, 403);
  assert.equal((await w.c.req('POST', '/api/auth/enroll/options', {token: 'x'}, {origin: 'https://evil.example'})).status, 403);
  assert.equal((await w.login()).status, 200);
  w.ctx.db.prepare('UPDATE sessions SET idle_until = 0').run();
  assert.equal((await w.c.req('GET', '/api/auth/session')).status, 401);
});
