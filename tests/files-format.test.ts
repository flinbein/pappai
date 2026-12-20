import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/db.ts';
import { validateFiles } from '../src/files-format.ts';
import { Tree } from '../src/tree.ts';

const pathOf = (value: unknown) => { try { validateFiles(value); } catch (e: any) { assert.equal(e.code, 'pappai.invalid_input'); return e.data?.path; } assert.fail('accepted'); };

test('a valid settings object', () => {
  const files = {
    open: [{via: '..', action: 'open'}, {origin: '..', key: 'home', action: 'ignore'}, {action: 'open-r'}],
    keys: {
      out: {origin: '..', key: 'home', path: '/reports/out', access: 'RW', exclude: ['/private']},
      logs: {path: '/workspace/logs/ricardo', access: 'R'},
      same: {origin: '.', key: 'out', path: '', access: 'R'},
    },
  };
  assert.deepEqual(validateFiles(files), files);
  assert.deepEqual(validateFiles({open: []}), {open: []});
});

test('invalid settings name the field', () => {
  assert.equal(pathOf({open: [], keys: {out: {origin: '..', path: '', access: 'R'}}}), '/keys/out/key');
  assert.equal(pathOf({open: [{key: 'home', action: 'open'}]}), '/open/0/key');
  assert.equal(pathOf({open: [], keys: {a: {path: '/a/../b', access: 'R'}}}), '/keys/a/path');
  assert.equal(pathOf({open: [], keys: {a: {path: '//a', access: 'R'}}}), '/keys/a/path');
  assert.equal(pathOf({open: [], keys: {a: {path: '/a/', access: 'R'}}}), '/keys/a/path');
  assert.equal(pathOf({open: [], keys: {a: {origin: '..', key: 'k', path: 'a', access: 'R'}}}), '/keys/a/path');
  assert.equal(pathOf({open: [], keys: {a: {path: '/a', access: 'W'}}}), '/keys/a/access');
  assert.equal(pathOf({open: [{via: '@', action: 'open'}]}), '/open/0/via');
  assert.equal(pathOf({open: [], keys: {'bad name': {path: '/a', access: 'R'}}}), '/keys/bad name');
  assert.equal(pathOf({open: [], keys: {a: {path: '/a', access: 'R', exclude: ['x']}}}), '/keys/a/exclude/0');
  assert.equal(pathOf({open: [], keys: {a: {origin: '../..', key: 'k', path: '', access: 'R'}}}), '/keys/a/origin');
  assert.equal(pathOf({keys: {}}), '/open');
  assert.equal(pathOf({open: [{action: 'drop'}]}), '/open/0/action');
});

test('storage, versions and defaults', () => {
  const t = new Tree(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-ff-')), 'pappai.sqlite')));
  assert.deepEqual(t.files('~'), {files: {open: [], keys: {workspace: {path: '/workspace', access: 'RW'}}}, version: 1});
  const team = t.create('~', 'team', {name: 'T', files: {open: [{action: 'open'}]}});
  assert.deepEqual(t.files(team.id).files, {open: [{action: 'open'}]});
  const app = t.create(team.id, 'app', {name: 'a'});
  assert.deepEqual(t.files(app.id), {files: {open: []}, version: 1});
  assert.equal(t.setFiles(app.id, {open: [{action: 'open-r'}]}, 1), 2);
  assert.throws(() => t.setFiles(app.id, {open: []}, 1), (e: any) => e.code === 'pappai.conflict');
  assert.deepEqual(t.snapshot().nodes.get(app.id)?.files, {open: [{action: 'open-r'}]});
  const copy = t.clone(team.id, '~', 'T2');
  assert.deepEqual(t.files(copy.id).files, {open: [{action: 'open'}]});
});

test('absolute keys cannot cover the root or system paths', () => {
  for (const path of ['/', '/etc', '/usr/lib', '/proc', '/run/pappai', '/tmp', '/sys', '/dev', '/bin', '/sbin', '/lib'])
    assert.equal(pathOf({open: [], keys: {a: {path, access: 'R'}}}), '/keys/a/path', path);
  validateFiles({open: [], keys: {a: {path: '/workspace', access: 'RW'}, b: {path: '/srv/data', access: 'R'}, c: {path: '/etcetera', access: 'R'}}});
});

test('a string selector "!@x" is refused', () => {
  for (const origin of ['!@x', '!@', ['!@x', true]]) {
    assert.throws(() => validateFiles({open: [{origin, action: 'open'}]}), (e: any) => e.code === 'pappai.invalid_input' && e.data.path === '/open/0/origin');
  }
});
