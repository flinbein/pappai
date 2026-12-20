import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate, selects, validateSelector } from '../src/selectors.ts';
import type { Snapshot, TreeNode } from '../src/tree.ts';

function snap(spec: [id: string, parent: string | null, type: string][], members: Record<string, string[]> = {}): Snapshot {
  const nodes = new Map<string, TreeNode>(), children = new Map<string, string[]>();
  for (const [id, parentId, type] of spec) {
    nodes.set(id, {id, parentId, type, name: id, icon: null, description: null, version: 1, permissions: [], account: null, files: {open: []}, env: {vars: {}}, contract: {}} as TreeNode);
    children.set(id, []);
  }
  for (const [id, parent] of spec) if (parent) children.get(parent)!.push(id);
  const m = new Map(Object.entries(members)), groupsOf = new Map<string, string[]>();
  for (const [g, list] of m) for (const x of list) (groupsOf.get(x) ?? groupsOf.set(x, []).get(x)!).push(g);
  return {nodes, children, members: m, groupsOf};
}

const s = snap([['~', null, 'workspace'], ['R', '~', 'team'], ['B', 'R', 'team'], ['BOT', 'B', 'app'], ['L', 'R', 'team']], {B: ['L']});
const set = (path: string, owner: string, initiator?: string) => [...evaluate(s, path, owner, initiator)].sort();

test('descendants include virtual children but not the node itself', () => {
  assert.deepEqual(set('./**', 'R'), ['B', 'B/+', 'BOT', 'BOT/+', 'L', 'L/+', 'R/+'].sort());
});

test('ancestors, groups and members', () => {
  assert.deepEqual(set('./...', 'BOT'), ['B', 'R', '~'].sort());
  assert.deepEqual(set('./^', 'L'), ['B']);
  assert.deepEqual(set('./&', 'B'), ['L']);
  assert.deepEqual(set('L/^/..', 'BOT'), ['R']);
  assert.deepEqual(set('@/..', 'R', 'BOT'), ['B']);
  assert.deepEqual(set('~', 'BOT'), ['~']);
  assert.deepEqual(set('B/+', 'R'), ['B/+']);
});

test('arrays decide by the first match', () => {
  assert.equal(selects(s, ['!L', './*'], 'R', 'B'), true);
  assert.equal(selects(s, ['!L', './*'], 'R', 'R/+'), true);
  assert.equal(selects(s, ['!L', './*'], 'R', 'L'), false);
  assert.equal(selects(s, ['!L', true], 'R', 'BOT'), true);
  assert.equal(selects(s, true, 'R', 'anything'), true);
  assert.equal(selects(s, './*', 'B', 'B/+'), true);
});

test('validation', () => {
  assert.equal(validateSelector(true), null);
  assert.equal(validateSelector(['!L', true]), null);
  assert.equal(validateSelector('./**/+'), null);
  assert.notEqual(validateSelector('!x'), null);
  assert.notEqual(validateSelector('./x'), null);
  assert.notEqual(validateSelector(false), null);
  assert.notEqual(validateSelector(['./*', 5]), null);
  assert.notEqual(validateSelector(''), null);
});
