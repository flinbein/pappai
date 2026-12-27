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
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-ops-')), 'pappai.sqlite')));
  const t = ctx.tree;
  const sales = t.create('~', 'team', {name: 'Sales', permissions: null}).id;
  const ana = t.create(sales, 'user', {name: 'Ana', account: 'a', permissions: [{node: '../*', discover: true}, {node: './...', discover: true}]}).id;
  const bot = t.create(sales, 'app', {name: 'bot'}).id;
  const dev = t.create('~', 'team', {name: 'Dev'}).id;
  const secret = t.create(dev, 'app', {name: 'secret'}).id;
  let n = 0;
  const open = (nodeId: string, owner = false) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner}, line => out.push(JSON.parse(line)), builtinOps);
    const req = async (method: string, params: unknown = {}) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      await new Promise(r => setImmediate(r));
      return out.find(m => m.id === id);
    };
    return {conn, req};
  };
  return {ctx, sales, ana, bot, dev, secret, open};
}

test('discover shows permitted nodes and their ancestors', async () => {
  const {ana, sales, bot, secret, open} = world();
  const ids = (await open(ana).req('discover')).result.nodes.map((x: any) => x.id);
  assert.ok(ids.includes(bot) && ids.includes(sales) && ids.includes('~'));
  assert.ok(!ids.includes(secret));
  const all = (await open('~', true).req('discover', {description: true})).result.nodes;
  assert.ok(all.some((x: any) => x.id === secret && 'description' in x));
});

test('help lists methods by node type', async () => {
  const {ana, sales, bot, open} = world();
  const owner = open('~', true);
  const team = (await owner.req('help', {node: sales, features: true})).result;
  assert.ok('$.members.add' in team && team['$.node.get'].readOnly === true);
  const app = (await owner.req('help', {node: bot, features: true})).result;
  assert.ok(!('$.members.add' in app));
  assert.ok('$.new.app' in (await owner.req('help', {node: sales + '/+', features: true})).result);
  assert.ok('$.node' in (await open(ana).req('help', {node: bot})).result);
  assert.deepEqual((await open(bot).req('help', {node: sales})).result, {});
});

test('help of a node that one may call but not discover', async () => {
  const {ctx, bot, secret, sales, open} = world();
  const app = ctx.tree.create(sales, 'app', {name: 'agent', permissions: [{node: secret, methods: 'x.run'}]}).id;
  const a = open(app);
  // Every level of the path has to allow it.
  ctx.tree.setPermissions(sales, [{node: './**', methods: true}]);
  assert.deepEqual((await a.req('help', {node: secret})).result, {});
  ctx.tree.setPermissions(sales, [{node: secret, events: true}]);
  assert.ok('$.node' in (await a.req('help', {node: secret})).result);
  assert.ok(!(await a.req('discover')).result.nodes.some((x: any) => x.id === secret));
  // An APP may always call its own methods, and so read about them.
  assert.ok('$.node' in (await open(bot).req('help', {node: bot})).result);
});

test('checkPermissions', async () => {
  const {ana, bot, secret, open} = world();
  const a = open(ana);
  const action = {type: 'discover', node: bot};
  assert.deepEqual((await a.req('checkPermissions', {action})).result, {allowed: true});
  assert.deepEqual((await a.req('checkPermissions', {action: {type: 'discover', node: secret}})).result, {allowed: false});
  assert.deepEqual((await a.req('checkPermissions', {action, mode: 'withoutData'})).result, {decision: 'allowed'});
  assert.equal((await a.req('checkPermissions', {action, as: secret})).error.code, 'pappai.permission_denied');
  assert.equal((await a.req('checkPermissions', {action, as: 'missing'})).error.code, 'pappai.permission_denied');
  assert.deepEqual((await open('~', true).req('checkPermissions', {action: {type: 'discover', node: secret}, as: ana})).result, {allowed: false});
  assert.equal((await a.req('checkPermissions', {action: {type: 'bogus'}})).error.code, 'pappai.invalid_input');
});

test('as switches the administrator identity once', async () => {
  const {ana, open} = world();
  const owner = open('~', true);
  assert.equal((await owner.req('as', {node: ana})).result.id, ana);
  assert.equal((await owner.req('me')).result.id, ana);
  assert.equal((await owner.req('as', {node: '~'})).error.code, 'pappai.permission_denied');
  assert.equal((await open(ana).req('as', {node: '~'})).error.code, 'pappai.permission_denied');
});

test('discover does not reveal descriptions of nodes the subject cannot discover', async () => {
  const {ctx, open} = world();
  const t = ctx.tree;
  const hidden = t.create('~', 'team', {name: 'Hidden', description: 'secret plans'}).id;
  const child = t.create(hidden, 'app', {name: 'child'}).id;
  const viewer = t.create('~', 'app', {name: 'viewer', permissions: [{node: child, discover: true}]}).id;
  const nodes = (await open(viewer).req('discover', {description: true})).result.nodes;
  const h = nodes.find((n: any) => n.id === hidden);
  assert.ok(h, 'ancestors stay visible');
  assert.ok(!('description' in h) || h.description === undefined);
  assert.equal(nodes.find((n: any) => n.id === child).description, null);
});
