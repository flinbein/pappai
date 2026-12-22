import assert from 'node:assert/strict';
import test from 'node:test';
import { enrollOptions, LINK_TTL, MAX_PENDING_LINK_REQUESTS, requestLink, sha256 } from '../src/auth.ts';
import { createAccount } from '../src/accounts.ts';
import { appWorld } from './apps-helpers.ts';
import { linkOf } from './webauthn-helpers.ts';

function world() {
  const w = appWorld();
  const mails: {to: string; subject: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const account = createAccount(w.ctx, 'ana@example.test', true, null);
  return {...w, mails, account};
}
const fails = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e.code; } };

test('the same answer for known and unknown addresses; a link only to the known one', async t => {
  const w = world(); t.after(() => w.stopAll());
  assert.deepEqual(await requestLink(w.ctx, 'nobody@example.test'), await requestLink(w.ctx, 'ANA@example.test'));
  assert.deepEqual(w.mails.map(m => m.to), ['ana@example.test']);
  const {url, token} = linkOf(w.mails);
  assert.equal(url, `http://localhost:3000/enroll?token=${token}`);
  assert.equal(Buffer.from(token, 'base64url').length, 32, 'the token is 32 random bytes');
  assert.doesNotMatch(w.mails[0].text, /\b\d{6}\b/, 'no code to type');
  const rows = w.ctx.db.prepare('SELECT * FROM email_links').all() as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hash, sha256(token), 'only the hash is stored');
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.deepEqual({purpose: rows[0].purpose, account: rows[0].account_id}, {purpose: 'enroll', account: w.account.id});
  assert.ok(Math.abs(rows[0].expires - (Date.now() + LINK_TTL)) < 5000 && LINK_TTL === 10 * 60_000);
  assert.equal((await enrollOptions(w.ctx, token)).email, 'ana@example.test');
});

test('expiry, unknown tokens, at most five links in ten minutes, and a newer link replaces the older one', async t => {
  const w = world(); t.after(() => w.stopAll());
  await requestLink(w.ctx, 'ana@example.test');
  const first = linkOf(w.mails).token;
  await requestLink(w.ctx, 'ana@example.test');
  const second = linkOf(w.mails).token;
  await assert.rejects(enrollOptions(w.ctx, first), (e: any) => e.code === 'pappai.permission_denied' && e.message === 'This link has expired or was already used');
  assert.ok((await enrollOptions(w.ctx, second)).challengeId);
  assert.equal(await fails(enrollOptions(w.ctx, 'x'.repeat(43))), 'pappai.permission_denied');
  assert.equal(await fails(enrollOptions(w.ctx, 42)), 'pappai.permission_denied');
  w.ctx.db.prepare('UPDATE email_links SET expires = 1').run();
  assert.equal(await fails(enrollOptions(w.ctx, second)), 'pappai.permission_denied');
  for (let i = 0; i < 5; i++) await requestLink(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 5, 'at most five links in ten minutes');
});

test('pending link requests are capped and expire', async t => {
  const w = world(); t.after(() => w.stopAll());
  const st = w.ctx.db.prepare('INSERT INTO link_requests (email, at) VALUES (?, ?)');
  w.ctx.db.exec('BEGIN');
  for (let i = 0; i < MAX_PENDING_LINK_REQUESTS; i++) st.run(`x${i}@example.test`, Date.now());
  w.ctx.db.exec('COMMIT');
  assert.deepEqual(await requestLink(w.ctx, 'ana@example.test'), {sent: true});
  assert.equal(w.mails.length, 0, 'a full table sends nothing');
  w.ctx.db.prepare('UPDATE link_requests SET at = 0').run();
  await requestLink(w.ctx, 'ana@example.test');
  assert.equal(w.mails.length, 1);
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM link_requests').get() as any).n, 1, 'old requests are dropped');
});

test('without SMTP the operator is named', async t => {
  const w = world(); t.after(() => w.stopAll());
  w.ctx.mail = undefined;
  await assert.rejects(requestLink(w.ctx, 'ana@example.test'), (e: any) => e.message === 'Email is not configured. Contact the operator');
});
