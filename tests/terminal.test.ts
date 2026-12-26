import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Duplex } from 'node:stream';
import test from 'node:test';
import WebSocket from 'ws';
import { createAccount } from '../src/accounts.ts';
import { createSession } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { attachWebSockets } from '../src/web-socket.ts';
import { appWorld, method, sh } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const ORIGIN = 'http://localhost:3000';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 5000) => { for (let i = 0; i < ms / 20 && !f(); i++) await sleep(20); };

// A terminal stream end the test drives: write() types, output collects what the terminal shows.
function terminalEnd() {
  let output = '';
  const d = new Duplex({read() {}, write(chunk, _e, cb) { output += chunk; cb(); }});
  return {d, type: (s: string) => d.push(s), get output() { return output; }};
}

test('a method with a terminal: size, input, output and resize', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({handlers: {tty: sh('stty size; read x; echo "got:$x"; read y; stty size')},
    features: {'x.tty': method('tty', {streams: {terminal: 'required'}}), 'x.plain': method('tty')}});
  const c = w.open('~', true);
  const key = 't'.repeat(32);
  c.conn.receive(Buffer.from(JSON.stringify({id: 1, method: 'call', params: {node: id, method: 'x.tty', input: {}, terminal: {rows: 30, cols: 100}, streamKey: key, streams: ['terminal']}}) + '\n'));
  await sleep(50);
  const end = terminalEnd();
  assert.equal(w.ctx.streams.accept(end.d as never, {nodeId: '~', owner: true}, {key, channel: 'terminal'}), true);
  await until(() => end.output.includes('30 100'));
  end.type('hello\r');
  await until(() => end.output.includes('got:hello'));
  assert.deepEqual((await c.req('resize', {id: 1, rows: 40, cols: 120})).result, {});
  end.type('\r');
  await until(() => c.out.some(m => m.id === 1));
  assert.match(end.output, /40 120/);
  assert.deepEqual(c.out.find(m => m.id === 1).result, {});
  assert.equal((await w.owner.call(id, 'x.tty')).error.code, 'pappai.terminal_required');
});

// The panel sends the real size at once, while the controller still waits for the terminal stream.
test('a resize that comes before the terminal stream sets the size of a method and of a process', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({handlers: {tty: sh('stty size')}, features: {'x.tty': method('tty', {streams: {terminal: 'required'}})}});
  const c = w.open('~', true);
  const requests = [['call', {node: id, method: 'x.tty', input: {}}], ['run', {argv: ['stty', 'size']}]] as const;
  for (const [i, [name, params]] of requests.entries()) {
    const key = String(i).repeat(32), request = 100 + i;
    c.conn.receive(Buffer.from(JSON.stringify({id: request, method: name, params: {...params, terminal: {rows: 24, cols: 80}, streamKey: key, streams: ['terminal']}}) + '\n'));
    assert.deepEqual((await c.req('resize', {id: request, rows: 40, cols: 120})).result, {}, name);
    const end = terminalEnd();
    assert.equal(w.ctx.streams.accept(end.d as never, {nodeId: '~', owner: true}, {key, channel: 'terminal'}), true);
    await until(() => c.out.some(m => m.id === request));
    assert.match(end.output, /^40 120/, name);
  }
});

test('the web terminal runs a shell as the chosen identity and ends with the socket', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'L', account: acc.id, permissions: [{node: user, lease: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [user], files: true})).result.id;
  const cookie = `pappai_session=${createSession(w.ctx, acc.id)}`;
  const server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const open = (as: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws/terminal?as=${as}`, {headers: {origin: ORIGIN, cookie}});
    let text = '';
    const control: any[] = [];
    ws.on('message', (d, binary) => { if (binary) text += d; else control.push(JSON.parse(String(d))); });
    return {ws, control, get text() { return text; }, opened: new Promise(r => ws.once('open', r))};
  };
  const marker = `pappai-term-${Date.now()}`;
  const s = open(user);
  await s.opened;
  s.ws.send(JSON.stringify({start: {rows: 24, cols: 80}}));
  s.ws.send(Buffer.from(`echo hi-$((1+1)); sh -c "sleep 30; echo ${marker}"\n`), {binary: true});
  await until(() => s.text.includes('hi-2'));
  const running = () => spawnSync('sh', ['-c', `ps -ef | grep ${marker} | grep -v grep`], {encoding: 'utf8'}).stdout.includes(marker);
  await until(running);
  assert.ok(running());
  s.ws.close();
  await until(() => !running());
  assert.ok(!running(), 'closing the socket ends the shell');
  const l = open(lease);
  await l.opened;
  l.ws.send(JSON.stringify({start: {rows: 24, cols: 80}}));
  await until(() => l.control.length > 0);
  assert.equal(l.control[0].error?.code, 'pappai.permission_denied', 'a lease without exec runs nothing');
});
