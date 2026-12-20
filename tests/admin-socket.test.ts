import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { openDatabase } from '../src/db.ts';
import { request } from './helpers.ts';

const skip = process.platform === 'win32';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-admin-'));
  return {dir, path: join(dir, 'admin', 'rpc.sock'), ctx: {db: openDatabase(join(dir, 'pappai.sqlite'))}};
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
