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
  // The root a key starts from, so that the panel can derive keys below it (spec 13.4).
  assert.equal(s.received.find(r => r.key === 'home')!.root, '/workspace/projects/ricardo');
  assert.equal(s.own.find(o => o.name === 'w1')!.root, '/workspace/projects/ricardo/secrets/w1');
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

test('rule_unreceived matches rule selectors instead of comparing them as text', () => {
  const {t, ricardo, bots} = world();
  const files = t.files(bots).files;
  t.setFiles(bots, {...files, open: [{origin: '..', key: 'home', action: 'open'}, {origin: '~/*', key: 'ro', action: 'open-r'}, {origin: '~', key: 'home', action: 'open'}]});
  const s = stateOf(t, bots);
  assert.deepEqual(s.warnings.filter(w => w.code === 'rule_unreceived').map(w => w.rule), [2]);
  void ricardo;
});

test('exclude_overridden is reported once and also for a received key opened inside the exclusion', () => {
  const t = newTree();
  const top = t.create('~', 'team', {name: 'TOP', files: {open: [], keys: {
    a: {origin: '..', key: 'workspace', path: '/a', access: 'RW', exclude: ['/secret']},
    b: {origin: '..', key: 'workspace', path: '/a/secret/inner', access: 'R'},
    c: {origin: '..', key: 'workspace', path: '/c', access: 'RW', exclude: ['/x']},
    d: {origin: '..', key: 'workspace', path: '/c/x', access: 'R'},
  }}}).id;
  const kid = t.create(top, 'team', {name: 'KID', files: {open: [{action: 'open'}]}}).id;
  const w = stateOf(t, kid).warnings.filter(x => x.code === 'exclude_overridden').map(x => [x.key, x.path]);
  assert.deepEqual(w.sort(), [['a', '/workspace/a/secret'], ['c', '/workspace/c/x']]);
});

test('a cycle of derived keys across nodes reports cycle', () => {
  const t = newTree();
  const g1 = t.create('~', 'team', {name: 'G1'}).id;
  const g2 = t.create('~', 'team', {name: 'G2'}).id;
  t.setPermissions(g1, null);
  t.setPermissions(g2, null);
  t.setMembers(g1, [g2]);
  t.setMembers(g2, [g1]);
  t.setFiles(g1, {open: [], keys: {x: {origin: g2, key: 'y', path: '', access: 'R'}}});
  t.setFiles(g2, {open: [], keys: {y: {origin: g1, key: 'x', path: '', access: 'R'}}});
  assert.equal(stateOf(t, g1).own.find(o => o.name === 'x')!.error, 'cycle');
  assert.equal(stateOf(t, g2).own.find(o => o.name === 'y')!.error, 'cycle');
});

test('absolute keys warn wider_than_source and show no mode without paths', () => {
  const {t, ricardo} = world();
  const kid = t.create(ricardo, 'team', {name: 'KID', files: {open: [{action: 'open'}], keys: {
    wide: {path: '/workspace/ro', access: 'RW'},
    nowhere: {path: '/workspace/elsewhere', access: 'RW'},
  }}}).id;
  const s = stateOf(t, kid);
  assert.equal(s.own.find(o => o.name === 'wide')!.error, 'wider_than_source');
  const nowhere = s.own.find(o => o.name === 'nowhere')!;
  assert.deepEqual([nowhere.mode, nowhere.paths, nowhere.error], [null, [], 'source_missing']);
});
