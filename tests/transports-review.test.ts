import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import WebSocket from 'ws';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { createAccount } from '../src/accounts.ts';
import { createSession, endSession, sha256 } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { attachWebSockets } from '../src/web-socket.ts';
import { appWorld } from './apps-helpers.ts';
import { listen, wsClient } from './ws-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const ORIGIN = 'http://localhost:3000';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 5000) => { for (let i = 0; i < ms / 20 && !f(); i++) await sleep(20); };

async function world(t: any) {
  const w = appWorld();
  w.ctx.httpWaitMs = 1500;
  w.ctx.webCheckMs = 300;
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id, permissions: [{node: '~/**', events: true}]}).id;
  const token = createSession(w.ctx, acc.id);
  const server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); w.stopAll(); });
  return {...w, user, token, port, cookie: `pappai_session=${token}`};
}

test('a symlinked http.sock never reaches another socket', {skip: !linux}, async t => {
  const w = await world(t);
  const admin = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(admin, w.ctx);
  t.after(() => server.close());
  const victim = w.ctx.tree.create('~', 'team', {name: 'victim'}).id;
  const evil = await w.app({handlers: {web: {run: {command: '/bin/sh', args: ['-c', 'sleep 30']}, persistent: true, http: true}}, features: {}}, {permissions: [{http: true}]});
  await w.owner.call(evil, '$.app.http.set', {http: {name: 'evil'}});
  // The handler's /run/pappai is a host directory; plant the link from outside to stand in for the APP.
  const {symlinkSync, mkdirSync} = await import('node:fs');
  void (await fetch(`http://127.0.0.1:${w.port}/apps/evil/`).catch(() => null));
  const dir = join(w.dir, 's', 'http', evil);
  mkdirSync(dir, {recursive: true});
  try { symlinkSync(admin, join(dir, 'http.sock')); } catch { /* already there */ }
  const body = `\n${JSON.stringify({id: 1, method: 'call', params: {node: victim, method: '$.node.set', input: {name: 'pwned'}}})}\n`;
  const r = await fetch(`http://127.0.0.1:${w.port}/apps/evil/`, {method: 'POST', body});
  assert.equal(r.status, 503);
  await sleep(300);
  assert.equal(w.ctx.tree.get(victim)!.name, 'victim');
});

test('app responses are sandboxed and cannot set cookies', {skip: !linux}, async t => {
  const w = await world(t);
  const SERVER = String.raw`
import http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('set-cookie', 'pappai_session=attacker; Path=/api')
        self.send_header('content-type', 'text/html')
        self.send_header('content-length', '2')
        self.end_headers()
        self.wfile.write(b'hi')
    def log_message(self, *a): pass
class S(socketserver.UnixStreamServer):
    def get_request(self):
        r, _ = super().get_request(); return r, ('local', 0)
S('/run/pappai/http.sock', H).serve_forever()
`;
  const app = await w.app({handlers: {web: {run: {command: '/usr/bin/python3', args: ['-c', SERVER]}, persistent: true, http: true}}, features: {}}, {permissions: [{http: true}]});
  await w.owner.call(app, '$.app.http.set', {http: {name: 'page'}});
  const r = await fetch(`http://127.0.0.1:${w.port}/apps/page/`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('set-cookie'), null);
  assert.match(r.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.doesNotMatch(r.headers.get('content-security-policy') ?? '', /allow-same-origin/);
});

test('a web socket and a web terminal close soon after the session ends', {skip: !linux}, async t => {
  const w = await world(t);
  const c = wsClient(w.port, `/api/ws/web?as=${w.user}`, {origin: ORIGIN, cookie: w.cookie});
  await c.opened;
  const term = new WebSocket(`ws://127.0.0.1:${w.port}/api/ws/terminal?as=${w.user}`, {headers: {origin: ORIGIN, cookie: w.cookie}});
  await new Promise(r => term.once('open', r));
  term.send(JSON.stringify({start: {rows: 24, cols: 80}}));
  await sleep(300);
  endSession(w.ctx, sha256(w.token));
  await until(() => c.ws.readyState === WebSocket.CLOSED && term.readyState === WebSocket.CLOSED);
  assert.equal(c.ws.readyState, WebSocket.CLOSED);
  assert.equal(term.readyState, WebSocket.CLOSED);
});

test('resize finds a run terminal by its request ID', {skip: !linux}, async t => {
  const w = await world(t);
  const c = w.open('~', true);
  const key = 'r'.repeat(32);
  c.conn.receive(Buffer.from(JSON.stringify({id: 7, method: 'run', params: {argv: ['sh', '-c', 'read x; stty size'], terminal: {rows: 10, cols: 20}, streamKey: key, streams: ['terminal']}}) + '\n'));
  await sleep(50);
  let out = '';
  const d = new Duplex({read() {}, write(chunk, _e, cb) { out += chunk; cb(); }});
  w.ctx.streams.accept(d as never, {nodeId: '~', owner: true}, {key, channel: 'terminal'});
  await sleep(300);
  assert.deepEqual((await c.req('resize', {id: 7, rows: 30, cols: 90})).result, {});
  d.push('\r');
  await until(() => out.includes('30 90'));
  assert.match(out, /30 90/);
});
