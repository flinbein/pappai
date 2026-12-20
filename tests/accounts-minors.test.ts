import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { authenticationOptions, createSession, MAX_PENDING_CHALLENGES, MAX_PENDING_CODE_REQUESTS, registerPasskey, registrationOptions, requestCode, sessionOf, sha256, verifyCode } from '../src/auth.ts';
import { Connection } from '../src/connection.ts';
import { createHttpServer } from '../src/http.ts';
import { builtinOps } from '../src/ops.ts';
import { appWorld } from './apps-helpers.ts';
import { authenticator, client } from './webauthn-helpers.ts';

type Mail = {to: string; subject: string; text: string};

function world(extra: object = {}) {
  const w = appWorld(extra);
  const mails: Mail[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const ana = createAccount(w.ctx, 'ana@example.test', false, null);
  const bob = createAccount(w.ctx, 'bob@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: ana.id}).id;
  const codeOf = (m = mails.at(-1)!) => /\b(\d{6})\b/.exec(m.text)![1];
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
  return {...w, mails, ana, bob, user, codeOf, web};
}
const fails = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e.code; } };

test('an email change never reveals that another account uses the address', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  assert.deepEqual((await me('account.email.change', {email: 'bob@example.test'})).result, {sent: true});
  const notice = w.mails.at(-1)!;
  assert.equal(notice.to, 'bob@example.test');
  assert.doesNotMatch(notice.text, /\b\d{6}\b/, 'a notice, not a code');
  assert.equal((await me('account.email.confirm', {email: 'bob@example.test', code: '123456'})).error.code, 'pappai.permission_denied');
});

test('a failed notice to the old address does not fail an applied email change', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  await me('account.email.change', {email: 'ana2@example.test'});
  const code = w.codeOf();
  w.ctx.mail = async () => { throw new Error('SMTP down'); };
  assert.deepEqual((await me('account.email.confirm', {email: 'ana2@example.test', code})).result, {});
  assert.equal((await me('account.get')).result.email, 'ana2@example.test');
});

test('a new code does not reset wrong attempts, and wrong attempts do not burn the code already sent', async t => {
  const w = world(); t.after(() => w.stopAll());
  await requestCode(w.ctx, 'ana@example.test');
  const wrong = (good: string) => good === '000000' ? '111111' : '000000';
  for (let i = 0; i < 10; i++) assert.equal(await fails(verifyCode(w.ctx, 'ana@example.test', wrong(w.codeOf()))), 'pappai.permission_denied');
  assert.equal(await verifyCode(w.ctx, 'ana@example.test', w.codeOf()), w.ana.id, 'a third party guessing does not burn the holder\'s code');
  for (let round = 0; round < 3; round++) {
    await requestCode(w.ctx, 'ana@example.test');
    for (let i = 0; i < 5; i++) await fails(verifyCode(w.ctx, 'ana@example.test', wrong(w.codeOf())));
  }
  // 25 wrong attempts within the hour: the budget is spent even though each code was new.
  assert.equal(await fails(verifyCode(w.ctx, 'ana@example.test', w.codeOf())), 'pappai.permission_denied');
  w.ctx.db.prepare('UPDATE code_failures SET at = at - 3600001').run();
  assert.equal(await verifyCode(w.ctx, 'ana@example.test', w.codeOf()), w.ana.id, 'the budget recovers after an hour');
});

test('pending code requests and challenges are capped and expire', async t => {
  const w = world(); t.after(() => w.stopAll());
  const fill = (sql: string, count: number, row: (i: number) => unknown[]) => {
    const st = w.ctx.db.prepare(sql);
    w.ctx.db.exec('BEGIN');
    for (let i = 0; i < count; i++) st.run(...row(i) as any[]);
    w.ctx.db.exec('COMMIT');
  };
  fill('INSERT INTO code_requests (email, at) VALUES (?, ?)', MAX_PENDING_CODE_REQUESTS, i => [`x${i}@example.test`, Date.now()]);
  await requestCode(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 0, 'a full table sends nothing');
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM code_requests').get() as any).n, MAX_PENDING_CODE_REQUESTS);
  w.ctx.db.prepare('UPDATE code_requests SET at = 0').run();
  await requestCode(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 1);
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM code_requests').get() as any).n, 1, 'old requests are dropped');
  fill('INSERT INTO challenges (id, challenge, purpose, account_id, expires) VALUES (?, ?, ?, NULL, ?)', MAX_PENDING_CHALLENGES, i => [`c${i}`, 'x', 'login', Date.now() + 60_000]);
  assert.equal(await fails(authenticationOptions(w.ctx)), 'pappai.failed');
  w.ctx.db.prepare('UPDATE challenges SET expires = 0').run();
  assert.ok((await authenticationOptions(w.ctx)).challengeId);
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM challenges').get() as any).n, 1, 'expired challenges are dropped');
});

test('adding a passkey needs an existing passkey, or an email code when there is none', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  const first = (await me('account.passkeys.add')).result;
  assert.deepEqual(first, {confirm: 'email'});
  assert.equal(w.mails.at(-1)!.to, 'ana@example.test');
  assert.equal((await me('account.passkeys.add', {code: w.codeOf() === '000000' ? '111111' : '000000'})).error.code, 'pappai.permission_denied');
  const options = (await me('account.passkeys.add', {code: w.codeOf()})).result;
  assert.ok(options.challengeId && options.options.challenge);
  const key = authenticator('http://localhost:3000');
  assert.deepEqual((await me('account.passkeys.register', {challengeId: options.challengeId, response: key(options.options.challenge, true)})).result, {});
  // Now the account has a passkey: a code no longer works, the passkey must confirm.
  const ask = (await me('account.passkeys.add')).result;
  assert.equal(ask.confirm, 'passkey');
  assert.equal((await me('account.passkeys.add', {code: '123456'})).result.confirm, 'passkey', 'a code is not a proof once there is a passkey');
  const next = (await me('account.passkeys.add', {challengeId: ask.challengeId, response: key(ask.options.challenge, false)})).result;
  assert.ok(next.challengeId && next.options.challenge, JSON.stringify(next));
  // A sign-in challenge cannot stand in for the confirmation.
  const login = await authenticationOptions(w.ctx);
  assert.equal((await me('account.passkeys.add', {challengeId: login.challengeId, response: key(login.options.challenge, false)})).error.code, 'pappai.permission_denied');
});

test('the session cookie is __Host- on https and plain on http://localhost', async t => {
  const origin = 'https://pappai.example';
  const w = world({origin}); t.after(() => w.stopAll());
  const server = createHttpServer(w.ctx); t.after(() => server.close());
  const c = await client(server, origin);
  const key = authenticator(origin);
  await c.req('POST', '/api/auth/code', {email: 'ana@example.test'});
  const start = await c.req('POST', '/api/auth/code/verify', {email: 'ana@example.test', code: w.codeOf()});
  const reg = await c.req('POST', '/api/auth/passkey/register', {challengeId: start.body.challengeId, response: key(start.body.options.challenge, true)});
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
  await registerPasskey(w.ctx, opts.challengeId, authenticator('http://localhost:3000')(opts.options.challenge, true), 'k');
  createSession(w.ctx, w.bob.id);
  assert.ok((await w.owner.call('~', '$.accounts.get', {account: w.bob.id})).result.lastSignInAt > Date.now() - 5000);
});
