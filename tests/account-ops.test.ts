import assert from 'node:assert/strict';
import test from 'node:test';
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
  assert.deepEqual((await me('account.passkeys.delete', {id: 'k-ana2'})).result, {});
  const sessions = (await me('account.sessions.list')).result.sessions;
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((s: any) => s.current).length, 1);
  const other = sessions.find((s: any) => !s.current);
  assert.deepEqual((await me('account.sessions.end', {id: other.id})).result, {});
  assert.equal((await me('account.sessions.list')).result.sessions.length, 1);
  assert.equal((await me('account.delete')).error.code, 'pappai.not_found', 'no way to delete one\'s own account');
  assert.equal((await w.web()('account.get')).error.code, 'pappai.permission_denied', 'sockets have no account');
});

test('changing one\'s email: a code to the new address, a notice to the old one', async t => {
  const w = world(); t.after(() => w.stopAll());
  const me = w.web(w.ana.id);
  assert.deepEqual((await me('account.email.change', {email: 'bob@example.test'})).result, {sent: true}, 'no hint that the address is taken');
  assert.deepEqual((await me('account.email.change', {email: 'ana2@example.test'})).result, {sent: true});
  assert.equal(w.mails.at(-1)!.to, 'ana2@example.test');
  const code = /\b(\d{6})\b/.exec(w.mails.at(-1)!.text)![1];
  assert.equal((await me('account.email.confirm', {email: 'ana2@example.test', code: code === '000000' ? '111111' : '000000'})).error.code, 'pappai.permission_denied');
  assert.deepEqual((await me('account.email.confirm', {email: 'ana2@example.test', code})).result, {});
  assert.equal((await me('account.get')).result.email, 'ana2@example.test');
  assert.equal(w.mails.at(-1)!.to, 'ana@example.test', 'the old address is told');
});
