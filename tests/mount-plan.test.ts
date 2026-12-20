import assert from 'node:assert/strict';
import test from 'node:test';
import type { Opened } from '../src/keys.ts';
import { mountPlan } from '../src/mount-plan.ts';

const key = (k: string, grants: [string, 'R' | 'RW', string[]?][]): Opened =>
  ({origin: 'X', key: k, mode: 'RW', root: grants[0][0], own: true, grants: grants.map(([path, mode, exclude = []]) => ({path, mode, exclude}))});

const r = '/workspace/projects/ricardo';

test('the RICARDO / BOTS example', () => {
  const plan = mountPlan([
    key('home', [[r, 'R', [r + '/secrets']]]),
    key('w1', [[r + '/secrets/w1', 'RW']]),
    key('w2', [[r + '/secrets/w2', 'R']]),
    key('bots', [[r + '/bots', 'RW']]),
    key('docs', [['/workspace/docs', 'R']]),
  ]);
  assert.deepEqual(plan, [
    {type: 'bind', path: '/workspace/docs', mode: 'R'},
    {type: 'bind', path: r, mode: 'R'},
    {type: 'bind', path: r + '/bots', mode: 'RW'},
    {type: 'tmpfs', path: r + '/secrets'},
    {type: 'bind', path: r + '/secrets/w1', mode: 'RW'},
    {type: 'bind', path: r + '/secrets/w2', mode: 'R'},
  ]);
});

test('redundant points and covered exclusions', () => {
  assert.deepEqual(mountPlan([key('a', [['/w', 'RW']]), key('b', [['/w/sub', 'RW']])]), [{type: 'bind', path: '/w', mode: 'RW'}]);
  assert.deepEqual(mountPlan([key('a', [['/w', 'R', ['/w/s']]]), key('b', [['/w', 'R']])]), [{type: 'bind', path: '/w', mode: 'R'}]);
  assert.deepEqual(mountPlan([key('a', [['/w', 'R', ['/w/s']]]), key('b', [['/w/s', 'RW']])]),
    [{type: 'bind', path: '/w', mode: 'R'}, {type: 'bind', path: '/w/s', mode: 'RW'}]);
  assert.deepEqual(mountPlan([]), []);
});
