import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount, revokeAccount, setEmail } from '../src/accounts.ts';
import { enrollOptions, registrationOptions, requestLink } from '../src/auth.ts';
import { appWorld } from './apps-helpers.ts';
import { linkOf } from './webauthn-helpers.ts';

function world() {
  const w = appWorld();
  const mails: {to: string; subject: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const acc = createAccount(w.ctx, 'ana@example.test', true, null);
  return {...w, mails, acc};
}
const fails = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e.code; } };

test('revoke drops pending registrations and links; an email change drops links sent before it', async t => {
  const w = world(); t.after(() => w.stopAll());
  const {challengeId} = await registrationOptions(w.ctx, w.acc.id);
  await requestLink(w.ctx, 'ana@example.test');
  revokeAccount(w.ctx, w.acc.id);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM challenges WHERE id = ?').get(challengeId)!.n, 0);
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM email_links').get()!.n, 0);
  assert.equal(await fails(enrollOptions(w.ctx, linkOf(w.mails).token)), 'pappai.permission_denied');
  await requestLink(w.ctx, 'ana@example.test');
  const {token} = linkOf(w.mails);
  setEmail(w.ctx, w.acc.id, 'ana2@example.test');
  assert.equal(await fails(enrollOptions(w.ctx, token)), 'pappai.permission_denied');
});

test('a link request answers at once even when mail is slow or failing', async t => {
  const w = world(); t.after(() => w.stopAll());
  w.ctx.mail = () => new Promise((_, reject) => setTimeout(() => reject(new Error('smtp down')), 400));
  const t0 = Date.now();
  assert.deepEqual(await requestLink(w.ctx, 'ana@example.test'), {sent: true});
  assert.ok(Date.now() - t0 < 200, `took ${Date.now() - t0} ms`);
  await new Promise(r => setTimeout(r, 500));
});

test('a USER of a deleted account lends nothing; an owner email change tells the old address', async t => {
  const w = world(); t.after(() => w.stopAll());
  const other = createAccount(w.ctx, 'bob@example.test', false, null);
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: w.acc.id}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: other.id, permissions: [{node: holder, lease: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true})).result.id;
  await w.owner.call('~', '$.accounts.delete', {account: other.id});
  assert.equal((await w.open(holder).req('as', {node: lease})).error.code, 'pappai.lease_suspended');
  await w.owner.call('~', '$.accounts.setEmail', {account: w.acc.id, email: 'new@example.test'});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(w.mails.at(-1)!.to, 'ana@example.test');
});
