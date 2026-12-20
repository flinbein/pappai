import assert from 'node:assert/strict';
import test from 'node:test';
import { requestCode, verifyCode } from '../src/auth.ts';
import { createAccount } from '../src/accounts.ts';
import { appWorld } from './apps-helpers.ts';

function world() {
  const w = appWorld();
  const mails: {to: string; subject: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const account = createAccount(w.ctx, 'ana@example.test', true, null);
  const codeOf = () => /\b(\d{6})\b/.exec(mails.at(-1)!.text)![1];
  return {...w, mails, account, codeOf};
}
const fails = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e.code; } };

test('the same answer for known and unknown addresses; mail only to the known one', async t => {
  const w = world(); t.after(() => w.stopAll());
  assert.deepEqual(await requestCode(w.ctx, 'nobody@example.test'), await requestCode(w.ctx, 'ANA@example.test'));
  assert.deepEqual(w.mails.map(m => m.to), ['ana@example.test']);
  assert.equal(await verifyCode(w.ctx, 'ana@example.test', w.codeOf()), w.account.id);
  assert.equal(await fails(verifyCode(w.ctx, 'ana@example.test', w.codeOf())), 'pappai.permission_denied', 'a code works once');
});

test('25 wrong attempts an hour stop verification; expiry; rate limit', async t => {
  const w = world(); t.after(() => w.stopAll());
  await requestCode(w.ctx, 'ana@example.test');
  const good = w.codeOf();
  const wrong = good === '000000' ? '111111' : '000000';
  for (let i = 0; i < 25; i++) assert.equal(await fails(verifyCode(w.ctx, 'ana@example.test', wrong)), 'pappai.permission_denied');
  assert.equal(await fails(verifyCode(w.ctx, 'ana@example.test', good)), 'pappai.permission_denied');
  await requestCode(w.ctx, 'ana@example.test');
  w.ctx.db.prepare('UPDATE email_codes SET expires = 0').run();
  assert.equal(await fails(verifyCode(w.ctx, 'ana@example.test', w.codeOf())), 'pappai.permission_denied');
  for (let i = 0; i < 5; i++) await requestCode(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 5, 'at most five codes an hour');
});

test('without SMTP the operator is named', async t => {
  const w = world(); t.after(() => w.stopAll());
  w.ctx.mail = undefined;
  await assert.rejects(requestCode(w.ctx, 'ana@example.test'), (e: any) => e.message === 'Email is not configured. Contact the operator');
});
