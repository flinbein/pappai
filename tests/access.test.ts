// One decision for every call (src/access.ts): checkPermissions answers what the call does, handlers never look at
// permissions, and restrictPermissions applies the same decision to other nodes.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';
import { SYSTEM_METHODS } from '../src/system.ts';

const ALL = [{node: true, methods: true, checkPermissions: true, discover: true, lease: true}];
const DENIED = 'pappai.permission_denied';

function world() {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-access-')), 'pappai.sqlite')));
  let n = 0;
  const open = (nodeId: string, owner = false) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner}, line => out.push(JSON.parse(line)), builtinOps);
    ctx.bus.attach(conn);
    const req = async (method: string, params: unknown = {}) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      await new Promise(r => setImmediate(r));
      return out.find(m => m.id === id);
    };
    const call = (node: string, method: string, input: unknown = {}, extra: object = {}) => req('call', {node, method, input, ...extra});
    const allowed = async (node: string, method: string, data?: unknown, as?: string) =>
      (await req('checkPermissions', {action: {type: 'call', node, method, ...(data !== undefined ? {data} : {})}, ...(as ? {as} : {})})).result.allowed;
    const decision = async (node: string, method: string) => (await req('checkPermissions', {action: {type: 'call', node, method}, mode: 'withoutData'})).result.decision;
    return {req, call, allowed, decision};
  };
  const node = (type: 'team' | 'user' | 'app', permissions: unknown[] | null = [], parent = '~') =>
    ctx.tree.create(parent, type, {name: type, permissions, ...(type === 'user' ? {account: 'none'} : {})}).id;
  const owner = open('~', true);
  const lease = async (lessor: string, to: string[], extra: object = {}) => (await owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to, ...extra})).result.id as string;
  const through = async (holder: string, id: string) => { const c = open(holder); assert.ok((await c.req('as', {node: id})).result); return c; };
  return {ctx, open, node, owner, lease, through};
}

// The check and the call agree. The call changes the tree, so the check comes first.
async function agree(c: ReturnType<ReturnType<typeof world>['open']>, node: string, method: string, input: object, expected: boolean, note: string) {
  assert.equal(await c.allowed(node, method, input), expected, `checkPermissions: ${note}`);
  const r = await c.call(node, method, input);
  assert.equal(r.error?.code, expected ? undefined : DENIED, `call: ${note} ${JSON.stringify(r)}`);
  return r;
}

test('moving and cloning need the right on the source, and the refusal names it', async () => {
  for (const kind of ['move', 'clone']) {
    const w = world();
    const dest = w.node('team'), src = w.node('team');
    const half = w.open(w.node('user', [{node: `${dest}/+`, methods: true}]));
    const r = await agree(half, `${dest}/+`, `$.new.${kind}`, {node: src}, false, 'only the destination');
    assert.match(r.error.message, new RegExp(`\\$\\.node\\.${kind} on ${src}`));
    assert.equal(await half.decision(`${dest}/+`, `$.new.${kind}`), 'dependsOnData');
    const source = w.open(w.node('user', [{node: src, methods: `$.node.${kind}`}]));
    await agree(source, `${dest}/+`, `$.new.${kind}`, {node: src}, false, 'only the source');
    assert.equal(await source.decision(`${dest}/+`, `$.new.${kind}`), 'denied');
    const both = w.open(w.node('user', [{node: `${dest}/+`, methods: true}, {node: src, methods: `$.node.${kind}`}]));
    await agree(both, `${dest}/+`, `$.new.${kind}`, {node: src}, true, 'both');
  }
});

