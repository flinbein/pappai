import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/db.ts';
import type { FilesSettings } from '../src/files-format.ts';
import { accessOf, computeKeys } from '../src/keys.ts';
import { Tree } from '../src/tree.ts';

const newTree = () => new Tree(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-keys-')), 'pappai.sqlite')));
const ACCEPT = [{membership: true, node: true}];
function modeOf(t: Tree, node: string, path: string) {
  return accessOf(computeKeys(t.snapshot()).get(node)!, path).mode;
}

test('the RICARDO / BOTS example', () => {
  const t = newTree();
  const ricardo = t.create('~', 'team', {name: 'RICARDO', files: {open: [], keys: {
    home: {origin: '..', key: 'workspace', path: '/projects/ricardo', access: 'RW'},
    docs: {origin: '..', key: 'workspace', path: '/docs', access: 'R'},
  }}}).id;
  const bots = t.create(ricardo, 'team', {name: 'BOTS', files: {open: [], keys: {
    home: {origin: '..', key: 'home', path: '', access: 'R', exclude: ['/secrets']},
    bots: {origin: '..', key: 'home', path: '/bots', access: 'RW'},
    w1: {origin: '..', key: 'home', path: '/secrets/w1', access: 'RW'},
    w2: {origin: '..', key: 'home', path: '/secrets/w2', access: 'R'},
    docs: {origin: '..', key: 'docs', path: '', access: 'R'},
  }}}).id;
  const bot = t.create(bots, 'app', {name: 'BOT_APP', files: {open: [{action: 'open'}]}}).id;
  const r = '/workspace/projects/ricardo';
  assert.equal(modeOf(t, bot, r), 'R');
  assert.equal(modeOf(t, bot, r + '/secrets/x'), 'none');
  assert.equal(modeOf(t, bot, r + '/secrets/w1/x'), 'RW');
  assert.equal(modeOf(t, bot, r + '/secrets/w2'), 'R');
  assert.equal(modeOf(t, bot, r + '/bots/a'), 'RW');
  assert.equal(modeOf(t, bot, '/workspace/docs/a'), 'R');
  assert.equal(modeOf(t, bot, '/workspace/other'), 'none');
  assert.equal(modeOf(t, ricardo, r + '/secrets/x'), 'RW');
  assert.equal(modeOf(t, ricardo, '/workspace/other'), 'none');
  assert.equal(modeOf(t, '~', '/workspace/other'), 'RW');
  assert.ok(accessOf(computeKeys(t.snapshot()).get(bot)!, r + '/secrets/x').masked);
});

// G (under ~) creates key gk on /workspace/shared and lends it to its members. M is an app inside team T, which opens nothing by default.
function groupWorld(memberFiles: FilesSettings, teamFiles: FilesSettings = {open: []}) {
  const t = newTree();
  const g = t.create('~', 'team', {name: 'G', files: {open: [], keys: {gk: {origin: '..', key: 'workspace', path: '/shared', access: 'RW'}}}}).id;
  const team = t.create('~', 'team', {name: 'T', permissions: ACCEPT, files: teamFiles}).id;
  const m = t.create(team, 'app', {name: 'M', permissions: ACCEPT, files: memberFiles}).id;
  return {t, g, team, m};
}
const SHARED = '/workspace/shared/x';

test('a member opens the group key according to its rules', () => {
  for (const [files, expected] of [
    [{open: [{action: 'open'}]}, 'RW'],
    [{open: [{via: '..', action: 'open'}]}, 'none'],
    [{open: [{via: './^', action: 'open-r'}]}, 'R'],
    [{open: [{origin: 'GROUP', key: 'gk', action: 'ignore'}, {action: 'open'}]}, 'none'],
  ] as [FilesSettings, string][]) {
    const {t, g, m} = groupWorld(files);
    const rules = JSON.parse(JSON.stringify(files.open).replaceAll('GROUP', g));
    t.setFiles(m, {open: rules});
    t.setMembers(g, [m]);
    assert.equal(modeOf(t, m, SHARED), expected, JSON.stringify(files));
  }
});

test('the mode is the maximum over receipts, and revoking at the source removes access', () => {
  const {t, g, team, m} = groupWorld({open: [{action: 'open'}]}, {open: [{via: './^', action: 'open-r'}]});
  t.setMembers(g, [team]);
  assert.equal(modeOf(t, m, SHARED), 'R');          // through the parent, read-only
  t.setMembers(g, [team, m]);
  assert.equal(modeOf(t, m, SHARED), 'RW');         // directly from the group
  t.setMembers(g, [team]);
  assert.equal(modeOf(t, m, SHARED), 'R');
  t.setFiles(g, {open: []});
  assert.equal(modeOf(t, m, SHARED), 'none');
});

test('mutual and length-four membership cycles terminate without phantom keys', () => {
  const t = newTree();
  const key = (p: string): FilesSettings => ({open: [{via: './^', action: 'open'}], keys: {k: {origin: '~', key: 'workspace', path: p, access: 'RW'}}});
  const a = t.create('~', 'team', {name: 'A', permissions: ACCEPT, files: key('/a')}).id;
  const b = t.create('~', 'team', {name: 'B', permissions: ACCEPT, files: key('/b')}).id;
  t.setMembers(a, [b]);
  t.setMembers(b, [a]);
  assert.equal(modeOf(t, a, '/workspace/b/1'), 'RW');
  assert.equal(modeOf(t, b, '/workspace/a/1'), 'RW');
  t.setMembers(b, []);
  assert.equal(modeOf(t, a, '/workspace/b/1'), 'none');
  assert.equal(modeOf(t, b, '/workspace/a/1'), 'RW');
  const am = t.create(a, 'team', {name: 'A_MEMBERS', permissions: ACCEPT, files: {open: [{via: '..', action: 'open'}]}}).id;
  const bm = t.create(b, 'team', {name: 'B_MEMBERS', permissions: ACCEPT, files: {open: [{via: '..', action: 'open'}]}}).id;
  t.setMembers(a, []);
  t.setMembers(am, [b]);
  t.setMembers(bm, [a]);
  assert.equal(modeOf(t, b, '/workspace/a/1'), 'RW');
  assert.equal(modeOf(t, a, '/workspace/b/1'), 'RW');
  t.setMembers(am, []);
  assert.equal(modeOf(t, b, '/workspace/a/1'), 'none');
});

test('own key errors', () => {
  const t = newTree();
  const team = t.create('~', 'team', {name: 'T', files: {open: [], keys: {
    lost: {origin: '..', key: 'nothing', path: '', access: 'R'},
    a: {origin: '.', key: 'b', path: '', access: 'R'},
    b: {origin: '.', key: 'a', path: '', access: 'R'},
    abs: {path: '/workspace/abs', access: 'RW'},
  }}}).id;
  const own = computeKeys(t.snapshot()).get(team)!.own;
  assert.equal(own.lost.error, 'source_missing');
  assert.equal(own.a.error, 'cycle');
  assert.equal(modeOf(t, team, '/workspace/abs/x'), 'RW');
});
