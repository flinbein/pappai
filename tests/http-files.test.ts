import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { createSession } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { ZipWriter } from '../src/http-files.ts';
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
  return {...w, base, user, http, raw, port, cookie};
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

// What python's zipfile reads from a zip: {name: text}, after its CRC check.
function unzip(zip: Buffer): Record<string, string> {
  const script = [
    'import sys, io, zipfile, json',
    'z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
    'assert z.testzip() is None',
    'print(json.dumps({n: z.read(n).decode() for n in z.namelist()}))',
  ].join('\n');
  const out = execFileSync('python3', ['-c', script], {input: zip});
  return JSON.parse(String(out));
}

test('several paths as one streamed zip', {skip: !linux}, async t => {
  const w = await world(t);
  writeFileSync(join(w.base, 'data', 'dir', 'a.txt'), 'second');
  writeFileSync(join(w.base, 'data', 'dir', String.raw`back\slash`), 'b');
  const q = [w.base + '/data/a.txt', w.base + '/data/dir', w.base + '/data/dir/a.txt', w.base + '/data/a.txt'].map(p => `path=${encodeURIComponent(p)}`).join('&');
  const r = await w.http('GET', `/api/files-zip?${q}`);
  assert.equal(r.status, 200);
  assert.deepEqual(unzip(Buffer.from(await r.arrayBuffer())), {'a.txt': '0123456789', 'dir/a.txt': 'second', 'dir/b.txt': 'B', 'dir/back_slash': 'b', 'a (2).txt': 'second'});
});

test('the zip writer produces zip64 records that readers accept', {skip: !linux}, async () => {
  const parts: Buffer[] = [];
  const zip = new ZipWriter(async b => { parts.push(b); return true; }, {force64: true});
  await zip.entry('x.txt', 5, async sink => { await sink(Buffer.from('hello')); });
  await zip.entry('d/y.txt', 0, async () => {});
  await zip.finish();
  const out = Buffer.concat(parts);
  assert.notEqual(out.indexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06])), -1, 'a zip64 end record');
  assert.deepEqual(unzip(out), {'x.txt': 'hello', 'd/y.txt': ''});
});

test('Range: an inverted range is ignored, one past the end is 416', {skip: !linux}, async t => {
  const w = await world(t);
  const inverted = await w.http('GET', `/api/files${w.base}/data/a.txt`, undefined, {range: 'bytes=5-3'});
  assert.equal(inverted.status, 200);
  assert.equal(await inverted.text(), '0123456789');
  assert.equal((await w.http('GET', `/api/files${w.base}/data/a.txt`, undefined, {range: 'bytes=20-'})).status, 416);
});

test('PUT: long names, kept modes, one winner among creates, nothing left behind', {skip: !linux}, async t => {
  const w = await world(t);
  assert.equal((await w.http('PUT', `/api/files${w.base}/data/empty?mode=create`, '')).status, 200);
  assert.equal(readFileSync(join(w.base, 'data', 'empty'), 'utf8'), '');
  const long = 'n'.repeat(240);
  assert.equal((await w.http('PUT', `/api/files${w.base}/data/${long}?mode=create`, 'x')).status, 200);
  const script = join(w.base, 'data', 'run.sh');
  writeFileSync(script, 'old');
  chmodSync(script, 0o750);
  assert.equal((await w.http('PUT', `/api/files${w.base}/data/run.sh?mode=replace`, 'new')).status, 200);
  assert.equal(statSync(script).mode & 0o777, 0o750);
  const statuses = await Promise.all([1, 2, 3, 4].map(n => w.http('PUT', `/api/files${w.base}/data/race?mode=create`, String(n)).then(r => r.status)));
  assert.deepEqual(statuses.sort(), [200, 409, 409, 409]);
  // A client that leaves in the middle of a body.
  await new Promise<void>(resolve => {
    const r = request({host: '127.0.0.1', port: w.port, method: 'PUT', path: `/api/files${w.base}/data/cut?mode=create&as=${w.user}`,
      headers: {origin: ORIGIN, cookie: w.cookie, 'content-length': String(3 * 1024 * 1024)}});
    r.on('error', () => resolve());
    r.write(Buffer.alloc(1536 * 1024, 1), () => setTimeout(() => { r.destroy(); resolve(); }, 1500));
  });
  await new Promise(r => setTimeout(r, 1500));
  assert.deepEqual(readdirSync(join(w.base, 'data')).filter(n => n.startsWith('.')), []);
  assert.equal(readdirSync(join(w.base, 'data')).includes('cut'), false);
});
