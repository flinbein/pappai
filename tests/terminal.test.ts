import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test, { type TestContext } from 'node:test';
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

// Opens web terminals of a signed-in account; text is what the terminal shows, control its text frames.
async function webTerminal(t: TestContext, w: ReturnType<typeof appWorld>, cookie: string) {
  const server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (as: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws/terminal?as=${as}`, {headers: {origin: ORIGIN, cookie}});
    t.after(() => ws.terminate());
    let text = '';
    const control: any[] = [];
    ws.on('message', (d, binary) => { if (binary) text += d; else control.push(JSON.parse(String(d))); });
    return {ws, control, get text() { return text; }, opened: new Promise(r => ws.once('open', r))};
  };
}

test('the web terminal runs a shell as the chosen identity and ends with the socket', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'L', account: acc.id, permissions: [{node: user, lease: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [user], files: true})).result.id;
  const cookie = `pappai_session=${createSession(w.ctx, acc.id)}`;
  const open = await webTerminal(t, w, cookie);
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

// A USER with its own /tmp and variables, and a terminal started with the given frame.
async function shellWorld(t: TestContext) {
  const w = appWorld(); t.after(() => w.stopAll());
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id}).id;
  const open = await webTerminal(t, w, `pappai_session=${createSession(w.ctx, acc.id)}`);
  return {
    tmp: w.ctx.tmp.dir(user),
    env: async (vars: Record<string, string>) => assert.equal((await w.owner.call(user, '$.env.set', {env: {inherit: true, vars}})).error, undefined),
    start: async (start: object = {}) => {
      const s = open(user);
      await s.opened;
      s.ws.send(JSON.stringify({start: {rows: 24, cols: 200, ...start}}));
      return {...s, get text() { return s.text; }, type: (text: string) => s.ws.send(Buffer.from(text), {binary: true})};
    },
  };
}

test('the web terminal starts $SHELL without flags and keeps PATH', {skip: !linux}, async t => {
  const w = await shellWorld(t);
  writeFileSync(join(w.tmp, 'shell'), '#!/bin/sh\necho "custom:$#:$PATH"\n', {mode: 0o755});
  await w.env({SHELL: '/tmp/shell', PATH: '/usr/bin:/bin:/opt/extra'});
  const s = await w.start();
  await until(() => s.control.length > 0);
  assert.match(s.text, /custom:0:\/usr\/bin:\/bin:\/opt\/extra/);
  await w.env({PATH: '/usr/bin:/bin:/opt/extra'});
  const plain = await w.start();
  plain.type('echo "[$PATH]"\n');
  await until(() => plain.text.includes('[/usr'));
  assert.match(plain.text, /\[\/usr\/bin:\/bin:\/opt\/extra\]/, 'no login shell replaces PATH');
});

test('a $SHELL that cannot start falls back to /bin/sh with a warning', {skip: !linux}, async t => {
  const w = await shellWorld(t);
  writeFileSync(join(w.tmp, 'plain'), 'text', {mode: 0o644});
  for (const shell of ['/no/such', '/tmp', '/tmp/plain', '']) {
    await w.env({SHELL: shell});
    const s = await w.start();
    s.type('echo hi-$((1+1)) $SHELL\n');
    await until(() => s.text.includes('hi-2'));
    if (shell) {
      assert.match(s.text, /pappai: cannot run \$SHELL \(.+\): .+; starting \/bin\/sh/, shell);
      assert.match(s.text, /hi-2 \/bin\/sh/, shell);
    } else assert.doesNotMatch(s.text, /cannot run/);
    s.ws.close();
  }
});

test('the web terminal starts in any folder that its sandbox shows', {skip: !linux}, async t => {
  const w = await shellWorld(t);
  mkdirSync(join(w.tmp, 'a b'));
  const s = await w.start({cwd: '/tmp/a b'});
  s.type('echo "[$(pwd)]"\n');
  await until(() => s.text.includes('[/tmp'));
  assert.match(s.text, /\[\/tmp\/a b\]/);
  // Folders without a file key: the system ones, and the root.
  for (const cwd of ['/', '/usr/bin']) {
    const system = await w.start({cwd});
    system.type('echo "[$(pwd)]"\n');
    await until(() => system.text.includes(`[${cwd}]`));
    assert.ok(system.text.includes(`[${cwd}]`), cwd);
  }
  const missing = await w.start({cwd: '/root'});
  await until(() => missing.control.length > 0);
  assert.match(missing.text, /pappai: cannot open \/root: /);
  assert.equal(missing.control[0].exit?.exitCode, 1);
  for (const cwd of ['tmp', '/tmp/\0', 5]) {
    const invalid = await w.start({cwd});
    await until(() => invalid.control.length > 0);
    assert.equal(invalid.control[0].error?.code, 'pappai.invalid_input');
  }
});

test('an explicit argv has no fallback', {skip: !linux}, async t => {
  const w = await shellWorld(t);
  const s = await w.start({argv: ['/no/such']});
  await until(() => s.control.length > 0);
  assert.equal(s.control[0].exit?.exitCode, 127);
});
