import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

// A literal NUL byte makes git treat a source file as binary (diffs and reviews go blind); write '\0' instead.
test('source, test and documentation files contain no NUL bytes', () => {
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (readFileSync(p).includes(0)) offenders.push(p);
    }
  };
  for (const dir of ['src', 'tests', 'docs']) walk(join(root, dir));
  assert.deepEqual(offenders, []);
});
