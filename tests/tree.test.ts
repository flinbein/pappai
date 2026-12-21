import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDatabase } from '../src/db.ts';
import { Tree } from '../src/tree.ts';
import { listSecrets, setSecret } from '../src/secrets.ts';

const newTree = () => new Tree(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-tree-')), 'pappai.sqlite')));
const code = (c: string) => (e: any) => e.code === c;

test('create teams, apps and users with defaults', () => {
  const t = newTree();
  const team = t.create('~', 'team', {name: 'Sales'});
  const app = t.create(team.id, 'app', {name: 'bot', icon: '🤖'});
  const user = t.create(team.id, 'user', {name: 'Ana', account: 'acc-1'});
  assert.equal(t.get(app.id)?.parentId, team.id);
  assert.equal(app.icon, '🤖');
  assert.deepEqual(t.permissions(app.id), {permissions: [], version: 1});
  assert.deepEqual(t.permissions('~'), {permissions: null, version: 1});
  assert.equal(t.snapshot().nodes.get(user.id)?.account, 'acc-1');
  assert.throws(() => t.create(app.id, 'app', {name: 'x'}), code('pappai.invalid_input'));
  assert.throws(() => t.create('~', 'team', {name: ''}), code('pappai.invalid_input'));
  assert.throws(() => t.create('~', 'team', {name: 'x', icon: 'not emoji'}), code('pappai.invalid_input'));
});

test('update checks the base version', () => {
  const t = newTree();
  const team = t.create('~', 'team', {name: 'A'});
  const v = t.update(team.id, {name: 'B'}, 1).version;
  assert.equal(v, 2);
  assert.throws(() => t.update(team.id, {name: 'C'}, 1), code('pappai.conflict'));
  assert.equal(t.get(team.id)?.name, 'B');
  assert.throws(() => t.update(team.id, {description: 'x'.repeat(2001)}), code('pappai.invalid_input'));
});

test('remove deletes the subtree and member links', () => {
  const t = newTree();
  const a = t.create('~', 'team', {name: 'A'});
  const a1 = t.create(a.id, 'app', {name: 'a1'});
  const g = t.create('~', 'team', {name: 'G'});
  t.setMembers(g.id, [a1.id]);
  assert.deepEqual(t.remove(a.id), [a.id, a1.id]);
  assert.equal(t.get(a1.id), undefined);
  assert.deepEqual(t.members(g.id).members, []);
  assert.throws(() => t.remove('~'), code('pappai.invalid_input'));
});

test('move and member rules', () => {
  const t = newTree();
  const r = t.create('~', 'team', {name: 'R'});
  const b = t.create(r.id, 'team', {name: 'B'});
  const l = t.create(r.id, 'team', {name: 'L'});
  assert.throws(() => t.move(r.id, b.id), code('pappai.invalid_input'));
  assert.throws(() => t.setMembers(b.id, [b.id]), code('pappai.invalid_input'));
  assert.throws(() => t.setMembers(b.id, [r.id]), code('pappai.invalid_input'));
  assert.throws(() => t.setMembers('~', [b.id]), code('pappai.invalid_input'));
  t.setMembers(b.id, [l.id]);
  assert.throws(() => t.move(b.id, l.id), code('pappai.invalid_input'));
  assert.equal(t.get(b.id)?.parentId, r.id);
  t.move(l.id, '~');
  assert.equal(t.get(l.id)?.parentId, '~');
  assert.throws(() => t.setMembers(b.id, [l.id], 1), code('pappai.conflict'));
});

test('clone copies the subtree with new ids', () => {
  const t = newTree();
  const a = t.create('~', 'team', {name: 'A', permissions: [{node: './**', methods: true}]});
  t.create(a.id, 'app', {name: 'a1'});
  const copy = t.clone(a.id, '~', 'A2');
  assert.notEqual(copy.id, a.id);
  assert.equal(copy.name, 'A2');
  assert.deepEqual(t.permissions(copy.id).permissions, [{node: './**', methods: true}]);
  assert.equal(t.snapshot().children.get(copy.id)?.length, 1);
});

test('clone copies limits and the APP manifest, not secrets; a cloned APP is stopped', () => {
  const t = newTree();
  const a = t.create('~', 'team', {name: 'A'});
  t.setLimits(a.id, {memory: 512 * 1024 * 1024});
  const app = t.create(a.id, 'app', {name: 'bot'});
  const manifest = {handlers: {main: {run: {command: '/bin/true'}}}, features: {}};
  t.setManifest(app.id, manifest, {ping: {type: 'method'}});
  t.setLimits(app.id, {processes: 8});
  setSecret((t as any).db, app.id, 'token', 's3cret');
  const copy = t.clone(a.id, '~', 'A2');
  assert.deepEqual(t.limits(copy.id).limits, {memory: 512 * 1024 * 1024});
  const appCopy = t.snapshot().children.get(copy.id)![0];
  assert.deepEqual(t.limits(appCopy).limits, {processes: 8});
  const info = t.app(appCopy);
  assert.deepEqual(info.manifest, manifest);
  assert.deepEqual(info.contract, {ping: {type: 'method'}});
  assert.equal(info.status, 'stopped');
  assert.deepEqual(listSecrets((t as any).db, appCopy), []);
});

test('migration from the stage 0 schema', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'pappai-mig-')), 'pappai.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES nodes(id), type TEXT NOT NULL, name TEXT NOT NULL, icon TEXT, description TEXT, version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL); INSERT INTO nodes VALUES ('~', NULL, 'workspace', 'Workspace', NULL, NULL, 1, 0); PRAGMA user_version = 1;`);
  db.close();
  const t = new Tree(openDatabase(file));
  assert.deepEqual(t.permissions('~'), {permissions: null, version: 1});
});
