import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';

function world() {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-sys-')), 'pappai.sqlite')));
  let n = 0;
  const open = (nodeId: string, owner = false) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner}, line => out.push(JSON.parse(line)), builtinOps);
    ctx.bus.attach(conn);
    const call = async (node: string, method: string, input: unknown = {}) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method: 'call', params: {node, method, input}}) + '\n'));
      await new Promise(r => setImmediate(r));
      const reply = out.find(m => m.id === id);
      if (reply.error) { const e: any = new Error(reply.error.message); e.code = reply.error.code; e.data = reply.error.data; throw e; }
      return reply.result;
    };
    const op = async (method: string, params: unknown = {}) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      await new Promise(r => setImmediate(r));
      return out.find(m => m.id === id);
    };
    const watch = async () => { conn.receive(Buffer.from(JSON.stringify({id: ++n, method: 'subscriptions.add', params: {subscriptions: [{id: 'all'}]}}) + '\n')); await new Promise(r => setImmediate(r)); };
    const events = () => out.filter(m => m.method === '$.event').map(m => [m.params.name, m.params.from, m.params.data]);
    const clear = () => { for (let i = out.length - 1; i >= 0; i--) if (out[i].method === '$.event') out.splice(i, 1); };
    return {call, op, watch, events, clear};
  };
  return {ctx, open, owner: open('~', true)};
}
const code = (c: string) => (e: any) => e.code === c;

test('create teams and users, rights through + in **', async () => {
  const {owner, open} = world();
  const {id: team} = await owner.call('~/+', '$.new.team', {name: 'Sales', permissions: [{node: './**', methods: true}]});
  const {id: acc} = await owner.call('~', '$.accounts.create', {email: 'ana@example.test'});
  const {id: user} = await owner.call(team + '/+', '$.new.user', {name: 'Ana', account: acc, permissions: null});
  assert.equal((await owner.call(user, '$.node.get')).account, acc);
  const ana = open(user);
  const {id: app} = await ana.call(team + '/+', '$.new.app', {name: 'bot'});
  assert.equal((await ana.call(app, '$.node.get')).parentId, team);
  await assert.rejects(ana.call('~/+', '$.new.app', {name: 'outside'}), code('pappai.permission_denied'));
  await assert.rejects(owner.call(team + '/+', '$.new.user', {name: 'NoAccount'}), code('pappai.invalid_input'));
  await assert.rejects(owner.call(app + '/+', '$.new.app', {name: 'x'}), code('pappai.not_found'));
});

test('conflict', async () => {
  const {owner} = world();
  const {id} = await owner.call('~/+', '$.new.team', {name: 'T'});
  const {version} = await owner.call(id, '$.permissions.get');
  await owner.call(id, '$.permissions.set', {permissions: [{network: true}], baseVersion: version});
  await assert.rejects(owner.call(id, '$.permissions.set', {permissions: [], baseVersion: version}), code('pappai.conflict'));
  assert.deepEqual((await owner.call(id, '$.permissions.get')).permissions, [{network: true}]);
  await assert.rejects(owner.call(id, '$.permissions.set', {permissions: [{bogus: 1}]}), code('pappai.invalid_input'));
});

test('move rejects', async () => {
  const {owner} = world();
  const {id: r} = await owner.call('~/+', '$.new.team', {name: 'R'});
  const {id: b} = await owner.call(r + '/+', '$.new.team', {name: 'B'});
  const {id: l} = await owner.call(r + '/+', '$.new.team', {name: 'L'});
  await assert.rejects(owner.call(b + '/+', '$.new.move', {node: r}), code('pappai.invalid_input'));
  await owner.call(b, '$.members.add', {node: l});
  await assert.rejects(owner.call(l + '/+', '$.new.move', {node: b}), code('pappai.invalid_input'));
  assert.equal((await owner.call(b, '$.node.get')).parentId, r);
  await assert.rejects(owner.call(r, '$.node.move', {}), code('pappai.invalid_input'));
  await owner.call('~/+', '$.new.move', {node: l});
  assert.equal((await owner.call(l, '$.node.get')).parentId, '~');
});

