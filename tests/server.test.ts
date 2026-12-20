import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { request } from './helpers.ts';

const skip = process.platform === 'win32';

function run(args: string[]) {
  const child = spawn(process.execPath, ['src/server.ts', ...args], {stdio: ['ignore', 'pipe', 'pipe']});
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  const exit = new Promise<number | null>(r => child.on('exit', code => r(code)));
  return {child, exit, stderr: () => stderr};
}

function configFile(value: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-server-'));
  const file = join(dir, 'pappai.json');
  writeFileSync(file, JSON.stringify(value));
  return {dir, file};
}

test('invalid configuration stops the controller', async () => {
  const {file} = configFile({origin: 'ftp://x'});
  const r = run(['--config', file]);
  assert.equal(await r.exit, 1);
  assert.match(r.stderr(), /\/origin/);
  assert.ok(r.stderr().includes(file));
  assert.ok(!r.stderr().includes('    at '));
});

test('missing configuration file', async () => {
  const r = run(['--config', '/nonexistent/pappai']);
  assert.equal(await r.exit, 1);
  assert.match(r.stderr(), /\/nonexistent\/pappai/);
});

test('starts, answers on the administrator socket and stops on SIGTERM', {skip}, async () => {
  const {dir, file} = configFile({origin: 'http://localhost:3000', paths: {data: join(dir0(), 'data'), sockets: '/tmp/s', tmp: '/tmp/t'}});
  const socket = join(dir, 'admin', 'rpc.sock');
  const r = run(['--config', file, '--admin-socket', socket]);
  await new Promise<void>((resolve, reject) => {
    const t = setInterval(() => { if (r.stderr().includes('listening')) { clearInterval(t); resolve(); } }, 20);
    r.exit.then(code => { clearInterval(t); reject(new Error(`exited ${code}: ${r.stderr()}`)); });
  });
  assert.match(r.stderr(), /warning: SMTP is not configured/);
  assert.equal((await request(socket, {id: 1, method: 'me'})).result.id, '~');
  r.child.kill('SIGTERM');
  assert.equal(await r.exit, 0);
});

function dir0() { return mkdtempSync(join(tmpdir(), 'pappai-data-')); }

test('a port in use is a clear error, not a stack', {skip}, async () => {
  const busy = (await import('node:net')).createServer();
  await new Promise<void>(r => busy.listen(0, '127.0.0.1', () => r()));
  const port = (busy.address() as {port: number}).port;
  const {dir, file} = configFile({origin: 'http://localhost:3000', listen: {host: '127.0.0.1', port}, paths: {data: join(dir0(), 'data'), sockets: '/tmp/s', tmp: '/tmp/t'}});
  const r = run(['--config', file, '--admin-socket', join(dir, 'admin', 'rpc.sock')]);
  const code = await r.exit;
  busy.close();
  assert.equal(code, 1);
  assert.match(r.stderr(), new RegExp(`error: 127\.0\.0\.1:${port} is already in use`));
  assert.ok(!r.stderr().includes('    at '));
});
