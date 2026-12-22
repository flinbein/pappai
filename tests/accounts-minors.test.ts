import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { authenticationOptions, createSession, enrollOptions, enrollPasskey, MAX_PENDING_CHALLENGES, registerPasskey, registrationOptions, sessionOf, sha256 } from '../src/auth.ts';
import { Connection } from '../src/connection.ts';
import { createHttpServer } from '../src/http.ts';
import { builtinOps } from '../src/ops.ts';
import { appWorld } from './apps-helpers.ts';
import { authenticator, client, confirmed, enroll, firstSignIn, givePasskey, linkOf } from './webauthn-helpers.ts';

type Mail = {to: string; subject: string; text: string};
const ORIGIN = 'http://localhost:3000';

function world(extra: object = {}) {
  const w = appWorld(extra);
  const mails: Mail[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const ana = createAccount(w.ctx, 'ana@example.test', false, null);
  const bob = createAccount(w.ctx, 'bob@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: ana.id}).id;
  let n = 0;
  const web = (account: string) => {
    const out: any[] = [];
    const token = createSession(w.ctx, account);
    const conn = new Connection(w.ctx, {nodeId: user, owner: false, account, session: sha256(token)}, l => out.push(JSON.parse(l)), builtinOps);
    return async (method: string, params: unknown = {}) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      for (let i = 0; i < 300 && !out.some(m => m.id === id); i++) await new Promise(r => setTimeout(r, 10));
      return out.find(m => m.id === id);
    };
  };
  return {...w, mails, ana, bob, user, web};
}
const fails = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e.code; } };

test('an email change never reveals that another account uses the address', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  assert.deepEqual((await confirmed(me, await givePasskey(w.ctx, w.ana.id), 'account.email.change', {email: 'bob@example.test'})).result, {sent: true});
  const notice = w.mails.at(-1)!;
  assert.equal(notice.to, 'bob@example.test');
  assert.doesNotMatch(notice.text, /token=/, 'a notice, not a link');
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM email_links').get() as any).n, 0);
});

test('an emailed confirmation link works without a session; a failed notice to the old address does not fail it', async t => {
  const w = world(); t.after(() => w.stopAll());
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const me = w.web(w.ana.id);
  await confirmed(me, await givePasskey(w.ctx, w.ana.id), 'account.email.change', {email: 'ana2@example.test'});
  const {token} = linkOf(w.mails, 'ana2@example.test');
  w.ctx.mail = async () => { throw new Error('SMTP down'); };
  const anon = await client(server, ORIGIN);
  const r = await anon.req('POST', '/api/auth/email/confirm', {token});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, {});
  assert.equal((await me('account.get')).result.email, 'ana2@example.test');
  const again = await anon.req('POST', '/api/auth/email/confirm', {token});
  assert.deepEqual({status: again.status, message: again.body.message}, {status: 401, message: 'This link has expired or was already used'});
});

test('a link serves only its purpose', async t => {
  const w = world(); t.after(() => w.stopAll());
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const c = await client(server, ORIGIN);
  await c.req('POST', '/api/auth/link', {email: 'ana@example.test'});
  const enrollToken = linkOf(w.mails).token;
  await confirmed(w.web(w.ana.id), await givePasskey(w.ctx, w.ana.id), 'account.email.change', {email: 'ana2@example.test'});
  const emailToken = linkOf(w.mails).token;
  assert.equal((await c.req('POST', '/api/auth/email/confirm', {token: enrollToken})).status, 401, 'an enroll link does not change the email');
  assert.equal((await c.req('POST', '/api/auth/enroll/options', {token: emailToken})).status, 401, 'an email link does not add a passkey');
  assert.equal((await enroll(c, enrollToken, authenticator(ORIGIN))).status, 200);
  assert.equal((await c.req('POST', '/api/auth/email/confirm', {token: emailToken})).status, 200);
  // A registration challenge of another account cannot be used with this account's link.
  await c.req('POST', '/api/auth/link', {email: 'ana2@example.test'});
  const token = linkOf(w.mails).token;
  const foreign = await registrationOptions(w.ctx, w.bob.id);
  assert.equal(await fails(enrollPasskey(w.ctx, token, foreign.challengeId, authenticator(ORIGIN)(foreign.options.challenge, true))), 'pappai.permission_denied');
  assert.equal((await enrollOptions(w.ctx, token)).email, 'ana2@example.test', 'the link stays usable');
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE account_id = ?').get(w.bob.id) as any).n, 0);
});

