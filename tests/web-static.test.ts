import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHttpServer } from '../src/http.ts';
import { listen } from './ws-helpers.ts';

async function world(t: any, opts: {index?: boolean} = {}) {
  const base = mkdtempSync(join(tmpdir(), 'pappai-web-test-'));
  const root = join(base, 'web');
  mkdirSync(join(root, 'assets'), {recursive: true});
  if (opts.index !== false) writeFileSync(join(root, 'index.html'), '<!doctype html>panel');
  writeFileSync(join(root, 'about.html'), 'about page');
  writeFileSync(join(root, 'assets', 'main-abc123.js'), 'console.log(1)');
  writeFileSync(join(root, '.secret'), 'hidden');
  writeFileSync(join(base, 'outside.txt'), 'outside');
  const ctx = {config: {origin: 'http://localhost:3000', paths: {web: root}}} as any;
  const server = createHttpServer(ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(base, {recursive: true, force: true}); });
  // A raw request keeps the path as written (fetch would resolve "..").
  const get = (path: string, method = 'GET') => new Promise<{status: number; headers: Record<string, any>; body: string}>((resolve, reject) => {
    const req = request({host: '127.0.0.1', port, path, method}, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({status: res.statusCode!, headers: res.headers, body}));
    });
    req.on('error', reject);
    req.end();
  });
  return {root, base, get};
}

test('the root serves index.html with no-cache and a CSP that forbids framing', async t => {
  const w = await world(t);
  const r = await w.get('/');
  assert.equal(r.status, 200);
  assert.equal(r.body, '<!doctype html>panel');
  assert.match(r.headers['content-type'], /^text\/html/);
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(r.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
});

test('a path without a file falls back to index.html, so /connect reaches the panel router', async t => {
  const w = await world(t);
  for (const path of ['/connect', '/connect?request=abc', '/nodes/x/files', '/missing/']) {
    const r = await w.get(path);
    assert.equal(r.status, 200, path);
    assert.equal(r.body, '<!doctype html>panel', path);
  }
});

test('a path serves its file, or the file with .html added', async t => {
  const w = await world(t);
  assert.equal((await w.get('/about.html')).body, 'about page');
  const r = await w.get('/about');
  assert.equal(r.body, 'about page');
  assert.match(r.headers['content-type'], /^text\/html/);
});

test('hashed assets are immutable; a missing file with an extension is 404, not index.html', async t => {
  const w = await world(t);
  const r = await w.get('/assets/main-abc123.js');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'console.log(1)');
  assert.match(r.headers['content-type'], /^text\/javascript/);
  assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(r.headers['content-security-policy'], undefined);
  const missing = await w.get('/assets/main-old999.js');
  assert.equal(missing.status, 404);
  assert.notEqual(missing.body, '<!doctype html>panel');
});

test('a page path whose last part has a dot is still a page; only /assets/ is strict', async t => {
  const w = await world(t);
  const r = await w.get('/nodes/abc/features/tool.shell');
  assert.equal(r.status, 200);
  assert.equal(r.body, '<!doctype html>panel');
  assert.equal((await w.get('/assets/gone.js')).status, 404);
});

test('the panel CSP lets WebAssembly run (xterm image decoding) and nothing from elsewhere', async t => {
  const w = await world(t);
  const csp = (await w.get('/')).headers['content-security-policy'];
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.doesNotMatch(csp, /s'unsafe-eval'/);
});

test('controller prefixes never fall back to the panel', async t => {
  const w = await world(t);
  for (const path of ['/api/nothing', '/oauth/nothing', '/.well-known/nothing']) {
    const r = await w.get(path);
    assert.equal(r.status, 404, path);
    assert.equal(JSON.parse(r.body).code, 'pappai.invalid_request', path);
  }
});

test('paths cannot leave the web root or reach hidden files', async t => {
  const w = await world(t);
  for (const path of ['/../outside.txt', '/%2e%2e/outside.txt', '/assets/..%2f..%2foutside.txt', '/.secret', '/%2esecret', '/assets\\..\\..\\outside.txt', '/a%00.js', '/%E0%A4%A']) {
    const r = await w.get(path);
    assert.ok(r.status === 400 || r.status === 404, `${path}: ${r.status}`);
    assert.ok(!r.body.includes('outside') && !r.body.includes('hidden'), path);
  }
});

test('a symbolic link out of the web root is not followed', {skip: process.platform === 'win32'}, async t => {
  const w = await world(t);
  symlinkSync(join(w.base, 'outside.txt'), join(w.root, 'link.txt'));
  const r = await w.get('/link.txt');
  assert.equal(r.status, 404);
});

test('HEAD answers like GET without a body; other methods are 405', async t => {
  const w = await world(t);
  const head = await w.get('/', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal((await w.get('/connect', 'POST')).status, 405);
  assert.equal((await w.get('/assets/main-abc123.js', 'DELETE')).status, 405);
});

test('without index.html the panel answers 503 and the API still works', async t => {
  const w = await world(t, {index: false});
  const r = await w.get('/');
  assert.equal(r.status, 503);
  assert.match(r.body, /Panel is not installed/);
  assert.equal((await w.get('/api/nothing')).status, 404);
});