test('delete cleans memberships', async () => {
  const {owner} = world();
  const {id: g} = await owner.call('~/+', '$.new.team', {name: 'G'});
  const {id: m} = await owner.call('~/+', '$.new.team', {name: 'M', permissions: null});
  await owner.call(g, '$.members.add', {node: m});
  assert.deepEqual((await owner.call(m, '$.memberships.list')).groups, [g]);
  await owner.watch();
  await owner.call(g, '$.node.delete');
  const ev = owner.events();
  assert.ok(ev.some(([name, from]) => name === '$.node.deleted' && from === g));
  assert.ok(ev.some(([name, from, data]) => name === '$.memberships.changed' && from === m && data.group === g && data.action === 'removed'));
  assert.ok(ev.some(([name, from]) => name === '$.access.changed' && from === m));
  assert.deepEqual((await owner.call(m, '$.memberships.list')).groups, []);
});

test('members rules and events', async () => {
  const {owner} = world();
  const {id: g} = await owner.call('~/+', '$.new.team', {name: 'G'});
  const {id: m} = await owner.call('~/+', '$.new.app', {name: 'M', permissions: null});
  await assert.rejects(owner.call(g, '$.members.add', {node: g}), code('pappai.invalid_input'));
  await assert.rejects(owner.call(m, '$.members.get'), code('pappai.not_found'));
  await owner.watch();
  const r = await owner.call(g, '$.members.set', {members: [m]});
  assert.deepEqual(r.members, [m]);
  const ev = owner.events();
  assert.ok(ev.some(([name, from]) => name === '$.members.changed' && from === g));
  assert.ok(ev.some(([name, from, data]) => name === '$.memberships.changed' && from === m && data.action === 'added'));
  await owner.call(g, '$.members.remove', {node: m});
  assert.deepEqual((await owner.call(g, '$.members.get')).members, []);
});

test('readOnly rules allow get but not set', async () => {
  const {owner, open} = world();
  const {id: app} = await owner.call('~/+', '$.new.app', {name: 'reader', permissions: [{node: true, methods: true, readOnly: true}]});
  const reader = open(app);
  assert.equal((await reader.call('~', '$.node.get')).id, '~');
  await assert.rejects(reader.call('~', '$.node.set', {name: 'X'}), code('pappai.permission_denied'));
});

test('node set and clone', async () => {
  const {owner} = world();
  const {id} = await owner.call('~/+', '$.new.team', {name: 'A', description: 'Sales tools'});
  await owner.watch();
  assert.equal((await owner.call(id, '$.node.set', {name: 'B', icon: '🤖'})).version, 2);
  assert.ok(owner.events().some(([name, from, data]) => name === '$.node.changed' && from === id && data.fields.includes('icon')));
  const {id: copy} = await owner.call('~/+', '$.new.clone', {node: id, name: 'C'});
  assert.equal((await owner.call(copy, '$.node.get')).description, 'Sales tools');
});

test('deleting a member notifies its groups and bumps their version', async () => {
  const {owner} = world();
  const {id: g} = await owner.call('~/+', '$.new.team', {name: 'G'});
  const {id: m} = await owner.call('~/+', '$.new.app', {name: 'M'});
  const {version} = await owner.call(g, '$.members.add', {node: m});
  await owner.watch();
  await owner.call(m, '$.node.delete');
  assert.ok(owner.events().some(([name, from]) => name === '$.members.changed' && from === g));
  const after = await owner.call(g, '$.members.get');
  assert.deepEqual(after.members, []);
  assert.ok(after.version > version);
});

const accessChanged = (ev: any[], node: string) => ev.some(([name, from]) => name === '$.access.changed' && from === node);

test('$.access.changed reaches rules outside the changed subtree that select through & or an ID', async () => {
  const {owner} = world();
  const {id: g} = await owner.call('~/+', '$.new.team', {name: 'G'});
  const {id: m} = await owner.call('~/+', '$.new.app', {name: 'M', permissions: null});
  const {id: y} = await owner.call('~/+', '$.new.app', {name: 'Y', permissions: [{node: g + '/&', methods: true}]});
  const {id: t} = await owner.call('~/+', '$.new.team', {name: 'T'});
  const {id: x} = await owner.call('~/+', '$.new.app', {name: 'X', permissions: [{node: t + '/*', methods: true}]});
  await owner.watch();
  await owner.call(g, '$.members.add', {node: m});
  assert.ok(accessChanged(owner.events(), y), 'Y now reaches M through G/&');
  owner.clear();
  await owner.call(t + '/+', '$.new.move', {node: m});
  assert.ok(accessChanged(owner.events(), x), 'X now reaches M through T/*');
});

