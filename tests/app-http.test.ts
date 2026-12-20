import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpServer } from '../src/http.ts';
import { validateManifest } from '../src/manifest.ts';
import { appWorld, method } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

const SERVER = String.raw`
import http.server, os, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = (self.path + '|' + self.headers.get('Cookie', '')).encode()
        self.send_response(200)
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
class S(socketserver.UnixStreamServer):
    def get_request(self):
        r, _ = super().get_request()
        return r, ('local', 0)
S('/run/pappai/http.sock', H).serve_forever()
`;

async function world(t: any) {
  const w = appWorld();
  w.ctx.httpWaitMs = 1500;
  const server = createHttpServer(w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); w.stopAll(); });
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, {headers});
  return {...w, get};
}

test('requests to /apps/NAME wake the http handler and reach its socket without panel cookies', {skip: !linux}, async t => {
  const w = await world(t);
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', SERVER]}, persistent: true, http: true}}, features: {}},
    {permissions: [{http: true}]});
  assert.deepEqual((await w.owner.call(app, '$.app.http.set', {http: {name: 'demo'}})).result, {});
  assert.deepEqual((await w.owner.call(app, '$.app.http.get')).result, {http: {name: 'demo'}});
  const r = await w.get('/apps/demo/hello?x=1', {cookie: 'pappai_session=secret; other=1'});
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '/hello?x=1|other=1');
  await w.owner.call(app, '$.lifecycle.stop');
  assert.equal((await w.get('/apps/demo/hello')).status, 503);
});

test('no permit, no published name; a handler without a socket answers 503', {skip: !linux}, async t => {
  const w = await world(t);
  const quiet = await w.app({handlers: {web: {run: {command: '/bin/sleep', args: ['30']}, persistent: true, http: true}}, features: {}}, {permissions: [{http: true}]});
  await w.owner.call(quiet, '$.app.http.set', {http: {name: 'quiet'}});
  const t0 = Date.now();
  assert.equal((await w.get('/apps/quiet/')).status, 503);
  assert.ok(Date.now() - t0 >= 1000);
  const hidden = await w.app({handlers: {web: {run: {command: '/bin/sleep', args: ['30']}, persistent: true, http: true}}, features: {}}, {permissions: []});
  await w.owner.call(hidden, '$.app.http.set', {http: {name: 'hidden'}});
  assert.equal((await w.get('/apps/hidden/')).status, 404);
  assert.equal((await w.owner.call(quiet, '$.app.http.set', {http: {name: 'hidden'}})).error.code, 'pappai.conflict');
});

test('manifest: http needs a persistent handler and only one', () => {
  const bad = (handlers: object) => assert.throws(() => validateManifest({handlers, features: {}}), (e: any) => e.code === 'pappai.invalid_input');
  bad({a: {run: {command: '/bin/true'}, http: true}});
  bad({a: {run: {command: '/bin/true'}, persistent: true, http: true}, b: {run: {command: '/bin/true'}, persistent: true, http: true}});
  assert.ok(validateManifest({handlers: {a: {run: {command: '/bin/true'}, persistent: true, http: true}}, features: {}}));
  void method;
});
