// $.lifecycle.restart: statuses, what it refuses, and processes of the previous run that are still ending.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppsRuntime } from '../src/apps.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const statuses = (out: any[]) => out.filter(m => m.method === '$.event' && m.params.name === '$.lifecycle.changed').map(m => m.params.data.status);

test('restart goes through stopping and stopped to running, and only from running', async () => {
  const w = appWorld();
  const id = w.ctx.tree.create('~', 'app', {name: 'a'}).id;
  const restart = () => w.owner.call(id, '$.lifecycle.restart');
  assert.equal((await restart()).error.code, 'pappai.invalid_input');
  await w.owner.call(id, '$.app.configure', {manifest: {handlers: {}, features: {}}});
  await w.owner.req('subscriptions.add', {subscriptions: [{id: 'a', node: id}]});
  // An APP that somebody stopped, or that failed, does not come up through a restart.
  assert.equal((await restart()).error.code, 'pappai.app_stopped');
  (w.ctx.apps as AppsRuntime).stop(id, 'error', 'broken');
  assert.equal((await restart()).error.code, 'pappai.app_stopped');
  assert.equal((await w.owner.call(id, '$.lifecycle.get')).result.status, 'error');
  await w.owner.call(id, '$.lifecycle.start');
  const seen = w.owner.out.length;
  assert.deepEqual((await restart()).result, {status: 'running'});
  assert.deepEqual(statuses(w.owner.out.slice(seen)), ['stopping', 'stopped', 'running']);
  assert.deepEqual((await w.owner.call(id, '$.lifecycle.get')).result, {status: 'running', reason: null});
});

test('restart is a right of its own and only APPs have it', async () => {
  const w = appWorld();
  const id = await w.app({handlers: {}, features: {}});
  const other = (methods: string[]) => w.open(w.ctx.tree.create('~', 'app', {name: 's', permissions: [{node: id, methods}]} as never).id);
  assert.equal((await other(['$.lifecycle.start', '$.lifecycle.stop']).call(id, '$.lifecycle.restart')).error.code, 'pappai.permission_denied');
  assert.deepEqual((await other(['$.lifecycle.restart']).call(id, '$.lifecycle.restart')).result, {status: 'running'});
  const user = w.ctx.tree.create('~', 'user', {name: 'u'} as never).id;
  assert.ok((await w.owner.call(user, '$.lifecycle.restart')).error);
  assert.ok('$.lifecycle.restart' in (await w.owner.req('help', {node: id, features: true})).result);
  assert.ok(!('$.lifecycle.restart' in (await w.owner.req('help', {node: user, features: true})).result));
});

test('restart ends running calls and starts autorun handlers again', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({handlers: {long: sh('sleep 30'), count: {run: {command: '/bin/sh', args: ['-c', 'pappai publish x.up "{}"; sleep 30']}, persistent: true, autorun: true}},
    features: {'x.long': method('long'), 'x.up': {type: 'event', description: 'Up.'}}});
  await w.owner.req('subscriptions.add', {subscriptions: [{id: 'a', node: id, events: 'x.up'}]});
  const long = w.owner.call(id, 'x.long');
  await sleep(1000);
  const seen = w.owner.out.length;
  assert.deepEqual((await w.owner.call(id, '$.lifecycle.restart')).result, {status: 'running'});
  assert.equal((await long).error.code, 'pappai.app_stopped');
  await sleep(1500);
  assert.equal(w.owner.out.slice(seen).filter(m => m.params?.name === 'x.up').length, 1);
});

test('a process of the previous run cannot fail or change the restarted APP', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const late = `trap '' INT; sleep 2; pappai update '{"features": {"x.late": {"type": "method", "handler": "main", "description": "Late."}}}'; pappai fail late`;
  const id = await w.app({handlers: {main: sh(late)}, features: {'x.main': method('main')}});
  void w.owner.call(id, 'x.main');
  await sleep(700);
  await w.owner.call(id, '$.lifecycle.restart');
  await sleep(3500);
  assert.deepEqual((await w.owner.call(id, '$.lifecycle.get')).result, {status: 'running', reason: null});
  assert.ok(!('x.late' in (await w.owner.req('help', {node: id, features: true})).result));
});

test('a failure just before a restart does not stop the restarted APP', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({handlers: {main: {...sh('exit 1'), onFailure: 'error'}}, features: {'x.main': method('main')}});
  await assert.rejects(w.ctx.apps!.call(id, 'x.main', {}, {from: '~'} as never));
  w.ctx.apps!.stop(id); w.ctx.apps!.start(id);
  await sleep(100);
  assert.equal((await w.owner.call(id, '$.lifecycle.get')).result.status, 'running');
});
