import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { createAccount } from '../src/accounts.ts';
import { createSession } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { appWorld } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const ORIGIN = 'http://localhost:3000';

async function world(t: any) {
  const w = appWorld();
  const base = `/workspace/hf-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(join(base, 'data', 'dir'), {recursive: true});
  mkdirSync(join(base, 'other'), {recursive: true});
  writeFileSync(join(base, 'data', 'a.txt'), '0123456789');
  writeFileSync(join(base, 'data', 'dir', 'b.txt'), 'B');
  writeFileSync(join(base, 'other', 'x'), 'X');
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id, files: {open: [], keys: {data: {origin: '~', key: 'workspace', path: base.slice('/workspace'.length) + '/data', access: 'RW'}}}}).id;
  const cookie = `pappai_session=${createSession(w.ctx, acc.id)}`;
  const server = createHttpServer(w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); w.stopAll(); });
  const http = (method: string, path: string, body?: string | Buffer, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}${path.includes('?') ? '&' : '?'}as=${user}`, {method, headers: {origin: ORIGIN, cookie, ...headers}, body: body as any});
  // fetch normalizes dot segments; node:http sends the path as written.
  const raw = (path: string) => new Promise<number>(resolve => {
    const r = request({host: '127.0.0.1', port, path: `${path}?as=${user}`, headers: {origin: ORIGIN, cookie}}, res => { res.resume(); resolve(res.statusCode!); });
    r.end();
  });
  return {...w, base, user, http, raw};
}

test('files over HTTP: reads with Range, directory listings, writes, the identity\'s view', {skip: !linux}, async t => {
  const w = await world(t);
  const file = await w.http('GET', `/api/files${w.base}/data/a.txt`);
  assert.equal(file.status, 200);
  assert.equal(await file.text(), '0123456789');
  assert.match(file.headers.get('content-disposition')!, /^attachment/);
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.match(file.headers.get('content-security-policy')!, /sandbox/);
  const part = await w.http('GET', `/api/files${w.base}/data/a.txt`, undefined, {range: 'bytes=2-4'});
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '234');
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/10');
  const dir = await (await w.http('GET', `/api/files${w.base}/data`)).json();
  assert.deepEqual(dir.entries.map((e: any) => e.name), ['a.txt', 'dir']);
  assert.equal((await w.http('GET', `/api/files${w.base}/other/x`)).status, 404, 'outside the keys nothing is there');
  assert.equal(await w.raw(`/api/files${w.base}/data/../other/x`), 400);
  assert.equal(await w.raw(`/api/files${w.base}/data/%2e%2e/other/x`), 400);
  const big = Buffer.alloc(2.5 * 1024 * 1024, 7);
  assert.equal((await w.http('PUT', `/api/files${w.base}/data/new.bin?mode=create`, big)).status, 200);
  assert.deepEqual(readFileSync(join(w.base, 'data', 'new.bin')), big);
  assert.equal((await w.http('PUT', `/api/files${w.base}/data/new.bin?mode=create`, 'x')).status, 409);
  assert.equal((await w.http('PUT', `/api/files${w.base}/data/new.bin?mode=replace`, 'x')).status, 200);
  assert.equal(readFileSync(join(w.base, 'data', 'new.bin'), 'utf8'), 'x');
  assert.equal((await w.http('PUT', `/api/files${w.base}/data/z?mode=create`, 'x', {origin: 'https://evil.example'})).status, 403);
  const download = await w.http('GET', `/api/files${w.base}/data/new.bin`);
  assert.equal((await download.arrayBuffer()).byteLength, 1);
});

test('several paths as one streamed zip', {skip: !linux}, async t => {
  const w = await world(t);
  const r = await w.http('GET', `/api/files-zip?path=${encodeURIComponent(w.base + '/data/a.txt')}&path=${encodeURIComponent(w.base + '/data/dir')}`);
  assert.equal(r.status, 200);
  const zip = Buffer.from(await r.arrayBuffer());
  // Walk local file headers.
  const names: Record<string, string> = {};
  for (let i = 0; zip.readUInt32LE(i) === 0x04034b50;) {
    const method = zip.readUInt16LE(i + 8), size = zip.readUInt32LE(i + 18), nameLen = zip.readUInt16LE(i + 26), extra = zip.readUInt16LE(i + 28);
    const name = zip.subarray(i + 30, i + 30 + nameLen).toString();
    const data = zip.subarray(i + 30 + nameLen + extra, i + 30 + nameLen + extra + size);
    names[name] = (method === 8 ? inflateRawSync(data) : data).toString();
    i += 30 + nameLen + extra + size;
  }
  assert.deepEqual(names, {'a.txt': '0123456789', 'dir/b.txt': 'B'});
});
