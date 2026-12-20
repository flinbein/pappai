import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/db.ts';
import { filesState } from '../src/files-state.ts';
import { computeKeys } from '../src/keys.ts';
import { Tree } from '../src/tree.ts';

const newTree = () => new Tree(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-fst-')), 'pappai.sqlite')));
const stateOf = (t: Tree, node: string) => { const snap = t.snapshot(); return filesState(snap, computeKeys(snap), node); };

function world() {
  const t = newTree();
  const ricardo = t.create('~', 'team', {name: 'RICARDO', files: {open: [], keys: {
    home: {origin: '..', key: 'workspace', path: '/projects/ricardo', access: 'RW'},
    ro: {origin: '..', key: 'workspace', path: '/ro', access: 'R'},
  }}}).id;
  const bots = t.create(ricardo, 'team', {name: 'BOTS', files: {open: [], keys: {
    home: {origin: '..', key: 'home', path: '', access: 'R', exclude: ['/secrets']},
    w1: {origin: '..', key: 'home', path: '/secrets/w1', access: 'RW'},
  }}}).id;
  return {t, ricardo, bots};
}

test('received keys, own keys and the access tree', () => {
  const {t, ricardo, bots} = world();
  const s = stateOf(t, bots);
  assert.deepEqual(s.received.map(r => [r.origin, r.key, r.mode, r.opened]).sort(), [[ricardo, 'home', 'RW', null], [ricardo, 'ro', 'R', null]]);
  const home = s.own.find(o => o.name === 'home')!;
  assert.deepEqual(home.paths, ['/workspace/projects/ricardo']);
  assert.equal(home.mode, 'R');
  const r = '/workspace/projects/ricardo';
  assert.deepEqual(s.tree.map(e => [e.path, e.mode]), [[r, 'R'], [r + '/secrets', 'none'], [r + '/secrets/w1', 'RW']]);
  assert.equal(s.tree[0].source?.key, 'home');
});

test('warnings', () => {
  const {t, ricardo, bots} = world();
  t.setFiles(bots, {open: [{origin: ricardo, key: 'home', action: 'open'}, {origin: 'GONE', key: 'x', action: 'open'}], keys: {
    home: {origin: '..', key: 'home', path: '', access: 'R', exclude: ['/secrets']},
    lost: {origin: '..', key: 'nothing', path: '', access: 'R'},
    wide: {origin: '..', key: 'ro', path: '', access: 'RW'},
  }});
  const codes = stateOf(t, bots).warnings.map(w => w.code).sort();
  assert.deepEqual(codes, ['exclude_overridden', 'rule_unreceived', 'source_missing', 'wider_than_source']);
  const s = stateOf(t, bots);
  assert.equal(s.own.find(o => o.name === 'lost')!.error, 'source_missing');
  assert.equal(s.own.find(o => o.name === 'wide')!.error, 'wider_than_source');
});
