import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { request } from 'node:http';
import test from 'node:test';
import { appHostId, appUrl } from '../src/app-http.ts';
import { createHttpServer } from '../src/http.ts';
import { validateManifest } from '../src/manifest.ts';
import { attachWebSockets } from '../src/web-socket.ts';
import { appWorld, method } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const ID = '0a1b2c3d-0000-4000-8000-000000000000';
const PROD = {config: {origin: 'https://pappai.flinbein.eu', apps: {host: 'pappai-app-{id}.flinbein.eu'}}} as any;

test('an APP host names the APP by its ID; anything else is not an APP host', () => {
  assert.equal(appHostId(PROD, `pappai-app-${ID}.flinbein.eu`), ID);
  assert.equal(appHostId(PROD, `PAPPAI-APP-${ID.toUpperCase()}.FLINBEIN.EU`), ID);
  assert.equal(appHostId(PROD, `pappai-app-${ID}.flinbein.eu:443`), ID);
  for (const host of ['pappai.flinbein.eu', `evil-pappai-app-${ID}.flinbein.eu`, `pappai-app-${ID}.flinbein.eu.evil.com`, 'pappai-app-a.b.flinbein.eu',
    'pappai-app-.flinbein.eu', 'pappai-app-~.flinbein.eu', undefined]) {
    assert.equal(appHostId(PROD, host), null, String(host));
  }
  assert.equal(appHostId({config: {origin: 'https://pappai.flinbein.eu'}} as any, `pappai-app-${ID}.flinbein.eu`), null);
  const dev = {config: {origin: 'http://localhost:3000', apps: {host: 'pappai-app-{id}.localhost:3000'}}} as any;
  assert.equal(appHostId(dev, `pappai-app-${ID}.localhost:3000`), ID);
  assert.equal(appHostId(dev, `pappai-app-${ID}.localhost:4000`), null);
});

test('the URL of an APP follows the template and the panel scheme', () => {
  assert.equal(appUrl(PROD, ID), `https://pappai-app-${ID}.flinbein.eu/`);
  assert.equal(appUrl({config: {origin: 'http://localhost:3000', apps: {host: 'pappai-app-{id}.localhost:3000'}}} as any, ID), `http://pappai-app-${ID}.localhost:3000/`);
  assert.equal(appUrl({config: {origin: 'https://pappai.flinbein.eu'}} as any, ID), null);
});

test('$.app.http.get shows the URL while the APP holds the http permit; there is no name to set', async () => {
  const w = appWorld({apps: {host: 'pappai-app-{id}.localhost:3000'}});
  const app = w.ctx.tree.create('~', 'app', {name: 'web', permissions: [{http: true}]}).id;
  const quiet = w.ctx.tree.create('~', 'app', {name: 'quiet', permissions: []}).id;
  assert.deepEqual((await w.owner.call(app, '$.app.http.get')).result, {url: `http://pappai-app-${app}.localhost:3000/`});
  assert.deepEqual((await w.owner.call(quiet, '$.app.http.get')).result, {url: null});
  assert.ok((await w.owner.call(app, '$.app.http.set', {http: {name: 'demo'}})).error);
  const off = appWorld();
  const other = off.ctx.tree.create('~', 'app', {name: 'web', permissions: [{http: true}]}).id;
  assert.deepEqual((await off.owner.call(other, '$.app.http.get')).result, {url: null});
});

test('an APP learns its own public URL from me, without a rule for itself', async () => {
  const w = appWorld({apps: {host: 'pappai-app-{id}.localhost:3000'}});
  const app = w.ctx.tree.create('~', 'app', {name: 'web', permissions: [{http: true}]}).id;
  const quiet = w.ctx.tree.create('~', 'app', {name: 'quiet', permissions: []}).id;
  assert.deepEqual((await w.open(app, false).req('me', {})).result, {id: app, type: 'app', name: 'web', url: `http://pappai-app-${app}.localhost:3000/`});
  assert.deepEqual((await w.open(quiet, false).req('me', {})).result, {id: quiet, type: 'app', name: 'quiet'});
  const off = appWorld();
  const other = off.ctx.tree.create('~', 'app', {name: 'web', permissions: [{http: true}]}).id;
  assert.deepEqual((await off.open(other, false).req('me', {})).result, {id: other, type: 'app', name: 'web'});
});

