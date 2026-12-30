// Terminals of the panel that outlive their socket (src/web-terminals.ts).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import WebSocket from 'ws';
import { createAccount } from '../src/accounts.ts';
import { createSession, endSession, sessionOf } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { attachWebSockets } from '../src/web-socket.ts';
import type { KeepLimits } from '../src/web-terminals.ts';
import { appWorld } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const skip = process.env.PAPPAI_TEST_BWRAP !== '1';
const ORIGIN = 'http://localhost:3000';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (f: () => boolean, what: string, ms = 5000) => {
  for (let i = 0; i < ms / 20; i++) { if (f()) return; await sleep(20); }
  assert.fail('Timed out: ' + what);
};
const running = (marker: string) => spawnSync('sh', ['-c', `ps -ef | grep ${marker} | grep -v grep`], {encoding: 'utf8'}).stdout.includes(marker);

async function world(t: TestContext, limits: Partial<KeepLimits> = {}) {
  const w = appWorld(); t.after(() => w.stopAll());
  w.ctx.webCheckMs = 50;
  w.ctx.keepTerminals = limits;
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id}).id;
  const signIn = () => `pappai_session=${createSession(w.ctx, acc.id)}`;
  const cookie = signIn();
  // Kept terminals of a failed test would keep the test process alive.
  t.after(() => { w.ctx.db.prepare('DELETE FROM sessions').run(); });
  const server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function socket(first: object, as = user, jar = cookie) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws/terminal?as=${as}`, {headers: {origin: ORIGIN, cookie: jar}});
    t.after(() => ws.terminate());
    const s = {ws, text: '', control: [] as any[], received: 0, closed: false,
      type: (text: string) => ws.send(Buffer.from(text), {binary: true}), send: (m: object) => ws.send(JSON.stringify(m))};
    ws.on('message', (d, binary) => {
      if (binary) { s.text += d; s.received += (d as Buffer).length; return; }
      const m = JSON.parse(String(d));
      s.control.push(m);
      if (!m.attached) s.received++;
    });
    ws.on('close', () => { s.closed = true; });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    s.send(first);
    return s;
  }
  // A shell whose process list entry holds the ID, so that its end can be seen.
  async function start(as = user, jar = cookie) {
    const id = randomUUID();
    const s = await socket({start: {rows: 24, cols: 200, keep: id, argv: ['sh', '-c', `echo ready; while read x; do eval "$x"; done; : ${id}`]}}, as, jar);
    await until(() => s.text.includes('ready'), 'the shell starts');
    return Object.assign(s, {id});
  }
  const attach = (s: {id: string; received: number}, as = user, jar = cookie) => socket({attach: {id: s.id, received: s.received}}, as, jar);
  return {...w, acc, user, cookie, signIn, socket, start, attach};
}

test('a kept terminal goes on without its socket and gives the missed output once', {skip}, async t => {
  const w = await world(t);
  const a = await w.start();
  a.type('sleep 0.3; echo missed-$((1+1))\n');
  a.ws.terminate();
  await sleep(600);
  const b = await w.attach(a);
  await until(() => b.text.includes('missed-2'), 'the missed output');
  assert.deepEqual(b.control[0], {attached: {from: a.received}});
  assert.doesNotMatch(b.text, /ready/);
  b.type('echo more-$((2+2))\n');
  await until(() => b.text.includes('more-4'), 'input works again');
  b.send({resize: {rows: 40, cols: 120}});
  b.type('stty size\n');
  await until(() => b.text.includes('40 120'), 'resize works again');
});

test('a new socket takes over from one that is dead without the controller knowing it', {skip}, async t => {
  const w = await world(t);
  const a = await w.start();
  const b = await w.attach({...a, received: 0});
  await until(() => a.closed && b.text.includes('ready'), 'the takeover');
  await sleep(100);
  b.type('echo here-$((1+1))\n');
  await until(() => b.text.includes('here-2'), 'the end of the old socket changes nothing');
});

test('a program that ended without a socket tells how', {skip}, async t => {
  const w = await world(t);
  const a = await w.start();
  a.type('sleep 0.2; exit 3\n');
  a.ws.terminate();
  await until(() => !running(a.id), 'the program ends');
  const b = await w.attach(a);
  await until(() => b.control.some(m => m.exit), 'the exit');
  assert.equal(b.control.at(-1).exit.exitCode, 3);
  // Without a confirmation the answer may have been lost, so the next socket gets it too.
  b.ws.terminate();
  const c = await w.attach(a);
  await until(() => c.control.some(m => m.exit), 'the exit again');
  c.send({end: true});
  await until(() => c.closed, 'the socket closes');
  assert.equal(w.ctx.webTerminals!.size, 0);
});

test('a finished terminal is forgotten once the panel confirms it, and kept without that', {skip}, async t => {
  const w = await world(t, {ackMs: 200, ms: 600});
  const a = await w.start(), b = await w.start();
  for (const s of [a, b]) s.type('exit\n');
  await until(() => [a, b].every(s => s.control.some(m => m.exit)), 'both exits');
  a.send({end: true});
  await until(() => a.closed && b.closed, 'both sockets close');
  assert.deepEqual([...w.ctx.webTerminals!.keys()], [b.id]);
  await until(() => w.ctx.webTerminals!.size === 0, 'the time limit');
});

test('an upload asked for without a socket waits for the browser that comes back', {skip}, async t => {
  const w = await world(t);
  const a = await w.start();
  a.type('sleep 0.3; pappai upload --prompt "Pick one" /tmp/up.txt; echo status-$?\n');
  a.ws.terminate();
  await sleep(1500);
  const b = await w.attach(a);
  await until(() => b.control.some(m => m.transfer), 'the request');
  const {transfer} = b.control.find(m => m.transfer);
  assert.equal(transfer.prompt, 'Pick one');
  assert.doesNotMatch(b.text, /status-\d/);
  b.send({transferCancel: {id: transfer.id}});
  await until(() => /status-[1-9]/.test(b.text), 'the end of the command');
});

test('a long output keeps its end and says where it goes on', {skip}, async t => {
  const w = await world(t, {logBytes: 20_000});
  const a = await w.start();
  a.type('sleep 0.2; seq 1 20000; echo last\n');
  a.ws.terminate();
  await sleep(1000);
  const b = await w.attach(a);
  await until(() => b.text.includes('last'), 'the end of the output');
  assert.ok(b.control[0].attached.from > a.received);
  assert.ok(b.text.length <= 20_000);
});

test('{"end": true} and the time limit end a kept terminal; without keep the socket does', {skip}, async t => {
  const w = await world(t, {ms: 300});
  const a = await w.start();
  a.send({end: true});
  await until(() => !running(a.id), 'end');
  const b = await w.start();
  b.ws.terminate();
  await sleep(100);
  assert.ok(running(b.id));
  await until(() => !running(b.id), 'the time limit');
  const late = await w.attach(b);
  await until(() => late.closed, 'the answer');
  assert.equal(late.control[0].error.code, 'pappai.not_found');
  const marker = randomUUID();
  const plain = await w.socket({start: {rows: 24, cols: 80, argv: ['sh', '-c', `echo ready; sleep 60; : ${marker}`]}});
  await until(() => plain.text.includes('ready'), 'start');
  plain.ws.terminate();
  await until(() => !running(marker), 'the end without keep');
});

// Each case with a socket and without one.
const ends: Record<string, (w: Awaited<ReturnType<typeof world>>) => unknown> = {
  'signing out': w => endSession(w.ctx, sessionOf(w.ctx, w.cookie)!.hash),
  'ending the session from another one': async w => {
    const c = w.open('~', true);
    Object.assign(c.conn.identity, {account: w.acc.id});
    const {result} = await c.req('account.sessions.list', {});
    assert.deepEqual((await c.req('account.sessions.end', {id: result.sessions[0].id})).error, undefined);
  },
  'stopping the USER': async w => assert.equal((await w.owner.call(w.user, '$.lifecycle.stop')).error, undefined),
  'deleting the USER': async w => assert.equal((await w.owner.call(w.user, '$.node.delete')).error, undefined),
  'revoking the account': async w => assert.equal((await w.owner.call('~', '$.accounts.revoke', {account: w.acc.id})).error, undefined),
};
for (const [name, end] of Object.entries(ends)) test(`${name} ends terminals with and without a socket`, {skip}, async t => {
  const w = await world(t);
  const attached = await w.start(), detached = await w.start();
  detached.ws.terminate();
  await sleep(100);
  assert.ok(running(attached.id) && running(detached.id));
  await end(w);
  await until(() => !running(attached.id), 'the terminal with a socket');
  await until(() => !running(detached.id), 'the terminal without a socket');
  assert.equal(w.ctx.webTerminals!.size, 0);
});

test('another session or identity cannot attach', {skip}, async t => {
  const w = await world(t);
  const second = w.ctx.tree.create('~', 'user', {name: 'Second', account: w.acc.id}).id;
  const a = await w.start();
  for (const [as, jar] of [[w.user, w.signIn()], [second, w.cookie]]) {
    const b = await w.attach(a, as, jar);
    await until(() => b.closed, 'the refusal');
    assert.equal(b.control[0].error.code, 'pappai.not_found');
  }
  a.type('echo mine-$((1+1))\n');
  await until(() => a.text.includes('mine-2'), 'the terminal stays with its socket');
});

test('too many terminals without a socket: finished ones go first, then the least recently used', {skip}, async t => {
  const w = await world(t, {max: 2, graceMs: 300});
  const [a, b, c, d] = [await w.start(), await w.start(), await w.start(), await w.start()];
  d.type('exit\n');
  await until(() => d.control.some(m => m.exit), 'the finished one');
  d.ws.terminate();
  a.type('echo used\n');   // a is the oldest, but used last
  await until(() => a.text.includes('used'), 'input');
  for (const s of [a, b, c]) s.ws.terminate();
  await sleep(100);
  assert.ok([a, b, c].every(s => running(s.id)), 'a short interruption ends none');
  await until(() => !running(b.id), 'the least recently used one');
  await sleep(300);
  assert.ok(running(a.id) && running(c.id));
  assert.deepEqual([...w.ctx.webTerminals!.keys()].sort(), [a.id, c.id].sort());
});
