import assert from 'node:assert/strict';
import test from 'node:test';
import { appWorld } from './apps-helpers.ts';

function world() {
  const w = appWorld();
  const mails: unknown[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const acc = async (email: string, owner = false) => (await w.owner.call('~', '$.accounts.create', {email, ...(owner ? {owner} : {})})).result;
  return {...w, mails, acc};
}

test('accounts are created by the owner without email and bind users for good', async t => {
  const w = world(); t.after(() => w.stopAll());
  const a = await w.acc('Ana@Example.test', true);
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(w.mails, []);
  assert.equal((await w.owner.call('~', '$.accounts.create', {email: 'ana@example.test'})).error.code, 'pappai.conflict');
  assert.equal((await w.owner.call('~/+', '$.new.user', {name: 'X', account: 'missing'})).error.code, 'pappai.not_found');
  const user = (await w.owner.call('~/+', '$.new.user', {name: 'Ana', account: a.id})).result.id;
  const got = (await w.owner.call('~', '$.accounts.get', {account: a.id})).result;
  assert.deepEqual({email: got.email, owner: got.owner, users: got.users}, {email: 'ana@example.test', owner: true, users: [user]});
  assert.ok((await w.owner.call('~', '$.accounts.list')).result.accounts.some((x: any) => x.id === a.id));
});

test('only users and the workspace administer accounts; owner-only operations', async t => {
  const w = world(); t.after(() => w.stopAll());
  const owner = await w.acc('owner@example.test', true);
  const other = await w.acc('other@example.test');
  const app = w.ctx.tree.create('~', 'app', {name: 'a', permissions: [{node: '~', methods: true}]}).id;
  assert.equal((await w.open(app).call('~', '$.accounts.list')).error.code, 'pappai.permission_denied');
  const admin = (await w.owner.call('~/+', '$.new.user', {name: 'Admin', account: other.id, permissions: [{node: '~', methods: true}]})).result.id;
  const A = w.open(admin);
  assert.ok((await A.call('~', '$.accounts.list')).result);
  assert.equal((await A.call('~', '$.accounts.setOwner', {account: other.id, owner: true})).error.code, 'pappai.permission_denied');
  assert.equal((await A.call('~', '$.accounts.setEmail', {account: owner.id, email: 'x@example.test'})).error.code, 'pappai.permission_denied');
  assert.equal((await A.call('~', '$.accounts.delete', {account: owner.id})).error.code, 'pappai.permission_denied', 'an owner account is deleted only by an owner');
  assert.equal((await A.call('~', '$.accounts.create', {email: 'n@example.test', owner: true})).error.code, 'pappai.permission_denied');
  assert.equal((await w.open(w.ctx.tree.create('~', 'user', {name: 'p', account: other.id, permissions: []}).id).call('~', '$.accounts.list')).error.code, 'pappai.permission_denied');
});

test('the last owner stays; deleting an account puts its users in error; revoke ends sessions', async t => {
  const w = world(); t.after(() => w.stopAll());
  const owner = await w.acc('owner@example.test', true);
  const other = await w.acc('other@example.test');
  assert.equal((await w.owner.call('~', '$.accounts.setOwner', {account: owner.id, owner: false})).error.code, 'pappai.invalid_input');
  assert.equal((await w.owner.call('~', '$.accounts.delete', {account: owner.id})).error.code, 'pappai.invalid_input');
  const user = (await w.owner.call('~/+', '$.new.user', {name: 'O', account: other.id})).result.id;
  w.ctx.db.prepare("INSERT INTO sessions (hash, account_id, created_at, expires, idle_until) VALUES ('h1', ?, 0, 9e15, 9e15)").run(other.id);
  assert.deepEqual((await w.owner.call('~', '$.accounts.revoke', {account: other.id})).result, {});
  assert.equal((w.ctx.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as any).n, 0);
  assert.deepEqual((await w.owner.call('~', '$.accounts.delete', {account: other.id})).result, {});
  assert.deepEqual(w.ctx.tree.app(user).status === 'error' ? w.ctx.tree.app(user).reason : null, 'account deleted');
  await w.owner.call('~', '$.accounts.setEmail', {account: owner.id, email: 'new@example.test'});
  assert.equal((await w.owner.call('~', '$.accounts.get', {account: owner.id})).result.email, 'new@example.test');
});

test('$.accounts.link emails the account an enroll link and never returns it', async t => {
  const w = world(); t.after(() => w.stopAll());
  const mails: {to: string; text: string}[] = [];
  w.ctx.mail = async m => { mails.push(m); };
  const ana = await w.acc('ana@example.test');
  const other = await w.acc('other@example.test');
  const r = await w.owner.call('~', '$.accounts.link', {account: ana.id});
  assert.deepEqual(r.result, {sent: true});
  assert.deepEqual(mails.map(m => m.to), ['ana@example.test']);
  const token = /\/enroll\?token=([A-Za-z0-9_-]+)/.exec(mails[0].text)![1];
  assert.ok(!JSON.stringify(r).includes(token), 'the token is never returned');
  assert.equal((await w.owner.call('~', '$.accounts.link', {account: 'missing'})).error.code, 'pappai.not_found');
  const admin = (await w.owner.call('~/+', '$.new.user', {name: 'Admin', account: other.id, permissions: [{node: '~', methods: true}]})).result.id;
  assert.deepEqual((await w.open(admin).call('~', '$.accounts.link', {account: ana.id})).result, {sent: true}, 'a USER under its permits');
  const plain = (await w.owner.call('~/+', '$.new.user', {name: 'p', account: other.id, permissions: []})).result.id;
  assert.equal((await w.open(plain).call('~', '$.accounts.link', {account: ana.id})).error.code, 'pappai.permission_denied');
  const app = w.ctx.tree.create('~', 'app', {name: 'a', permissions: [{node: '~', methods: true}]}).id;
  assert.equal((await w.open(app).call('~', '$.accounts.link', {account: ana.id})).error.code, 'pappai.permission_denied');
  w.ctx.mail = undefined;
  assert.equal((await w.owner.call('~', '$.accounts.link', {account: ana.id})).error.message, 'Email is not configured. Contact the operator');
});
