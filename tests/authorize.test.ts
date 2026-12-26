import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activeMemberships, authorize } from '../src/authorize.ts';
import { openDatabase } from '../src/db.ts';
import type { Action } from '../src/rules.ts';
import { Tree } from '../src/tree.ts';

const isReadOnly = () => false;
const newTree = () => new Tree(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-auth-')), 'pappai.sqlite')));
const run = (target: string): Action => ({type: 'call', node: target, method: 'x.run'});
const can = (t: Tree, subject: string, action: Action, withoutData = false) => authorize(t.snapshot(), subject, action, {isReadOnly, withoutData});

// RICARDO (open to its subtree) > BOTS, LOGGERS; TARGET is outside. Groups grant their members x.run on TARGET.
function world() {
  const t = newTree();
  const target = t.create('~', 'app', {name: 'TARGET'});
  const ricardo = t.create('~', 'team', {name: 'RICARDO', permissions: null});
  const grant = (name: string, parent: string) => t.create(parent, 'team', {name, permissions: [{node: target.id, methods: 'x.run'}, {membership: true, node: true}]});
  const bots = grant('BOTS', ricardo.id);
  const loggers = grant('LOGGERS', ricardo.id);
  return {t, target: target.id, ricardo: ricardo.id, bots: bots.id, loggers: loggers.id};
}

test('structural restrictions hold without membership', () => {
  const {t, target, ricardo} = world();
  const app = t.create(ricardo, 'app', {name: 'a', permissions: null});
  t.setPermissions(ricardo, []);
  assert.equal(can(t, app.id, run(target)), 'denied');
});

test('example 1: a parent cannot become a member of its child', () => {
  const {t, ricardo, bots} = world();
  assert.throws(() => t.setMembers(bots, [ricardo]));
  assert.deepEqual(activeMemberships(t.snapshot(), ricardo, isReadOnly), []);
});

test('example 2: mutual sibling membership terminates and revokes', () => {
  const {t, target, bots, loggers} = world();
  t.setPermissions(loggers, [{membership: true, node: true}]);
  const botApp = t.create(bots, 'app', {name: 'bot', permissions: null});
  const logApp = t.create(loggers, 'app', {name: 'log', permissions: null});
  t.setMembers(bots, [loggers]);
  t.setMembers(loggers, [bots]);
  assert.equal(can(t, logApp.id, run(target)), 'allowed');   // through membership in BOTS
  assert.equal(can(t, botApp.id, run(target)), 'allowed');
  t.setMembers(bots, []);
  assert.equal(can(t, logApp.id, run(target)), 'denied');
});

test('example 3: diamond through a group that is a member of the parent', () => {
  const {t, target, bots, loggers} = world();
  t.setPermissions(bots, [{membership: true, node: true}]);
  const botApp = t.create(bots, 'app', {name: 'bot', permissions: [{membership: true, node: true}]});
  t.setMembers(loggers, [botApp.id]);
  t.setMembers(bots, [loggers]);
  assert.equal(can(t, botApp.id, run(target)), 'allowed');
  t.setPermissions(botApp.id, [{membership: true, node: loggers, deny: true}, {membership: true, node: true}]);
  assert.equal(can(t, botApp.id, run(target)), 'denied');
});

test('example 4: guest groups form a cycle of length four', () => {
  const {t, target, bots, loggers} = world();
  t.setPermissions(loggers, [{membership: true, node: true}]);
  const botsMembers = t.create(bots, 'team', {name: 'BOTS_MEMBERS', permissions: [{node: target, methods: 'x.run'}, {membership: true, node: true}]});
  const loggersMembers = t.create(loggers, 'team', {name: 'LOGGERS_MEMBERS', permissions: [{membership: true, node: true}]});
  t.setMembers(botsMembers.id, [loggers]);
  t.setMembers(loggersMembers.id, [bots]);
  const logApp = t.create(loggers, 'app', {name: 'log', permissions: null});
  assert.equal(can(t, logApp.id, run(target)), 'allowed');
  t.setMembers(botsMembers.id, []);
  assert.equal(can(t, logApp.id, run(target)), 'denied');
});

test('owner and data-dependent decisions', () => {
  const {t, target} = world();
  const lone = t.create('~', 'app', {name: 'lone', permissions: [{node: target, methods: {'x.run': {type: 'object', required: ['ok']}}}]});
  assert.equal(authorize(t.snapshot(), lone.id, run(target), {isReadOnly, owner: true}), 'allowed');
  assert.equal(can(t, lone.id, run(target), true), 'dependsOnData');
  assert.equal(can(t, lone.id, {...run(target), data: {ok: 1}} as Action), 'allowed');
});

test('mutual membership of many groups stays fast', () => {
  const t = newTree();
  const target = t.create('~', 'app', {name: 'TARGET'}).id;
  const groups = Array.from({length: 12}, (_, i) => t.create('~', 'team', {name: `G${i}`, permissions: [{membership: true, node: true}]}).id);
  for (const g of groups) t.setMembers(g, groups.filter(x => x !== g));
  t.setPermissions(groups[11], [{node: target, methods: 'x.run'}, {membership: true, node: true}]);
  const app = t.create(groups[0], 'app', {name: 'a', permissions: null});
  const start = Date.now();
  assert.equal(can(t, app.id, run(target)), 'allowed');
  assert.equal(can(t, app.id, {type: 'call', node: target, method: 'x.other'}), 'denied');
  assert.ok(Date.now() - start < 500, `took ${Date.now() - start} ms`);
});

test('an app always may call its own application methods, system ones as before', () => {
  const t = newTree();
  const team = t.create('~', 'team', {name: 't', permissions: []}).id;
  const app = t.create(team, 'app', {name: 'a', permissions: []}).id;
  const other = t.create(team, 'app', {name: 'b', permissions: []}).id;
  const call = (node: string, method: string): Action => ({type: 'call', node, method});
  assert.equal(can(t, app, call(app, 'x.ping')), 'allowed');
  assert.equal(can(t, app, call(app, 'x.ping'), true), 'allowed');
  assert.equal(can(t, app, call(app, '$.app.get')), 'denied');
  assert.equal(can(t, app, {type: 'event', node: app, event: 'x.ping'}), 'denied', 'calls only');
  assert.equal(can(t, app, call(other, 'x.ping')), 'denied');
  assert.equal(can(t, team, call(app, 'x.ping')), 'denied');
});

test('a lease reaches the methods of its lessor only by its own rules', () => {
  const t = newTree();
  const team = t.create('~', 'team', {name: 't', permissions: []}).id;
  const app = t.create(team, 'app', {name: 'a', permissions: []}).id;
  const lease = (permissions: unknown[] | null) => t.create(app, 'lease', {name: 'l', permissions}).id;
  const ping = (subject: string, method = 'x.ping') => can(t, subject, {type: 'call', node: app, method});
  assert.equal(ping(lease([])), 'denied');
  const narrow = lease([{node: '.', methods: 'x.*'}]);
  assert.equal(ping(narrow), 'allowed');
  assert.equal(ping(narrow, 'y.ping'), 'denied');
  assert.equal(ping(lease(null)), 'allowed');
  assert.equal(ping(lease(null), '$.app.get'), 'denied', 'system methods of the lessor need its own right');
});
