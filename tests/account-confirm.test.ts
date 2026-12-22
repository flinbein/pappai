// Account changes that a stolen session must not make alone: an email change and deleting a passkey need a fresh
// passkey confirmation; an account without passkeys proves itself through its current address.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { authenticationOptions, createSession, sha256 } from '../src/auth.ts';
import { Connection } from '../src/connection.ts';
import { builtinOps } from '../src/ops.ts';
import { appWorld } from './apps-helpers.ts';
import { authenticator, confirmed, givePasskey, linkOf } from './webauthn-helpers.ts';

function world() {
  const w = appWorld();
  const mails: {to: string; subject: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const ana = createAccount(w.ctx, 'ana@example.test', false, null);
  const bob = createAccount(w.ctx, 'bob@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: ana.id}).id;
  let n = 0;
  const web = (account: string) => {
    const out: any[] = [];
    const conn = new Connection(w.ctx, {nodeId: user, owner: false, account, session: sha256(createSession(w.ctx, account))}, l => out.push(JSON.parse(l)), builtinOps);
    return async (method: string, params: unknown = {}) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      for (let i = 0; i < 300 && !out.some(m => m.id === id); i++) await new Promise(r => setTimeout(r, 10));
      return out.find(m => m.id === id);
    };
  };
  return {...w, mails, ana, bob, web};
}
const keys = (w: ReturnType<typeof world>, account: string) => (w.ctx.db.prepare('SELECT id FROM passkeys WHERE account_id = ?').all(account) as {id: string}[]).map(r => r.id);

test('an email change needs a fresh passkey confirmation before any link is sent', async t => {
  const w = world(); t.after(() => w.stopAll());
  const key = await givePasskey(w.ctx, w.ana.id);
  const me = w.web(w.ana.id);
  const ask = (await me('account.email.change', {email: 'ana2@example.test'})).result;
  assert.equal(ask.confirm, 'passkey');
  assert.ok(ask.challengeId && ask.options.challenge);
  assert.equal(w.mails.length, 0, 'nothing is sent before the confirmation');
  assert.equal((await me('account.email.change', {email: 'bad'})).error.code, 'pappai.invalid_input', 'the address is checked first');
  // Another account's passkey, a sign-in challenge or a missing response do not confirm.
  const bobKey = await givePasskey(w.ctx, w.bob.id);
  const again = (await me('account.email.change', {email: 'ana2@example.test'})).result;
  assert.equal((await me('account.email.change', {email: 'ana2@example.test', challengeId: again.challengeId, response: bobKey(again.options.challenge, false)})).error.code, 'pappai.permission_denied');
  const login = await authenticationOptions(w.ctx);
  assert.equal((await me('account.email.change', {email: 'ana2@example.test', challengeId: login.challengeId, response: key(login.options.challenge, false)})).error.code, 'pappai.permission_denied');
  assert.equal(w.mails.length, 0);
  assert.deepEqual((await confirmed(me, key, 'account.email.change', {email: 'ana2@example.test'})).result, {sent: true});
  assert.equal(w.mails.at(-1)!.to, 'ana2@example.test');
  assert.match(linkOf(w.mails, 'ana2@example.test').url, /\/confirm-email\?token=/);
});

test('without passkeys an email change sends an enroll link to the current address, nothing to the new one', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  assert.deepEqual((await me('account.email.change', {email: 'thief@example.test'})).result, {confirm: 'email'});
  assert.deepEqual(w.mails.map(m => m.to), ['ana@example.test']);
  assert.match(linkOf(w.mails).url, /\/enroll\?token=/);
  assert.equal((w.ctx.db.prepare("SELECT COUNT(*) AS n FROM email_links WHERE purpose = 'email'").get() as any).n, 0);
});

test('deleting a passkey needs a fresh passkey confirmation', async t => {
  const w = world(); t.after(() => w.stopAll());
  const key = await givePasskey(w.ctx, w.ana.id);
  const spare = await givePasskey(w.ctx, w.ana.id);
  const [first, second] = keys(w, w.ana.id);
  const me = w.web(w.ana.id);
  assert.equal((await me('account.passkeys.delete', {id: 'nope'})).error.code, 'pappai.not_found');
  const ask = (await me('account.passkeys.delete', {id: second})).result;
  assert.equal(ask.confirm, 'passkey');
  assert.equal(keys(w, w.ana.id).length, 2, 'nothing is deleted before the confirmation');
  const stranger = authenticator('http://localhost:3000');
  assert.equal((await me('account.passkeys.delete', {id: second, challengeId: ask.challengeId, response: stranger(ask.options.challenge, false)})).error.code, 'pappai.permission_denied');
  assert.deepEqual((await confirmed(me, key, 'account.passkeys.delete', {id: second})).result, {});
  assert.deepEqual(keys(w, w.ana.id), [first]);
  // The last passkey may confirm its own deletion.
  assert.deepEqual((await confirmed(me, key, 'account.passkeys.delete', {id: first})).result, {});
  assert.deepEqual(keys(w, w.ana.id), []);
  void spare;
});
