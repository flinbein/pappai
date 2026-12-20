import assert from 'node:assert/strict';
import test from 'node:test';
import { cap, intersect, modeAt, normalizeGrants, shift, type Grant } from '../src/grants.ts';

const g = (path: string, mode: 'R' | 'RW', exclude: string[] = []): Grant => ({path, mode, exclude});

test('mode at a path honours each grant\'s own exclusions', () => {
  const grants = [g('/w/p', 'RW', ['/w/p/secrets'])];
  assert.equal(modeAt(grants, '/w/p/x').mode, 'RW');
  assert.equal(modeAt(grants, '/w/p/secrets/a').mode, 'none');
  assert.equal(modeAt(grants, '/w/p/secrets').mode, 'none');
  assert.equal(modeAt(grants, '/w/other').mode, 'none');
  const more = [...grants, g('/w/p/secrets/w1', 'RW')];
  assert.deepEqual(modeAt(more, '/w/p/secrets/w1/x'), {mode: 'RW', grants: [1]});
  assert.equal(modeAt([g('/', 'R')], '/anything').mode, 'R');
});

test('absolute key', () => {
  const m = [g('/w', 'RW', ['/w/s']), g('/w/s/a', 'R')];
  const key = intersect('/w', 'RW', [], m);
  assert.equal(modeAt(key, '/w/x').mode, 'RW');
  assert.equal(modeAt(key, '/w/s/z').mode, 'none');
  assert.equal(modeAt(key, '/w/s/a/q').mode, 'R');
  assert.equal(modeAt(intersect('/w/s/a', 'RW', [], m), '/w/s/a/q').mode, 'R');
  assert.equal(modeAt(intersect('/w/x', 'R', ['/hide'], m), '/w/x/hide/1').mode, 'none');
  assert.deepEqual(intersect('/other', 'RW', [], m), []);
});

test('shift a source key into a sub-directory', () => {
  const src = [g('/w/p', 'RW', ['/w/p/secrets'])];
  assert.deepEqual(normalizeGrants(shift('/w/p', src, '/bots', 'RW', [])), [g('/w/p/bots', 'RW')]);
  assert.deepEqual(normalizeGrants(shift('/w/p', src, '', 'R', ['/tmp'])), [g('/w/p', 'R', ['/w/p/secrets', '/w/p/tmp'])]);
  assert.deepEqual(normalizeGrants(shift('/w/p', src, '/secrets', 'RW', [])), []);
  const nested = [g('/w', 'R'), g('/w/p/deep', 'RW')];
  assert.deepEqual(normalizeGrants(shift('/w', nested, '/p', 'RW', [])), [g('/w/p', 'R'), g('/w/p/deep', 'RW')]);
});

test('cap and normalize', () => {
  assert.deepEqual(cap([g('/a', 'RW')], 'R'), [g('/a', 'R')]);
  assert.deepEqual(normalizeGrants([g('/b', 'R'), g('/a', 'RW', ['/a/z', '/a/y']), g('/b', 'R'), g('/c', 'R', ['/elsewhere'])]),
    [g('/a', 'RW', ['/a/y', '/a/z']), g('/b', 'R'), g('/c', 'R')]);
});

test('narrowing a key into an excluded path grants nothing', () => {
  const src = [g('/w/h', 'RW', ['/w/h/secret'])];
  assert.deepEqual(normalizeGrants(shift('/w/h', src, '/secret/sub', 'RW', [])), []);
  assert.deepEqual(normalizeGrants(shift('/w/h', src, '/secret', 'RW', [])), []);
  assert.deepEqual(intersect('/w/h/secret/sub', 'RW', [], src), []);
});
