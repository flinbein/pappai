import assert from 'node:assert/strict';
import test from 'node:test';
import { levelDecision, matchesName, validateRules, type Action } from '../src/rules.ts';
import type { Snapshot, TreeNode } from '../src/tree.ts';

function snap(spec: [string, string | null, string][]): Snapshot {
  const nodes = new Map<string, TreeNode>(), children = new Map<string, string[]>();
  for (const [id, parentId, type] of spec) { nodes.set(id, {id, parentId, type} as TreeNode); children.set(id, []); }
  for (const [id, p] of spec) if (p) children.get(p)!.push(id);
  return {nodes, children, members: new Map(), groupsOf: new Map()};
}
const s = snap([['~', null, 'workspace'], ['T', '~', 'team'], ['A', 'T', 'app'], ['X', '~', 'app']]);
const isReadOnly = (_n: string, m: string) => m.endsWith('.get');
const decide = (rules: unknown, action: Action, withoutData = false) => levelDecision(s, validateRules(rules), 'T', action, {isReadOnly, withoutData});
const call = (node: string, method: string, data?: unknown): Action => ({type: 'call', node, method, data});

test('name patterns', () => {
  assert.ok(matchesName('$.node.*', '$.node.get'));
  assert.ok(matchesName('a.**', 'a.b.c'));
  assert.ok(!matchesName('a.**', 'a'));
  assert.ok(matchesName(['!$.**', true], 'inbox.status'));
  assert.ok(!matchesName(['!$.**', true], '$.node.get'));
  assert.ok(matchesName({'x.*': true}, 'x.run'));
});

test('first matching rule decides', () => {
  assert.equal(decide([{node: './**', methods: true}], call('A', 'x.run')), 'allowed');
  assert.equal(decide([{node: './**', methods: true}], call('X', 'x.run')), 'denied');
  assert.equal(decide([{node: 'A', methods: 'x.run', deny: true}, {node: './**', methods: true}], call('A', 'x.run')), 'denied');
  assert.equal(decide([{node: './**', events: true}], call('A', 'x.run')), 'denied');
  assert.equal(decide(null, call('X', 'x.run')), 'allowed');
  assert.equal(decide([], call('A', 'x.run')), 'denied');
});

test('schemas on data', () => {
  const rules = [{node: 'A', methods: {'telegram.send': {type: 'object', properties: {chatId: {const: 42}}, required: ['chatId']}}}];
  assert.equal(decide(rules, call('A', 'telegram.send', {chatId: 42})), 'allowed');
  assert.equal(decide(rules, call('A', 'telegram.send', {chatId: 7})), 'denied');
  assert.equal(decide(rules, call('A', 'telegram.send'), true), 'dependsOnData');
  assert.equal(decide([{node: 'A', methods: 'telegram.send'}], call('A', 'telegram.send'), true), 'allowed');
});

test('readOnly narrows methods', () => {
  const rules = [{node: true, methods: true, readOnly: true}];
  assert.equal(decide(rules, call('A', '$.node.get')), 'allowed');
  assert.equal(decide(rules, call('A', '$.node.set')), 'denied');
});

test('capabilities without nodes and other actions', () => {
  assert.equal(decide([{network: true}], {type: 'network'}), 'allowed');
  assert.equal(decide([{node: 'A', discover: true}], {type: 'help', node: 'A'}), 'allowed');
  assert.equal(decide([{node: 'A', membership: true}], {type: 'membership', node: 'A'}), 'allowed');
  assert.equal(decide([{node: './**', lease: true}], {type: 'lease', node: 'A'}), 'allowed');
});

test('help follows any rule that lets one use the node, by its selector alone', () => {
  const help = (rules: unknown, node = 'A') => decide(rules, {type: 'help', node});
  assert.equal(help([{node: 'A', methods: 'x.run'}]), 'allowed');
  assert.equal(help([{node: 'A', methods: {'x.run': {properties: {n: {const: 1}}}}}]), 'allowed');
  assert.equal(help([{node: './**', events: 'x.done'}]), 'allowed');
  assert.equal(help([{node: 'A', methods: true}], 'X'), 'denied');
  assert.equal(decide([{node: 'A', methods: true}], {type: 'discover', node: 'A'}), 'denied', 'the tree stays hidden');
  // Such rules are often given for the whole workspace and say nothing about calls.
  assert.equal(help([{node: true, membership: true, checkPermissions: true, lease: true, network: true, http: true}]), 'denied');
  assert.equal(help([{node: 'A', methods: false, events: []}]), 'denied');
  // A narrow prohibition leaves the rest of the node usable; only one of discover hides its help.
  assert.equal(help([{node: 'A', methods: '$.**', deny: true}, {node: 'A', methods: true}]), 'allowed');
  assert.equal(help([{node: 'A', methods: true, deny: true}]), 'denied');
  assert.equal(help([{node: 'A', discover: true, deny: true}, {node: 'A', methods: true}]), 'denied');
});

test('invalid rules', () => {
  const path = (rules: unknown) => { try { validateRules(rules); } catch (e: any) { assert.equal(e.code, 'pappai.invalid_input'); return e.data?.path; } assert.fail('accepted'); };
  assert.equal(path([{extra: 1}]), '/0/extra');
  assert.equal(path([{node: '!x', methods: true}]), '/0/node');
  assert.equal(path([{methods: 'a.**.b'}]), '/0/methods');
  assert.equal(path([{deny: 'yes'}]), '/0/deny');
  assert.equal(path('x'), '');
  assert.equal(path([{methods: {'x.*': {type: 'nonsense'}}}]), '/0/methods');
});

test('schemas of different rules do not share identifiers', () => {
  assert.throws(() => validateRules([{methods: {'a.b': {$id: 'x', type: 'object'}}}]), (e: any) => e.code === 'pappai.invalid_input');
  validateRules([{methods: {'a.b': {type: 'object'}}}]);
  validateRules([{methods: {'a.b': {type: 'object'}}}]);
  assert.throws(() => validateRules([{methods: {'a.b': {$ref: 'x'}}}]), (e: any) => e.code === 'pappai.invalid_input');
  assert.throws(() => validateRules([{methods: {'a.b': {properties: {q: {$ref: '#/definitions/z'}}}}}]), (e: any) => e.code === 'pappai.invalid_input');
});

test('a backtracking pattern does not hang the controller', () => {
  const rules = validateRules([{node: true, methods: {'x.run': {properties: {s: {type: 'string', pattern: '^(a+)+$'}}}}}]);
  const start = Date.now();
  levelDecision(s, rules, 'T', {type: 'call', node: 'A', method: 'x.run', data: {s: 'a'.repeat(40) + '!'}}, {isReadOnly});
  assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`);
});
