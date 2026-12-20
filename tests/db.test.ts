import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getNode, listNodes, openDatabase } from '../src/db.ts';

const file = () => join(mkdtempSync(join(tmpdir(), 'pappai-db-')), 'pappai.sqlite');

test('a new database has the workspace node', () => {
  const db = openDatabase(file());
  assert.deepEqual(getNode(db, '~'), {id: '~', parentId: null, type: 'workspace', name: 'Workspace', icon: null, description: null, version: 1});
  assert.equal((db.prepare('PRAGMA user_version').get() as any).user_version, 13);
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as any).foreign_keys, 1);
  db.close();
});

test('reopening does not duplicate the workspace', () => {
  const f = file();
  openDatabase(f).close();
  const db = openDatabase(f);
  assert.equal(listNodes(db).length, 1);
  db.close();
});

test('node types are checked', () => {
  const db = openDatabase(file());
  assert.throws(() => db.prepare("INSERT INTO nodes(id, parent_id, type, name, created_at) VALUES ('p', '~', 'profile', 'P', 0)").run(), /CHECK/);
  assert.equal(getNode(db, 'missing'), undefined);
  db.close();
});