test('$.access.changed after a permissions change and a move reaches the subtree', async () => {
  const {owner} = world();
  const {id: a} = await owner.call('~/+', '$.new.team', {name: 'A'});
  const {id: child} = await owner.call(a + '/+', '$.new.app', {name: 'C'});
  const {id: b} = await owner.call('~/+', '$.new.team', {name: 'B'});
  await owner.watch();
  await owner.call(a, '$.permissions.set', {permissions: [{network: true}]});
  assert.ok(accessChanged(owner.events(), a) && accessChanged(owner.events(), child));
  assert.ok(!accessChanged(owner.events(), b), 'a rule change stays in its subtree');
  owner.clear();
  await owner.call(b + '/+', '$.new.move', {node: a});
  assert.ok(accessChanged(owner.events(), child));
});

test('$.node.set with a stale baseVersion is a conflict', async () => {
  const {owner} = world();
  const {id} = await owner.call('~/+', '$.new.team', {name: 'A'});
  const {version} = await owner.call(id, '$.node.get');
  await owner.call(id, '$.node.set', {name: 'B', baseVersion: version});
  await assert.rejects(owner.call(id, '$.node.set', {name: 'C', baseVersion: version}), code('pappai.conflict'));
  assert.equal((await owner.call(id, '$.node.get')).name, 'B');
});

test('removing a node that is not listed changes nothing', async () => {
  const {owner} = world();
  const {id: g} = await owner.call('~/+', '$.new.team', {name: 'G'});
  const {id: m} = await owner.call('~/+', '$.new.app', {name: 'M'});
  const {version} = await owner.call(g, '$.members.get');
  await owner.watch();
  const r = await owner.call(g, '$.members.remove', {node: m});
  assert.equal(r.version, version);
  assert.deepEqual(owner.events(), []);
});

test('a lease cannot be cloned', async () => {
  const {owner} = world();
  const {id: app} = await owner.call('~/+', '$.new.app', {name: 'L'});
  const {id: acc} = await owner.call('~', '$.accounts.create', {email: 'h@example.test'});
  const {id: user} = await owner.call('~/+', '$.new.user', {name: 'H', account: acc});
  const {id: lease} = await owner.call(app + '/+', '$.new.lease', {name: 'l', to: [user]});
  await assert.rejects(owner.call('~/+', '$.new.clone', {node: lease}), (e: any) => e.code === 'pappai.invalid_input' && /lease cannot be cloned/.test(e.message));
});

test('an invalid setting reports its path from the method input', async () => {
  const {owner} = world();
  const {id} = await owner.call('~/+', '$.new.team', {name: 'A'});
  const at = (p: Promise<unknown>) => p.then(() => assert.fail('accepted'), (e: any) => e.data?.path);
  assert.equal(await at(owner.call(id, '$.permissions.set', {permissions: [{node: '!x', methods: true}]})), '/permissions/0/node');
  assert.equal(await at(owner.call('~/+', '$.new.team', {name: 'B', permissions: [{bogus: 1}]})), '/permissions/0/bogus');
  assert.equal(await at(owner.call(id, '$.files.set', {files: {open: 1}})), '/files/open');
  assert.equal(await at(owner.call(id, '$.env.set', {env: {inherit: 1}})), '/env/inherit');
});

test('checkPermissions membership follows active memberships: every structural level', async () => {
  const {owner, open} = world();
  const {id: h} = await owner.call('~/+', '$.new.team', {name: 'H', permissions: null});
  const {id: g} = await owner.call('~/+', '$.new.team', {name: 'G', permissions: null});
  const {id: p} = await owner.call('~/+', '$.new.team', {name: 'P', permissions: [{node: h, membership: true}]});
  const {id: m} = await owner.call(p + '/+', '$.new.app', {name: 'M', permissions: null});
  await owner.call(h, '$.members.add', {node: m});
  await owner.call(g, '$.members.add', {node: m});
  assert.deepEqual((await owner.call(m, '$.memberships.list')).groups, [h]);
  const check = async (group: string) => (await open(m).op('checkPermissions', {action: {type: 'membership', node: group}})).result.allowed;
  assert.equal(await check(h), true);
  assert.equal(await check(g), false);
});

test('discover of a root the caller cannot see answers like a missing node', async () => {
  const {owner, open} = world();
  const {id: t} = await owner.call('~/+', '$.new.team', {name: 'Hidden'});
  const {id: app} = await owner.call('~/+', '$.new.app', {name: 'Blind', permissions: []});
  const blind = open(app);
  const hidden = await blind.op('discover', {node: t});
  const missing = await blind.op('discover', {node: 'nope'});
  assert.equal(hidden.error?.code, 'pappai.not_found');
  assert.equal(missing.error?.code, 'pappai.not_found');
  assert.deepEqual((await blind.op('discover', {})).result, {nodes: []});
});
