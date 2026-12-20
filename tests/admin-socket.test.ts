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

test('an existing directory writable by others is refused, not chmodded', {skip}, async () => {
  const {dir, ctx} = setup();
  const { chmodSync } = await import('node:fs');
  chmodSync(dir, 0o1777);
  await assert.rejects(listenAdminSocket(join(dir, 'rpc.sock'), ctx), /writable by others/);
  assert.equal(statSync(dir).mode & 0o7777, 0o1777);
});

test('an existing private directory keeps its mode; the socket itself is owner-only', {skip}, async () => {
  const {dir, ctx} = setup();
  const { chmodSync } = await import('node:fs');
  chmodSync(dir, 0o755);
  const path = join(dir, 'rpc.sock');
  const server = await listenAdminSocket(path, ctx);
  try {
    assert.equal(statSync(dir).mode & 0o777, 0o755);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal((await request(path, {id: 1, method: 'me'})).result.id, '~');
  } finally { server.close(); }
});

// Collects everything the server sends until it closes the connection.
function readUntilClose(client: import('node:net').Socket): Promise<string> {
  return new Promise(resolve => {
    let buf = '';
    client.on('data', d => { buf += d; });
    client.on('error', () => {});
    client.on('close', () => resolve(buf));
  });
}

test('a line over 16 MiB gets an id:null error and the connection is closed', {skip}, async () => {
  const {path, ctx} = setup();
  const server = await listenAdminSocket(path, ctx);
  try {
    const { connect } = await import('node:net');
    const client = connect(path);
    await new Promise(r => client.once('connect', r));
    const received = readUntilClose(client);
    const chunk = Buffer.alloc(1024 * 1024, 'a');
    // 17 MiB without a newline, then more data the server must ignore.
    for (let i = 0; i < 17 && !client.destroyed; i++) client.write(chunk);
    if (!client.destroyed) client.write('{"id":1,"method":"me"}\n');
    const text = await Promise.race([received, new Promise<string>((_, reject) => setTimeout(() => reject(new Error('not closed')), 10_000))]);
    const lines = text.split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.deepEqual(lines, [{id: null, error: {code: 'pappai.invalid_request', message: 'Line too long'}}]);
  } finally { server.close(); }
});

test('a client disconnect closes its connection and runs the work bound to it', {skip}, async () => {
  const {dir, ctx} = setup();
  const { connect, createServer } = await import('node:net');
  const { serveConnections } = await import('../src/admin-socket.ts');
  let closed!: () => void;
  const done = new Promise<void>(r => { closed = r; });
  const ops = new Map<string, import('../src/connection.ts').Op>([['hold', (_p, conn) => { conn.onClose(closed); return new Promise(() => {}); }]]);
  const server = createServer();
  const path = join(dir, 'hold.sock');
  await new Promise<void>(r => server.listen(path, r));
  serveConnections(server, ctx, {nodeId: '~', owner: true}, ops);
  try {
    const client = connect(path);
    await new Promise(r => client.once('connect', r));
    client.write('{"id":1,"method":"hold"}\n');
    await new Promise(r => setTimeout(r, 100));
    client.destroy();
    await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('connection not closed')), 5000))]);
  } finally { server.close(); }
});