test('$.node.move and $.node.clone are rights, not methods', async () => {
  const w = world();
  const team = w.node('team');
  const user = w.open(w.node('user', [{node: team, methods: '$.node.move', discover: true}]));
  assert.equal(await user.allowed(team, '$.node.move'), true, 'a right can be checked');
  assert.equal(await user.allowed(team, '$.node.clone'), false);
  const entry = (await user.req('help', {node: team, features: '$.node.move', doc: true})).result['$.node.move'];
  assert.equal(entry.type, 'document');
  assert.match(entry.doc, /\$\.new\.move/);
  for (const c of [w.owner, user]) {
    const {error} = await c.call(team, '$.node.move');
    assert.equal(error.code, 'pappai.not_found');
    assert.match(error.message, /right.*\$\.new\.move/);
  }
});

test('the parties of a lease: the check answers what the call does', async () => {
  const w = world();
  const lessor = w.node('user'), holder = w.node('user'), other = w.node('user', ALL);
  const id = await w.lease(lessor, [holder], {expires: '2100-01-01T00:00:00Z'});
  const L = w.open(lessor), H = w.open(holder), O = w.open(other);
  await agree(H, id, '$.lease.get', {}, true, 'the holder reads it');
  await agree(H, id, '$.permissions.get', {}, false, 'the holder does not read its rules');
  await agree(H, id, '$.lease.set', {expires: '2101-01-01T00:00:00Z'}, false, 'the holder cannot prolong');
  await agree(H, id, '$.lease.set', {expires: 'nonsense'}, false, 'a time that cannot be read');
  await agree(H, id, '$.lease.set', {expires: '2099-01-01T00:00:00Z'}, true, 'the holder shortens');
  assert.equal(await H.decision(id, '$.lease.set'), 'dependsOnData');
  await agree(O, id, '$.lease.set', {delegate: true}, false, 'delegate is the lessor\'s only');
  assert.equal(await O.decision(id, '$.lease.set'), 'dependsOnData');
  await agree(L, id, '$.lease.set', {delegate: true}, true, 'the lessor');
  assert.equal(await L.allowed(id, '$.node.delete'), true);
  await agree(H, id, '$.node.delete', {}, true, 'the holder gives it back');
});

test('lending: the lessor lends from itself, to whom its own rules allow', async () => {
  const w = world();
  const friend = w.node('user'), stranger = w.node('user');
  const lessor = w.node('user', [{node: friend, lease: true}]);
  const L = w.open(lessor);
  await agree(L, `${lessor}/+`, '$.new.lease', {name: 'l', to: [friend]}, true, 'to a friend');
  await agree(L, `${lessor}/+`, '$.new.lease', {name: 'l', to: [lessor]}, true, 'to itself');
  const r = await agree(L, `${lessor}/+`, '$.new.lease', {name: 'l', to: [friend, stranger]}, false, 'one of two');
  assert.match(r.error.message, new RegExp(stranger));
  assert.equal(await L.decision(`${lessor}/+`, '$.new.lease'), 'dependsOnData');
  // An administrator needs its own permit, and lends no further than the lessor may.
  const admin = w.open(w.node('user', [{node: `${lessor}/+`, methods: true}, {node: true, lease: true}]));
  await agree(admin, `${lessor}/+`, '$.new.lease', {name: 'l', to: [stranger]}, false, 'the lessor may not');
  await agree(admin, `${lessor}/+`, '$.new.lease', {name: 'l', to: [friend]}, true, 'the lessor may');
  await agree(w.open(friend), `${lessor}/+`, '$.new.lease', {name: 'l', to: [friend]}, false, 'no permit');
});

test('adding holders: delegate and the lend permit of the holder', async () => {
  const w = world();
  const next = w.node('user'), lessor = w.node('user', ALL);
  const may = w.node('user', [{node: next, lease: true}]), mayNot = w.node('user');
  const id = await w.lease(lessor, [may, mayNot], {delegate: false});
  await agree(w.open(may), id, '$.lease.holders.add', {node: next}, false, 'delegate is off');
  await w.owner.call(id, '$.lease.set', {delegate: 1});
  await agree(w.open(mayNot), id, '$.lease.holders.add', {node: next}, false, 'no lend permit');
  await agree(w.open(lessor), id, '$.lease.holders.add', {node: next}, false, 'the lessor is not a holder');
  await agree(w.open(may), id, '$.lease.holders.add', {node: next}, true, 'both');
});

