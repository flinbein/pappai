import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';

const skip = process.platform === 'win32';

async function withSocket(fn: (path: string, dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-cli-'));
  const path = join(dir, 'admin', 'rpc.sock');
  const server = await listenAdminSocket(path, createContext(openDatabase(join(dir, 'pappai.sqlite'))));
  try { await fn(path, dir); } finally { server.close(); }
}

const cli = (args: string[]) => new Promise<{status: number | null; stdout: string; stderr: string}>(resolve => {
  // spawnSync would block the event loop that serves the socket, so run it asynchronously.
  import('node:child_process').then(({execFile}) => execFile('python3', ['src/pappai', ...args], (err, stdout, stderr) =>
    resolve({status: err ? (err as any).code : 0, stdout, stderr})));
});

test('me prints the identity', {skip}, () => withSocket(async path => {
  const r = await cli(['--socket', path, 'me']);
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), {id: '~', type: 'workspace', name: 'Workspace'});
  assert.equal(r.stdout.trim().split('\n').length, 1);
}));

test('call with input from a file', {skip}, () => withSocket(async (path, dir) => {
  const file = join(dir, 'in.json');
  writeFileSync(file, '{}');
  const r = await cli(['--socket', path, 'call', '~', '$.node.get', '@' + file]);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).parentId, null);
}));

test('an error reply exits 1 with the error object on stderr', {skip}, () => withSocket(async path => {
  const r = await cli(['--socket', path, 'call', 'nope', '$.node.get']);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stderr).code, 'pappai.not_found');
}));

test('bad arguments exit 2', {skip}, () => withSocket(async path => {
  assert.equal((await cli(['--socket', path, 'call', '~'])).status, 2);
  assert.equal((await cli(['--socket', path, 'call', '~', '$.node.get', '{bad'])).status, 2);
}));

test('no connection exits 1', {skip}, async () => {
  const r = spawnSync('python3', ['src/pappai', '--socket', '/nonexistent/rpc.sock', 'me'], {encoding: 'utf8'});
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no connection to pappai/);
});

test('--as, help and checkPermissions', {skip}, () => withSocket(async path => {
  const r = await cli(['--socket', path, 'call', '~/+', '$.new.team', '{"name":"T"}']);
  const team = JSON.parse(r.stdout).id;
  assert.equal(JSON.parse((await cli(['--socket', path, '--as', team, 'me'])).stdout).id, team);
  assert.ok('$.members.add' in JSON.parse((await cli(['--socket', path, 'help', team, '$.members.*', '--schema'])).stdout));
  const check = await cli(['--socket', path, '--as', team, 'checkPermissions', '{"action":{"type":"network"}}']);
  assert.deepEqual(JSON.parse(check.stdout), {allowed: false});
}));

test('a failed --as does not run the command as owner', {skip}, () => withSocket(async path => {
  const r = await cli(['--socket', path, '--as', 'typo', 'call', '~/+', '$.new.team', '{"name":"Ghost"}']);
  assert.equal(r.status, 1);
  const nodes = JSON.parse((await cli(['--socket', path, 'discover'])).stdout).nodes;
  assert.ok(!nodes.some((n: any) => n.name === 'Ghost'));
}));

test('files commands on the administrator socket', {skip}, () => withSocket(async (path, dir) => {
  const file = join(dir, 'note.txt');
  const w = await new Promise<number>(resolve => {
    import('node:child_process').then(({execFile}) => {
      const c = execFile('python3', ['src/pappai', '--socket', path, 'files', 'write', file], err => resolve(err ? 1 : 0));
      c.stdin!.end('hello');
    });
  });
  assert.equal(w, 0);
  assert.equal((await cli(['--socket', path, 'files', 'read', file])).stdout, 'hello');
  assert.equal(JSON.parse((await cli(['--socket', path, 'files', 'stat', file])).stdout).size, 5);
  assert.ok(JSON.parse((await cli(['--socket', path, 'files', 'ls', dir])).stdout).entries.some((e: any) => e.name === 'note.txt'));
}));

test('a global option without a value says so', {skip}, async () => {
  for (const opt of ['--socket', '--as']) {
    const r = spawnSync('python3', ['src/pappai', opt], {encoding: 'utf8'});
    assert.equal(r.status, 2);
    assert.match(r.stderr, new RegExp(`option ${opt} requires a value`));
  }
});

test('an input over the line limit shows the controller error', {skip}, () => withSocket(async (path, dir) => {
  const file = join(dir, 'big.json');
  writeFileSync(file, JSON.stringify({x: 'a'.repeat(17 * 1024 * 1024)}));
  const r = await cli(['--socket', path, 'call', '~', '$.node.get', '@' + file]);
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(r.stderr), {code: 'pappai.invalid_request', message: 'Line too long'});
}));

test('files commands take paths starting with - after --', {skip}, () => withSocket(async (path, dir) => {
  const r = await new Promise<{status: number | null; stderr: string}>(resolve => {
    import('node:child_process').then(({execFile}) => execFile('python3', [join(process.cwd(), 'src/pappai'), '--socket', path, 'files', 'mkdir', '-p', '--', '-odd/x'], {cwd: dir},
      (err, _out, stderr) => resolve({status: err ? (err as any).code : 0, stderr})));
  });
  assert.equal(r.status, 0, r.stderr);
  const st = await cli(['--socket', path, 'files', 'stat', '--', join(dir, '-odd', 'x')]);
  assert.equal(JSON.parse(st.stdout).type, 'directory');
}));
