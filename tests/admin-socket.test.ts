import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { request } from './helpers.ts';

const skip = process.platform === 'win32';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-admin-'));
  return {dir, path: join(dir, 'admin', 'rpc.sock'), ctx: createContext(openDatabase(join(dir, 'pappai.sqlite')))};
}

test('administrator socket answers me as the workspace', {skip}, async () => {
  const {dir, path, ctx} = setup();
  const server = await listenAdminSocket(path, ctx);
  try {
    assert.deepEqual(await request(path, {id: 1, method: 'me'}), {id: 1, result: {id: '~', type: 'workspace', name: 'Workspace'}});
    assert.equal(statSync(join(dir, 'admin')).mode & 0o777, 0o700);
  } finally { server.close(); }
});

test('stale socket', {skip}, async () => {
  const {path, ctx} = setup();
  (await listenAdminSocket(path, ctx)).close();
  writeFileSync(path, '');
  const server = await listenAdminSocket(path, ctx);
  try {
    assert.equal((await request(path, {id: 1, method: 'me'})).result.id, '~');
  } finally { server.close(); }
});

test('a client that stops reading is not buffered without limit', {skip}, async () => {
  const {path, ctx} = setup();
  const server = await listenAdminSocket(path, ctx);
  let serverSide: import('node:net').Socket | undefined;
  server.on('connection', s => { serverSide = s; });
  try {
    const { connect } = await import('node:net');
    const client = connect(path);
    await new Promise(r => client.once('connect', r));
    client.pause();
    const burst = Buffer.from('{"id":1,"method":"discover"}\n'.repeat(2000));
    for (let i = 0; i < 1000; i++) client.write(burst);
    await new Promise(r => setTimeout(r, 3000));
    assert.ok(serverSide && serverSide.writableLength < 4 * 1024 * 1024, `server buffered ${serverSide?.writableLength} bytes`);
    client.destroy();
  } finally { server.close(); }
});

test('a live controller socket is not taken over', {skip}, async () => {
  const {path, ctx} = setup();
  const server = await listenAdminSocket(path, ctx);
  try {
    await assert.rejects(listenAdminSocket(path, ctx), /already listening/);
    assert.equal((await request(path, {id: 1, method: 'me'})).result.id, '~');
  } finally { server.close(); }
});

test('a socket left by a killed controller is replaced', {skip}, async () => {
  const {path, ctx} = setup();
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', `require('node:fs').mkdirSync(require('node:path').dirname(${JSON.stringify(path)}), {recursive: true}); require('node:net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`]);
  await new Promise(r => child.stdout.once('data', r));
  child.kill('SIGKILL');
  await new Promise(r => child.once('exit', r));
  const server = await listenAdminSocket(path, ctx);
  try {
    assert.equal((await request(path, {id: 1, method: 'me'})).result.id, '~');
  } finally { server.close(); }
});

test('the server keeps an error handler after it starts listening', {skip}, async () => {
  const {path, ctx} = setup();
  const server = await listenAdminSocket(path, ctx);
  try { assert.ok(server.listenerCount('error') > 0); } finally { server.close(); }
});