test('pending challenges are capped and expire', async t => {
  const w = world(); t.after(() => w.stopAll());
  const st = w.ctx.db.prepare('INSERT INTO challenges (id, challenge, purpose, account_id, expires) VALUES (?, ?, ?, NULL, ?)');
  w.ctx.db.exec('BEGIN');
  for (let i = 0; i < MAX_PENDING_CHALLENGES; i++) st.run(`c${i}`, 'x', 'login', Date.now() + 60_000);
  w.ctx.db.exec('COMMIT');
  assert.equal(await fails(authenticationOptions(w.ctx)), 'pappai.failed');
  w.ctx.db.prepare('UPDATE challenges SET expires = 0').run();
  assert.ok((await authenticationOptions(w.ctx)).challengeId);
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM challenges').get() as any).n, 1, 'expired challenges are dropped');
});

test('adding a passkey in a session needs an existing passkey; without one, an enroll link goes to the account\'s address', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  const first = (await me('account.passkeys.add')).result;
  assert.deepEqual(first, {confirm: 'email'});
  assert.equal(w.mails.at(-1)!.to, 'ana@example.test');
  assert.match(linkOf(w.mails).url, /\/enroll\?token=/);
  assert.deepEqual((await me('account.passkeys.add', {code: '123456'})).result, {confirm: 'email'}, 'no code is accepted');
  const {token} = linkOf(w.mails);
  const key = authenticator(ORIGIN);
  const opts = await enrollOptions(w.ctx, token);
  assert.deepEqual(await enrollPasskey(w.ctx, token, opts.challengeId, key(opts.options.challenge, true)), {});
  // Now the account has a passkey: the passkey must confirm.
  const ask = (await me('account.passkeys.add')).result;
  assert.equal(ask.confirm, 'passkey');
  const next = (await me('account.passkeys.add', {challengeId: ask.challengeId, response: key(ask.options.challenge, false)})).result;
  assert.ok(next.challengeId && next.options.challenge, JSON.stringify(next));
  const other = authenticator(ORIGIN);
  assert.deepEqual((await me('account.passkeys.register', {challengeId: next.challengeId, response: other(next.options.challenge, true)})).result, {});
  // A sign-in challenge cannot stand in for the confirmation.
  const login = await authenticationOptions(w.ctx);
  assert.equal((await me('account.passkeys.add', {challengeId: login.challengeId, response: key(login.options.challenge, false)})).error.code, 'pappai.permission_denied');
});

test('the session cookie is __Host- on https and plain on http://localhost', async t => {
  const origin = 'https://pappai.example';
  const w = world({origin}); t.after(() => w.stopAll());
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const c = await client(server, origin);
  await c.req('POST', '/api/auth/link', {email: 'ana@example.test'});
  assert.match(w.mails.at(-1)!.text, /https:\/\/pappai\.example\/enroll\?token=/, 'the link points at the configured origin');
  w.mails.length = 0;
  const reg = await firstSignIn(c, authenticator(origin), 'ana@example.test', w.mails);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.match(reg.setCookie!, /^__Host-pappai_session=[^;]+; Path=\/;.*Secure/);
  assert.doesNotMatch(reg.setCookie!, /Domain=/i);
  assert.equal((await c.req('GET', '/api/auth/session')).status, 200);
  const value = c.cookie.split('=')[1];
  assert.equal(sessionOf(w.ctx, `pappai_session=${value}`), undefined, 'a plain-named cookie (which another host could toss) is ignored on https');
  const plain = world(); t.after(() => plain.stopAll());
  assert.ok(sessionOf(plain.ctx, `pappai_session=${createSession(plain.ctx, plain.ana.id)}`));
});

test('accounts: search by email and the last sign-in', async t => {
  const w = world(); t.after(() => w.stopAll());
  createAccount(w.ctx, 'anna.k@example.test', false, null);
  const list = async (input: object) => (await w.owner.call('~', '$.accounts.list', input)).result.accounts.map((a: any) => a.email);
  assert.deepEqual(await list({email: 'AN'}), ['ana@example.test', 'anna.k@example.test']);
  assert.deepEqual(await list({email: 'bob@'}), ['bob@example.test']);
  assert.equal((await list({})).length, 3);
  const before = (await w.owner.call('~', '$.accounts.get', {account: w.bob.id})).result;
  assert.equal(before.lastSignInAt, null);
  const opts = await registrationOptions(w.ctx, w.bob.id);
  await registerPasskey(w.ctx, opts.challengeId, authenticator(ORIGIN)(opts.options.challenge, true), 'k');
  assert.equal((await w.owner.call('~', '$.accounts.get', {account: w.bob.id})).result.lastSignInAt, null, 'creating a passkey is not a sign-in');
  createSession(w.ctx, w.bob.id);
  assert.ok((await w.owner.call('~', '$.accounts.get', {account: w.bob.id})).result.lastSignInAt > Date.now() - 5000);
});
