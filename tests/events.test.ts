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
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-ev-')), 'pappai.sqlite')));
  const x = ctx.tree.create('~', 'app', {name: 'X'}).id;
  const y = ctx.tree.create('~', 'app', {name: 'Y'}).id;
  const watcher = ctx.tree.create('~', 'app', {name: 'W', permissions: [{node: x, events: true}]}).id;
  const open = (nodeId: string, owner = false) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner}, line => out.push(JSON.parse(line)), builtinOps);
    ctx.bus.attach(conn);
    const send = (m: unknown) => conn.receive(Buffer.from(JSON.stringify(m) + '\n'));
    return {conn, out, send, events: () => out.filter(m => m.method === '$.event')};
  };
  return {ctx, x, y, watcher, open};
}
const settle = () => new Promise(r => setImmediate(r));

test('a subscription receives matching events from its source only', async () => {
  const {ctx, x, y, watcher, open} = world();
  const w = open(watcher);
  w.send({id: 1, method: 'subscriptions.add', params: {subscriptions: [{id: 's', node: x, events: '$.node.*'}]}});
  await settle();
  ctx.bus.emit(x, '$.node.changed', {fields: ['name']});
  ctx.bus.emit(y, '$.node.changed', {fields: ['name']});
  ctx.bus.emit(x, '$.permissions.changed', {});
  assert.deepEqual(w.events(), [{method: '$.event', params: {name: '$.node.changed', from: x, data: {fields: ['name']}, subscriptionIds: ['s']}}]);
});

test('two matching subscriptions produce one notification', async () => {
  const {ctx, x, watcher, open} = world();
  const w = open(watcher);
  w.send({id: 1, method: 'subscriptions.set', params: {subscriptions: [{id: 'a'}, {id: 'b', events: '$.node.changed'}]}});
  await settle();
  ctx.bus.emit(x, '$.node.changed', {});
  assert.deepEqual(w.events().map(e => e.params.subscriptionIds), [['a', 'b']]);
});

test('events need the events permission', async () => {
  const {ctx, y, watcher, open} = world();
  const w = open(watcher);
  w.send({id: 1, method: 'subscriptions.add', params: {subscriptions: [{id: 's'}]}});
  await settle();
  ctx.bus.emit(y, '$.node.changed', {});
  assert.deepEqual(w.events(), []);
});

test('delete, get and closed connections', async () => {
  const {ctx, x, watcher, open} = world();
  const w = open(watcher);
  w.send({id: 1, method: 'subscriptions.add', params: {subscriptions: [{id: 's'}, {id: 't'}]}});
  w.send({id: 2, method: 'subscriptions.delete', params: {ids: ['s']}});
  w.send({id: 3, method: 'subscriptions.get', params: {}});
  w.send({id: 4, method: 'subscriptions.add', params: {subscriptions: [{id: 't'}]}});
  await settle();
  assert.deepEqual(w.out.find(m => m.id === 3).result, {subscriptions: [{id: 't'}]});
  assert.equal(w.out.find(m => m.id === 4).error.code, 'pappai.invalid_input');
  w.conn.close();
  ctx.bus.emit(x, '$.node.changed', {});
  assert.deepEqual(w.events(), []);
});

test('invalid subscription filters are rejected and cannot break delivery', async () => {
  const {ctx, x, watcher, open} = world();
  const bad = open(watcher);
  bad.send({id: 1, method: 'subscriptions.add', params: {subscriptions: [{id: 's', events: 42}]}});
  bad.send({id: 2, method: 'subscriptions.add', params: {subscriptions: [{id: 't', events: 'a.**.b'}]}});
  await settle();
  assert.equal(bad.out.find(m => m.id === 1).error.code, 'pappai.invalid_input');
  assert.equal(bad.out.find(m => m.id === 2).error.code, 'pappai.invalid_input');
  const good = open(watcher);
  good.send({id: 1, method: 'subscriptions.add', params: {subscriptions: [{id: 'ok'}]}});
  await settle();
  assert.doesNotThrow(() => ctx.bus.emit(x, '$.node.changed', {}));
  assert.equal(good.events().length, 1);
});

test('a schema in a subscription filters by the data of the event', async () => {
  const {ctx, x, watcher, open} = world();
  const w = open(watcher);
  const chat = {type: 'object', properties: {chat: {const: 5}}, required: ['chat']};
  w.send({id: 1, method: 'subscriptions.add', params: {subscriptions: [{id: 'five', events: {'msg.*': chat}}, {id: 'all', events: {'msg.new': true}}]}});
  await settle();
  ctx.bus.emit(x, 'msg.new', {chat: 4});
  ctx.bus.emit(x, 'msg.new', {chat: 5});
  ctx.bus.emit(x, 'msg.edited', {chat: 4});
  ctx.bus.emit(x, 'msg.edited', {chat: 5});
  assert.deepEqual(w.events().map(e => [e.params.name, e.params.data.chat, e.params.subscriptionIds]),
    [['msg.new', 4, ['all']], ['msg.new', 5, ['five', 'all']], ['msg.edited', 5, ['five']]]);
});
