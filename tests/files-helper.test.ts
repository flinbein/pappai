// The file helper on its own: python3 runs src/files-helper.py with one request, optionally after a prelude that
// replaces an os function to reproduce a race deterministically.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const HELPER = fileURLToPath(new URL('../src/files-helper.py', import.meta.url));

function helper(req: object, prelude = ''): any {
  const code = `${prelude}\nexec(compile(open(${JSON.stringify(HELPER)}).read(), ${JSON.stringify(HELPER)}, 'exec'))`;
  const r = spawnSync('python3', ['-I', '-c', code], {input: JSON.stringify(req) + '\n', encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim());
}

test('a move without overwrite never replaces a target that appears when link fails (EXDEV)', {skip: !linux}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-helper-'));
  writeFileSync(join(dir, 'src'), 'mine');
  // os.link: the target appears meanwhile, then the link fails as across mounts.
  const prelude = `import os, errno
def _link(src, dst, **kw):
    with open(dst, 'w') as f:
        f.write('theirs')
    raise OSError(errno.EXDEV, 'Invalid cross-device link')
os.link = _link`;
  const r = helper({op: 'move', from: join(dir, 'src'), to: join(dir, 'dst'), overwrite: false}, prelude);
  assert.equal(r.error?.code, 'pappai.file_exists');
  assert.equal(readFileSync(join(dir, 'dst'), 'utf8'), 'theirs');
  assert.equal(readFileSync(join(dir, 'src'), 'utf8'), 'mine');
});

test('remove refuses a path that contains the entry it must keep', {skip: !linux}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-helper-'));
  mkdirSync(join(dir, 'x', 'x'), {recursive: true});
  writeFileSync(join(dir, 'x', 'x', 'f'), 'F');
  const r = helper({op: 'remove', path: join(dir, 'x'), recursive: true, keep: join(dir, 'x', 'x')});
  assert.equal(r.error?.code, 'pappai.invalid_input');
  assert.equal(readFileSync(join(dir, 'x', 'x', 'f'), 'utf8'), 'F');
  // the entry itself, also through a link to its folder
  assert.equal(helper({op: 'remove', path: join(dir, 'x'), recursive: true, keep: join(dir, 'x')}).error?.code, 'pappai.invalid_input');
  const link = join(dir, 'l');
  spawnSync('ln', ['-s', join(dir, 'x'), link]);
  assert.equal(helper({op: 'remove', path: join(dir, 'x'), recursive: true, keep: join(link, 'x')}).error?.code, 'pappai.invalid_input');
  assert.ok(existsSync(join(dir, 'x', 'x', 'f')));
  // an unrelated entry to keep does not stop the removal
  mkdirSync(join(dir, 'y'));
  assert.deepEqual(helper({op: 'remove', path: join(dir, 'y'), recursive: true, keep: join(dir, 'x', 'x')}), {result: {}});
  assert.equal(existsSync(join(dir, 'y')), false);
});