test('through a lease nobody makes or changes leases, whatever the rules say', async () => {
  const w = world();
  const holder = w.node('user'), lessor = w.node('user', ALL), app = w.node('app');
  const id = await w.lease(lessor, [holder], {rpc: true, delegate: true}), other = await w.lease(lessor, [holder]);
  const c = await w.through(holder, id);
  for (const [node, method, input] of [[`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder]}], [other, '$.lease.set', {expires: null}], [other, '$.node.delete', {}],
    [id, '$.lease.holders.add', {node: app}], [other, '$.permissions.set', {permissions: []}], [app, '$.app.setup', {}], ['~', '$.accounts.list', {}]] as const) {
    await agree(c, node, method, input, false, method);
    assert.equal(await w.open(lessor).allowed(node, method, input, id), false, `the lessor checks its lease: ${method}`);
  }
  await agree(c, other, '$.lease.get', {}, true, 'reading is allowed');
});

test('accounts: only USERs and owners, whatever the rules say', async () => {
  const w = world();
  const user = w.open(w.node('user', ALL)), app = w.open(w.node('app', ALL));
  const {id: ownerAccount} = (await w.owner.call('~', '$.accounts.create', {email: 'o@example.test', owner: true})).result;
  const {id: plain} = (await w.owner.call('~', '$.accounts.create', {email: 'p@example.test'})).result;
  await agree(app, '~', '$.accounts.list', {}, false, 'an APP');
  await agree(user, '~', '$.accounts.list', {}, true, 'a USER');
  await agree(user, '~', '$.accounts.create', {email: 'x@example.test', owner: true}, false, 'making an owner');
  await agree(user, '~', '$.accounts.setEmail', {account: plain, email: 'y@example.test'}, false, 'owners only');
  await agree(user, '~', '$.accounts.delete', {account: ownerAccount}, false, 'an owner account');
  assert.equal(await user.decision('~', '$.accounts.delete'), 'dependsOnData');
  await agree(user, '~', '$.accounts.delete', {account: plain}, true, 'a plain account');
});

test('$.app.setup needs only its own permit', async () => {
  const w = world();
  const app = w.node('app');
  await agree(w.open(w.node('user', [{node: app, methods: '$.app.setup'}])), app, '$.app.setup', {}, true, 'setup');
  await agree(w.open(w.node('user', [{node: app, methods: '$.app.configure'}])), app, '$.app.setup', {}, false, 'configure is not setup');
});

test('restrictPermissions: a system call must be allowed to every listed node too', async () => {
  const w = world();
  const team = w.node('team'), src = w.node('team');
  const weak = w.node('user', [{node: team, methods: true}]), dest = w.node('team');
  const taker = w.node('user', [{node: `${dest}/+`, methods: true}]);
  const cron = w.open(w.node('app', ALL));
  assert.ok((await cron.call(team, '$.node.set', {name: 'a'}, {restrictPermissions: [weak]})).result);
  const no = await cron.call(src, '$.node.set', {name: 'a'}, {restrictPermissions: [weak]});
  assert.equal(no.error.code, DENIED);
  assert.match(no.error.message, new RegExp(weak));
  // The second right of a method is checked for the listed node as well: this is the way around that must stay shut.
  assert.equal((await cron.call(`${dest}/+`, '$.new.move', {node: src}, {restrictPermissions: [taker]})).error.code, DENIED);
  assert.equal(w.ctx.tree.get(src)!.parentId, '~');
  // The caller needs the right itself, too.
  const poor = w.open(w.node('app', [{node: true, checkPermissions: true}]));
  assert.equal((await poor.call(team, '$.node.get', {}, {restrictPermissions: [weak]})).error.code, DENIED);
  // A TEAM may be listed as well.
  assert.equal((await cron.call(team, '$.node.get', {}, {restrictPermissions: [w.node('team')]})).error.code, DENIED);
  // An owner's rights do not extend to the listed nodes.
  assert.equal((await w.owner.call(src, '$.node.get', {}, {restrictPermissions: [weak]})).error.code, DENIED);
  assert.ok((await w.owner.call(team, '$.node.get', {}, {restrictPermissions: [weak]})).result);
});

test('restrictPermissions: leases count as they are now', async () => {
  const w = world();
  const team = w.node('team');
  const lessor = w.node('user', ALL), holder = w.node('user');
  const id = await w.lease(lessor, [holder], {rpc: [{node: team, methods: '$.node.get'}]});
  const cron = w.open(w.node('app', ALL));
  const get = () => cron.call(team, '$.node.get', {}, {restrictPermissions: [id]});
  assert.ok((await get()).result);
  assert.equal((await cron.call(team, '$.node.set', {name: 'x'}, {restrictPermissions: [id]})).error.code, DENIED);
  assert.equal((await cron.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder]}, {restrictPermissions: [id]})).error.code, DENIED, 'what a lease can never do');
  await w.owner.call(id, '$.lifecycle.stop');
  assert.equal((await get()).error.code, 'pappai.lease_suspended');
  await w.owner.call(id, '$.lifecycle.start');
  await w.owner.call(id, '$.node.delete');
  assert.equal((await get()).error.code, DENIED);
});

test('restrictPermissions: checking a node needs the permit; oneself and own leases do not', async () => {
  const w = world();
  const team = w.node('team'), weak = w.node('user', ALL), holder = w.node('user');
  const me = w.node('user', [{node: true, methods: true}, {node: holder, lease: true}]);
  const c = w.open(me);
  const blind = await c.call(team, '$.node.get', {}, {restrictPermissions: [weak]});
  assert.equal(blind.error.code, DENIED);
  const missing = await c.call(team, '$.node.get', {}, {restrictPermissions: ['nope']});
  assert.equal(missing.error.message.replace('nope', weak), blind.error.message, 'a missing node looks the same');
  assert.ok((await c.call(team, '$.node.get', {}, {restrictPermissions: [me]})).result);
  const own = await w.lease(me, [holder], {rpc: []});
  assert.equal((await c.call(team, '$.node.get', {}, {restrictPermissions: [own]})).error.code, DENIED);
  // A stopped USER cannot act, so nobody acts with its rights either.
  const cron = w.open(w.node('app', ALL));
  w.ctx.users.stop(weak);
  assert.equal((await cron.call(team, '$.node.get', {}, {restrictPermissions: [weak]})).error.code, DENIED);
});

test('call refuses what it does not understand', async () => {
  const w = world();
  const bad = async (extra: object, path: string) => {
    const {error} = await w.owner.call('~', '$.node.get', {}, extra);
    assert.deepEqual([error?.code, error?.data?.path], ['pappai.invalid_input', path], JSON.stringify(extra));
  };
  await bad({restrict: []}, '/restrict');
  await bad({timeout: 5}, '/timeout');
  for (const timeoutMs of [0, -1, 1.5, '5', null, 2 ** 31]) await bad({timeoutMs}, '/timeoutMs');
  for (const restrictPermissions of ['x', [1], {}, Array(17).fill('~')]) await bad({restrictPermissions}, '/restrictPermissions');
  await bad({restrictPermissions: ['~'], lease: {files: true}}, '/restrictPermissions');
  assert.ok((await w.owner.call('~', '$.node.get', {}, {timeoutMs: 1000, restrictPermissions: []})).result);
});

test('no handler of a system method looks at permissions', () => {
  for (const [name, m] of Object.entries(SYSTEM_METHODS)) assert.doesNotMatch(String(m.handler), /authorize|permission_denied|identity\.lease/, name);
  assert.doesNotMatch(readFileSync('src/leases.ts', 'utf8'), /from '\.\/authorize\.ts'/);
});