const SERVER = String.raw`
import http.server, os, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = (self.path + '|' + self.headers.get('Cookie', '')).encode()
        self.send_response(200)
        self.send_header('set-cookie', 'app=1; Path=/')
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

// Answers an upgrade with 101 and echoes what follows.
const ECHO = String.raw`
import socket, os
s = socket.socket(socket.AF_UNIX)
s.bind('/run/pappai/http.sock'); s.listen(4)
while True:
    c, _ = s.accept()
    head = b''
    while b'\r\n\r\n' not in head:
        head += c.recv(1024)
    c.sendall(b'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    while True:
        d = c.recv(1024)
        if not d: break
        c.sendall(d)
    c.close()
`;

async function world(t: any) {
  const w = appWorld({apps: {host: 'pappai-app-{id}.localhost:3000'}});
  w.ctx.httpWaitMs = 1500;
  const server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); w.stopAll(); });
  const get = (host: string, path: string, headers: Record<string, string> = {}) => new Promise<{status: number; headers: any; body: string}>((resolve, reject) => {
    const req = request({host: '127.0.0.1', port, path, headers: {host, ...headers}}, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({status: res.statusCode!, headers: res.headers, body}));
    });
    req.on('error', reject);
    req.end();
  });
  return {...w, port, get, host: (id: string) => `pappai-app-${id}.localhost:3000`};
}

test('requests to the APP host wake the http handler and reach its socket without panel cookies', {skip: !linux}, async t => {
  const w = await world(t);
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', SERVER]}, persistent: true, http: true}}, features: {}},
    {permissions: [{http: true}]});
  const r = await w.get(w.host(app), '/hello?x=1', {cookie: 'pappai_session=secret; __Host-pappai_session=secret; other=1'});
  assert.equal(r.status, 200);
  assert.equal(r.body, '/hello?x=1|other=1');
  // The APP has its own origin: its cookies stay and no sandbox is imposed.
  assert.deepEqual(r.headers['set-cookie'], ['app=1; Path=/']);
  assert.equal(r.headers['content-security-policy'], undefined);
  // The panel host never reaches the APP.
  assert.notEqual((await w.get('localhost:3000', '/hello')).body, '/hello|');
  await w.owner.call(app, '$.lifecycle.stop');
  assert.equal((await w.get(w.host(app), '/hello')).status, 503);
});

test('no permit, not an APP or no node: the same 404; a handler without a socket answers 503', {skip: !linux}, async t => {
  const w = await world(t);
  const quiet = await w.app({handlers: {web: {run: {command: '/bin/sleep', args: ['30']}, persistent: true, http: true}}, features: {}}, {permissions: [{http: true}]});
  const t0 = Date.now();
  assert.equal((await w.get(w.host(quiet), '/')).status, 503);
  assert.ok(Date.now() - t0 >= 1000);
  const hidden = await w.app({handlers: {web: {run: {command: '/bin/sleep', args: ['30']}, persistent: true, http: true}}, features: {}}, {permissions: []});
  const team = w.ctx.tree.create('~', 'team', {name: 't'}).id;
  const answers = await Promise.all([w.get(w.host(hidden), '/'), w.get(w.host(team), '/'), w.get(w.host(ID), '/')]);
  assert.deepEqual(answers.map(a => a.status), [404, 404, 404]);
  assert.equal(new Set(answers.map(a => a.body)).size, 1);
});

test('a web socket to the APP host reaches the APP', {skip: !linux}, async t => {
  const w = await world(t);
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', ECHO]}, persistent: true, http: true}}, features: {}},
    {permissions: [{http: true}]});
  const sock = connect(w.port, '127.0.0.1');
  t.after(() => sock.destroy());
  let got = '';
  sock.on('data', d => { got += d; });
  sock.write(`GET /ws HTTP/1.1\r\nHost: ${w.host(app)}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: pappai_session=secret\r\n\r\n`);
  for (let i = 0; i < 150 && !got.includes('\r\n\r\n'); i++) await new Promise(r => setTimeout(r, 20));
  assert.match(got, /^HTTP\/1\.1 101/);
  sock.write('ping');
  for (let i = 0; i < 100 && !got.endsWith('ping'); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(got.endsWith('ping'));
});

test('manifest: http needs a persistent handler and only one', () => {
  const bad = (handlers: object) => assert.throws(() => validateManifest({handlers, features: {}}), (e: any) => e.code === 'pappai.invalid_input');
  bad({a: {run: {command: '/bin/true'}, http: true}});
  bad({a: {run: {command: '/bin/true'}, persistent: true, http: true}, b: {run: {command: '/bin/true'}, persistent: true, http: true}});
  assert.ok(validateManifest({handlers: {a: {run: {command: '/bin/true'}, persistent: true, http: true}}, features: {}}));
  void method;
});

// /cut sends half its body and closes; /slow streams until the client goes away, then leaves /run/pappai/aborted.
const FLAKY = String.raw`
import http.server, socketserver, time
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/cut':
            self.send_response(200)
            self.send_header('content-length', '100')
            self.end_headers()
            self.wfile.write(b'hello')
            self.wfile.flush()
            self.close_connection = True
            return
        self.send_response(200)
        self.end_headers()
        try:
            while True:
                self.wfile.write(b'x' * 1024)
                self.wfile.flush()
                time.sleep(0.05)
        except Exception:
            open('/run/pappai/aborted', 'w').close()
    def log_message(self, *a):
        pass
class S(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    def get_request(self):
        r, _ = super().get_request()
        return r, ('local', 0)
S('/run/pappai/http.sock', H).serve_forever()
`;

test('the APP proxy: a cut response is cut for the client, and a client that leaves cancels the APP\'s request', {skip: !linux}, async t => {
  const w = await world(t);
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', FLAKY]}, persistent: true, http: true}}, features: {}},
    {permissions: [{http: true}]});
  const cut = await new Promise(resolve => {
    const req = request({host: '127.0.0.1', port: w.port, path: '/cut', headers: {host: w.host(app)}}, res => {
      res.resume();
      res.on('end', () => resolve('ended'));
      res.on('close', () => { if (!res.complete) resolve('error'); });
    });
    req.on('error', () => resolve('error'));
    setTimeout(() => resolve('hung'), 3000);
    req.end();
  });
  assert.equal(cut, 'error');
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const marker = join((w.ctx.apps as any).httpDirs(app).app, 'aborted');
  await new Promise<void>(resolve => {
    const req = request({host: '127.0.0.1', port: w.port, path: '/slow', headers: {host: w.host(app)}}, res => { res.once('data', () => { req.destroy(); resolve(); }); });
    req.on('error', () => {});
    req.end();
  });
  for (let i = 0; i < 100 && !existsSync(marker); i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(existsSync(marker), 'the APP saw its client go away');
});

test('an APP without an HTTP handler says so; deleting an APP removes its socket directories', async t => {
  const w = await world(t);
  const app = await w.app({handlers: {work: {run: {command: '/bin/sleep', args: ['30']}, persistent: true}}, features: {}}, {permissions: [{http: true}]});
  const r = await w.get(w.host(app), '/');
  assert.equal(r.status, 404);
  assert.match(JSON.parse(r.body).message, /no HTTP handler/);
  const { existsSync, mkdirSync } = await import('node:fs');
  const dirs = Object.values((w.ctx.apps as any).httpDirs(app) as Record<string, string>);
  for (const d of dirs) mkdirSync(d, {recursive: true});
  assert.equal((await w.owner.call(app, '$.node.delete')).error, undefined);
  for (const d of dirs) assert.equal(existsSync(d), false, d);
});

// A handler that binds its socket again, as uvicorn --reload does: the first socket serves once and closes; the
// second stays open but unserved once the third is bound in its place.
const RELOAD = String.raw`
import os, socket
P = '/run/pappai/http.sock'
def bind():
    try:
        os.unlink(P)
    except FileNotFoundError:
        pass
    s = socket.socket(socket.AF_UNIX)
    s.bind(P)
    s.listen(4)
    return s
def answer(s, body):
    c, _ = s.accept()
    head = b''
    while b'\r\n\r\n' not in head:
        head += c.recv(1024)
    c.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s' % (len(body), body))
    c.close()
first = bind()
answer(first, b'first')
first.close()
second = bind()
answer(second, b'second')
third = bind()
answer(third, b'third')
`;

test('a handler that binds its socket again is taken over again', {skip: !linux}, async t => {
  const w = await world(t);
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', RELOAD]}, persistent: true, http: true}}, features: {}},
    {permissions: [{http: true}]});
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const offered = join((w.ctx.apps as any).httpDirs(app).app, 'http.sock');
  const offeredAgain = async () => { for (let i = 0; i < 100 && !existsSync(offered); i++) await new Promise(r => setTimeout(r, 30)); };
  assert.equal((await w.get(w.host(app), '/')).body, 'first');
  // The live socket refuses connections: the new one is taken over (it may appear a moment later).
  assert.equal((await w.get(w.host(app), '/')).body, 'second');
  // The live socket still accepts connections, but a new socket is offered: that one serves.
  await offeredAgain();
  assert.equal((await w.get(w.host(app), '/')).body, 'third');
});

// A server binds its socket a moment before it listens; a request in between is refused once.
const SLOW_LISTEN = String.raw`
import socket, time
s = socket.socket(socket.AF_UNIX)
s.bind('/run/pappai/http.sock')
time.sleep(0.5)
s.listen(4)
while True:
    c, _ = s.accept()
    head = b''
    while b'\r\n\r\n' not in head:
        head += c.recv(1024)
    c.sendall(b'HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok')
    c.close()
`;

test('a socket that is bound but not yet listening is used once it listens', {skip: !linux}, async t => {
  const w = await world(t);
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', SLOW_LISTEN]}, persistent: true, http: true}}, features: {}},
    {permissions: [{http: true}]});
  const r = await w.get(w.host(app), '/');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'ok');
});

// Says its process id; GET /sleep goes to sleep, answers a second later and ends.
const SLEEPER = String.raw`
import json, os, socket, http.server, socketserver, time
me = os.urandom(6).hex()
ch = socket.socket(fileno=3)
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/sleep':
            ch.sendall(b'{"id": 1, "method": "handler.sleep", "params": {}}\n')
            ch.recv(1000)
            time.sleep(1)
        self.send_response(200)
        self.send_header('content-length', str(len(me)))
        self.end_headers()
        self.wfile.write(me.encode())
        self.wfile.flush()
        if self.path == '/sleep': os._exit(0)
    def log_message(self, *a): pass
class S(socketserver.UnixStreamServer):
    def get_request(self): return super().get_request()[0], ('local', 0)
S('/run/pappai/http.sock', H).serve_forever()
`;

test('requests that come after handler.sleep go to the next process', {skip: !linux}, async t => {
  const w = await world(t);
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', SLEEPER]}, persistent: true, http: true}}, features: {}},
    {permissions: [{http: true}]});
  const first = (await w.get(w.host(app), '/')).body;
  const last = w.get(w.host(app), '/sleep');
  await new Promise(r => setTimeout(r, 400));
  const next = await w.get(w.host(app), '/');
  assert.equal(next.status, 200);
  assert.notEqual(next.body, first);
  assert.equal((await last).body, first);
});
