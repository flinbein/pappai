// Quotas of the sign-in routes: anonymous traffic never blocks signed-in confirmations, an account has its own small
// quota, and behind a trusted proxy each client address has its own quota for sign-in challenges and link requests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { authenticationOptions, MAX_PENDING_CHALLENGES, registrationOptions, requestLink } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { appWorld } from './apps-helpers.ts';
import { client } from './webauthn-helpers.ts';

const ORIGIN = 'http://localhost:3000';
const MINUTE = 60_000;

function world(extra: object = {}) {
  const w = appWorld(extra);
  const mails: {to: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const ana = createAccount(w.ctx, 'ana@example.test', true, null);
  const bob = createAccount(w.ctx, 'bob@example.test', false, null);
  const count = (where = '1', ...args: unknown[]) => (w.ctx.db.prepare(`SELECT COUNT(*) AS n FROM challenges WHERE ${where}`).get(...args as any[]) as {n: number}).n;
  return {...w, mails, ana, bob, count};
}
const fails = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e.code; } };

test('a full table of anonymous sign-in challenges never blocks confirmations of signed-in accounts', async t => {
  const w = world(); t.after(() => w.stopAll());
  const st = w.ctx.db.prepare("INSERT INTO challenges (id, challenge, purpose, account_id, expires) VALUES (?, 'x', 'login', NULL, ?)");
  w.ctx.db.exec('BEGIN');
  for (let i = 0; i < MAX_PENDING_CHALLENGES; i++) st.run(`c${i}`, Date.now() + MINUTE);
  w.ctx.db.exec('COMMIT');
  assert.equal(await fails(authenticationOptions(w.ctx)), 'pappai.failed');
  assert.ok((await authenticationOptions(w.ctx, 'confirm', w.ana.id)).challengeId);
  assert.ok((await authenticationOptions(w.ctx, 'elevate', w.ana.id)).challengeId);
  assert.ok((await registrationOptions(w.ctx, w.ana.id)).challengeId);
});

test('an account keeps at most ten pending challenges: a new one replaces the oldest', async t => {
  const w = world(); t.after(() => w.stopAll());
  const ids: string[] = [];
  for (let i = 0; i < 15; i++) ids.push((await authenticationOptions(w.ctx, 'confirm', w.ana.id)).challengeId);
  await authenticationOptions(w.ctx, 'confirm', w.bob.id);
  assert.equal(w.count('account_id = ?', w.ana.id), 10);
  assert.equal(w.count('id = ?', ids[0]), 0, 'the oldest is gone');
  assert.equal(w.count('id = ?', ids[14]), 1, 'the newest stays');
  assert.equal(w.count('account_id = ?', w.bob.id), 1, 'another account is not touched');
});

test('a sign-in challenge lasts two minutes; a confirmation five', async t => {
  const w = world(); t.after(() => w.stopAll());
  const left = (id: string) => (w.ctx.db.prepare('SELECT expires FROM challenges WHERE id = ?').get(id) as {expires: number}).expires - Date.now();
  const login = left((await authenticationOptions(w.ctx)).challengeId);
  assert.ok(login > 1.9 * MINUTE && login <= 2 * MINUTE, String(login));
  const confirm = left((await authenticationOptions(w.ctx, 'confirm', w.ana.id)).challengeId);
  assert.ok(confirm > 4.9 * MINUTE && confirm <= 5 * MINUTE, String(confirm));
});

test('with http.trustProxy each client address (the last X-Forwarded-For entry) has its own sign-in quota', async t => {
  const w = world({http: {trustProxy: true}}); t.after(() => w.stopAll());
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const c = await client(server, ORIGIN);
  const options = (xff: string) => c.req('POST', '/api/auth/passkey/options', {}, {'x-forwarded-for': xff});
  for (let i = 0; i < 30; i++) assert.equal((await options(`10.0.0.${i}, 198.51.100.1`)).status, 200);
  const refused = await options('203.0.113.7, 198.51.100.1');
  assert.equal(refused.status, 503);
  assert.match(refused.body.message, /Too many sign-ins from your address/);
  assert.equal((await options('198.51.100.1, 198.51.100.2')).status, 200, 'another client address is not affected');
});

test('without http.trustProxy X-Forwarded-For is ignored', async t => {
  const w = world(); t.after(() => w.stopAll());
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const c = await client(server, ORIGIN);
  for (let i = 0; i < 40; i++) assert.equal((await c.req('POST', '/api/auth/passkey/options', {}, {'x-forwarded-for': '198.51.100.1'})).status, 200);
  assert.equal(w.count('client IS NOT NULL'), 0);
});

test('an address gets five links in ten minutes; refused requests do not extend the wait', async t => {
  const w = world(); t.after(() => w.stopAll());
  for (let i = 0; i < 10; i++) await requestLink(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 5);
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM link_requests').get() as {n: number}).n, 5, 'refused requests are not recorded');
  w.ctx.db.prepare('UPDATE link_requests SET at = ?').run(Date.now() - 9 * MINUTE);
  await requestLink(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 5, 'still within ten minutes');
  w.ctx.db.prepare('UPDATE link_requests SET at = ?').run(Date.now() - 11 * MINUTE);
  await requestLink(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 6);
});

test('with http.trustProxy a client address gets twenty link requests in ten minutes', async t => {
  const w = world({http: {trustProxy: true}}); t.after(() => w.stopAll());
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const c = await client(server, ORIGIN);
  const link = (email: string, xff: string) => c.req('POST', '/api/auth/link', {email}, {'x-forwarded-for': xff});
  for (let i = 0; i < 20; i++) assert.deepEqual((await link(`x${i}@example.test`, '198.51.100.1')).body, {sent: true});
  assert.deepEqual((await link('ana@example.test', '198.51.100.1')).body, {sent: true}, 'the same answer');
  assert.equal(w.mails.length, 0, 'but nothing is sent');
  await link('ana@example.test', '198.51.100.2');
  assert.deepEqual(w.mails.map(m => m.to), ['ana@example.test']);
});
