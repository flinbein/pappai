// `to` of publish names exact receivers: an APP and its leases are different ones.
import assert from 'node:assert/strict';
import test from 'node:test';
import { appWorld } from './apps-helpers.ts';

test('an event for an APP does not reach its leases, and one for a lease does not reach the APP', async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const src = await w.app({handlers: {}, features: {'s.e': {type: 'event', description: 'E.'}}});
  const app = await w.app({handlers: {}, features: {}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a', permissions: []}).id;
  const lend = async (rpc: unknown) => (await w.owner.call(`${app}/+`, '$.new.lease', {name: 'l', to: [holder], rpc})).result.id as string;
  const lease = await lend([{node: src, events: 's.e'}]), other = await lend([{node: src, events: 's.e'}]), deaf = await lend([{node: src, methods: true}]);
  const pub = w.open(src);
  const listeners = {app: w.open(app), lease: w.open(holder), other: w.open(holder), deaf: w.open(holder)};
  for (const [name, id] of Object.entries({lease, other, deaf})) assert.ok((await listeners[name as 'lease'].req('as', {node: id})).result, name);
  for (const c of Object.values(listeners)) await c.req('subscriptions.add', {subscriptions: [{id: 's', node: src, events: 's.e'}]});
  const receivers = async (to?: unknown) => {
    const before = Object.values(listeners).map(c => c.out.length);
    assert.deepEqual((await pub.req('publish', {event: 's.e', data: {}, ...(to === undefined ? {} : {to})})).result, {});
    return Object.keys(listeners).filter((_, i) => Object.values(listeners)[i].out.slice(before[i]).some(m => m.method === '$.event' && m.params.name === 's.e'));
  };
  assert.deepEqual(await receivers(), ['app', 'lease', 'other']);
  assert.deepEqual(await receivers(app), ['app']);
  assert.deepEqual(await receivers(lease), ['lease']);
  assert.deepEqual(await receivers([app, lease]), ['app', 'lease']);
  assert.deepEqual(await receivers([app, `${app}/*`]), ['app', 'lease', 'other']);
});
