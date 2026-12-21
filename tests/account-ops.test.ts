import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmEmail, heldLeases } from '../src/account-ops.ts';
import { confirmed, givePasskey, linkOf } from './webauthn-helpers.ts';
import { createAccount } from '../src/accounts.ts';
import { createSession, sha256 } from '../src/auth.ts';
import { Connection } from '../src/connection.ts';
import { builtinOps } from '../src/ops.ts';
import { appWorld } from './apps-helpers.ts';

function world() {
  const w = appWorld();
  const mails: {to: string; subject: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const ana = createAccount(w.ctx, 'ana@example.test', false, null);
  const bob = createAccount(w.ctx, 'bob@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: ana.id}).id;
  const insertKey = (account: string, id: string) => w.ctx.db.prepare("INSERT INTO passkeys (id, account_id, public_key, counter, name, created_at) VALUES (?, ?, x'00', 0, 'Key', 0)").run(id, account);
  insertKey(ana.id, 'k-ana'); insertKey(ana.id, 'k-ana2'); insertKey(bob.id, 'k-bob');
  const token = createSession(w.ctx, ana.id, 'Firefox');
  createSession(w.ctx, ana.id, 'Phone');
  createSession(w.ctx, bob.id, 'Other');
  let n = 0;
  const web = (account?: string) => {
    const out: any[] = [];
    const conn = new Connection(w.ctx, {nodeId: user, owner: false, ...(account ? {account, session: sha256(token)} : {})}, l => out.push(JSON.parse(l)), builtinOps);
    return async (method: string, params: unknown = {}) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      for (let i = 0; i < 200 && !out.some(m => m.id === id); i++) await new Promise(r => setTimeout(r, 10));
      return out.find(m => m.id === id);
    };
  };
  return {...w, mails, ana, bob, user, web};
}

test('own passkeys and sessions only', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  assert.equal((await me('account.get')).result.email, 'ana@example.test');
  assert.deepEqual((await me('account.passkeys.list')).result.passkeys.map((k: any) => k.id).sort(), ['k-ana', 'k-ana2']);
  assert.deepEqual((await me('account.passkeys.rename', {id: 'k-ana', name: 'Laptop'})).result, {});
  assert.equal((await me('account.passkeys.delete', {id: 'k-bob'})).error.code, 'pappai.not_found');
  assert.equal((await me('account.passkeys.delete', {id: 'k-ana2'})).result.confirm, 'passkey', 'deleting needs a confirmation (account-confirm.test.ts)');
  w.ctx.db.prepare("DELETE FROM passkeys WHERE id = 'k-ana2'").run();
  const sessions = (await me('account.sessions.list')).result.sessions;
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s: any) => s.current).length, 1);
  const other = sessions.find((s: any) => !s.current);
  assert.deepEqual((await me('account.sessions.end', {id: other.id})).result, {});
  assert.equal((await me('account.sessions.list')).result.sessions.length, 1);
  assert.equal((await me('account.delete')).error.code, 'pappai.not_found', 'no way to delete one\'s own account');
  assert.equal((await w.web()('account.get')).error.code, 'pappai.permission_denied', 'sockets have no account');
});

test('changing one\'s email: a link to the new address, a notice to the old one', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  const key = await givePasskey(w.ctx, w.ana.id);
  assert.deepEqual((await confirmed(me, key, 'account.email.change', {email: 'bob@example.test'})).result, {sent: true}, 'no hint that the address is taken');
  assert.deepEqual((await confirmed(me, key, 'account.email.change', {email: 'ana2@example.test'})).result, {sent: true});
  assert.equal(w.mails.at(-1)!.to, 'ana2@example.test');
  const {url, token} = linkOf(w.mails, 'ana2@example.test');
  assert.equal(url, `http://localhost:3000/confirm-email?token=${token}`);
  assert.equal((await me('account.email.confirm', {email: 'ana2@example.test', token})).error.code, 'pappai.not_found', 'confirmation is the link, not an operation');
  assert.equal((await me('account.get')).result.email, 'ana@example.test', 'nothing changes before the link is opened');
  await assert.rejects(confirmEmail(w.ctx, 'A'.repeat(43)), (e: any) => e.code === 'pappai.permission_denied');
  assert.deepEqual(await confirmEmail(w.ctx, token), {});
  assert.equal((await me('account.get')).result.email, 'ana2@example.test');
  assert.equal(w.mails.at(-1)!.to, 'ana@example.test', 'the old address is told');
  await assert.rejects(confirmEmail(w.ctx, token), (e: any) => e.message === 'This link has expired or was already used');
});

test('account.leases lists the leases held by the account\'s USERs, inactive ones with a reason', async t => {
  const w = world(); t.after(() => w.stopAll());
  const lender = w.ctx.tree.create('~', 'user', {name: 'Bob', account: w.bob.id}).id;
  const app = w.ctx.tree.create('~', 'app', {name: 'Stopped app'}).id;
  const mk = async (lessor: string, name: string) => {
    const r = await w.owner.call(`${lessor}/+`, '$.new.lease', {name, to: [w.user]});
    if (r.error) throw new Error(JSON.stringify(r.error));
    return r.result.id as string;
  };
  const active = await mk(lender, 'Shell from Bob');
  const paused = await mk(lender, 'Paused');
  const fromApp = await mk(app, 'From a stopped app');
  assert.ok(!(await w.owner.call(paused, '$.lifecycle.stop')).error);
  const forBob = (await w.owner.call(`${w.user}/+`, '$.new.lease', {name: 'Held by Bob', to: [lender]})).result.id;
  const leases = (await w.web(w.ana.id)('account.leases')).result.leases;
  const byId = new Map(leases.map((l: any) => [l.id, l]));
  assert.deepEqual(byId.get(active), {id: active, name: 'Shell from Bob', lessor: lender, lessorName: 'Bob', holder: w.user, holderStatus: 'running', active: true});
  assert.equal((byId.get(paused) as any).active, false);
  assert.equal((byId.get(paused) as any).reason, 'suspended');
  assert.equal((byId.get(fromApp) as any).reason, 'lessorStopped');
  assert.equal(byId.has(forBob), false, 'a lease Ana lends to someone else is not hers to use');
  assert.equal((await w.web()('account.leases')).error.code, 'pappai.permission_denied');
  // The session route lists the same leases, for a tab acting through a lease or without an identity.
  assert.deepEqual(heldLeases(w.ctx, w.ana.id), leases);
});
