import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

const STREAMER = String.raw`
import json, socket
s = socket.socket(fileno=3)
f = s.makefile('rwb', buffering=0)
for line in f:
    m = json.loads(line)
    if 'id' not in m or m.get('method', '').startswith('$'):
        continue
    out = socket.socket(socket.AF_UNIX)
    out.connect('/run/pappai/rpc.sock')
    out.sendall((json.dumps({'stream': {'call': m['params']['call']['id'], 'channel': 'stdout'}}) + '\n').encode())
    out.sendall(b'PERSISTENT-' + json.dumps(m['params']['call']['streams']).encode())
    out.close()
    f.write((json.dumps({'id': m['id'], 'result': {'done': True}}) + '\n').encode())
`;

async function world(t: any) {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({
    handlers: {
      dump: sh('printf "bytes:"; cat'),
      need: sh('true'),
      live: {run: {command: '/usr/bin/python3', args: ['-c', STREAMER]}, persistent: true},
    },
    features: {
      'x.dump': method('dump', {streams: {stdin: 'optional', stdout: 'required'}}),
      'x.term': method('need', {streams: {terminal: 'required'}}),
      'x.live': method('live', {streams: {stdout: 'optional'}}),
    },
  });
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  return {w, id, path};
}

function rawCall(path: string, params: object, streams: Record<string, string | null>) {
  return new Promise<{reply: any; out: string}>(resolve => {
    const key = 'k'.repeat(24) + Math.random().toString(36).slice(2);
    const ctl = connect(path, () => ctl.write(JSON.stringify({id: 1, method: 'call', params: {...params, streamKey: key, streams: Object.keys(streams)}}) + '\n'));
    let out = '';
    for (const [channel, input] of Object.entries(streams)) {
      const s = connect(path, () => {
        s.write(JSON.stringify({stream: {key, channel}}) + '\n');
        if (channel === 'stdin') s.end(input ?? '');
      });
      if (channel === 'stdout') s.on('data', d => { out += d; });
    }
    ctl.on('data', d => { setTimeout(() => resolve({reply: JSON.parse(String(d)), out}), 100); ctl.end(); });
  });
}

test('per-call methods stream stdin and stdout', {skip: !linux}, async t => {
  const {id, path} = await world(t);
  const r = await rawCall(path, {node: id, method: 'x.dump', input: {}}, {stdin: 'IN', stdout: null});
  assert.deepEqual(r.reply.result, {});
  assert.equal(r.out, 'bytes:IN');
  const noStdin = await rawCall(path, {node: id, method: 'x.dump', input: {}}, {stdout: null});
  assert.equal(noStdin.out, 'bytes:');
  const missing = await rawCall(path, {node: id, method: 'x.dump', input: {}}, {});
  assert.equal(missing.reply.error.code, 'pappai.invalid_input');
  const term = await rawCall(path, {node: id, method: 'x.term', input: {}}, {});
  assert.equal(term.reply.error.code, 'pappai.terminal_required');
});

test('a persistent handler opens the caller\'s stdout', {skip: !linux}, async t => {
  const {id, path} = await world(t);
  const r = await rawCall(path, {node: id, method: 'x.live', input: {}}, {stdout: null});
  assert.deepEqual(r.reply.result, {done: true});
  assert.equal(r.out, 'PERSISTENT-{"stdout": true}');
});

test('pappai call connects declared streams; publish and subscribe', {skip: !linux}, async t => {
  const {w, id, path} = await world(t);
  const run = (args: string[], input = '') => new Promise<{code: number; stdout: string; stderr: string}>(resolve => {
    const c = execFile('python3', ['src/pappai', '--socket', path, ...args], (e, stdout, stderr) => resolve({code: e ? (e as any).code : 0, stdout, stderr}));
    c.stdin!.end(input);
  });
  const dumped = await run(['call', id, 'x.dump'], 'cli');
  assert.equal(dumped.stdout, 'bytes:cli');
  assert.equal(dumped.code, 0);
  assert.equal(dumped.stderr, '');
  // stdout carries the method's output, so a non-empty result goes to stderr instead of being dropped.
  const live = await run(['call', id, 'x.live']);
  assert.equal(live.stdout, 'PERSISTENT-{"stdout": true}');
  assert.deepEqual(JSON.parse(live.stderr), {done: true});
  assert.equal(live.code, 0);
  void w;
});

test('the version is checked against the manifest the call runs with, after the streams arrive', {skip: !linux}, async t => {
  const {w, id, path} = await world(t);
  const manifest = (version: string) => ({
    handlers: {dump: sh('printf "bytes:"; cat')},
    features: {'x.dump': method('dump', {version, streams: {stdout: 'required'}})},
  });
  assert.equal((await w.owner.call(id, '$.app.configure', {manifest: manifest('1')})).error, undefined);
  const key = 'k'.repeat(24) + Math.random().toString(36).slice(2);
  const ctl = connect(path, () => ctl.write(JSON.stringify({id: 1, method: 'call', params: {node: id, method: 'x.dump', input: {}, version: '1', streamKey: key, streams: ['stdout']}}) + '\n'));
  const reply = new Promise<any>(resolve => ctl.on('data', d => { resolve(JSON.parse(String(d))); ctl.end(); }));
  // While the call waits for its stream, the APP is configured with a newer version of the method.
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await w.owner.call(id, '$.app.configure', {manifest: manifest('2')})).error, undefined);
  const s = connect(path, () => s.write(JSON.stringify({stream: {key, channel: 'stdout'}}) + '\n'));
  s.on('error', () => {});
  const r = await reply;
  s.destroy();
  assert.equal(r.error?.code, 'pappai.version_mismatch');
  assert.equal(r.error?.data?.version, '2');
});

test('a refused call ends pappai call cleanly while its stdin is still open', {skip: !linux}, async t => {
  const {id, path} = await world(t);
  for (const method of ['x.missing', 'x.live']) {
    const c = spawn('python3', ['src/pappai', '--socket', path, 'call', id, method, '--stdin'], {stdio: ['pipe', 'pipe', 'pipe']});
    let stderr = '';
    c.stderr.on('data', d => { stderr += d; });
    const [code, signal] = await new Promise<[number | null, string | null]>(r => c.on('close', (...a) => r(a)));
    assert.equal(signal, null, stderr);
    assert.doesNotMatch(stderr, /Fatal Python error/);
    if (method === 'x.missing') { assert.equal(code, 1); assert.equal(JSON.parse(stderr).code, 'pappai.not_found'); }
  }
});

test('a call gives all of its output to a slow reader', {skip: !linux}, async t => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({handlers: {big: sh('head -c 1000000 /dev/zero | tr "\\0" a')}, features: {'x.big': method('big', {streams: {stdout: 'required'}})}});
  const path = join(w.dir, 'admin.sock'), server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  const key = 'k'.repeat(36);
  const reply = new Promise<any>(resolve => {
    const ctl = connect(path, () => ctl.write(JSON.stringify({id: 1, method: 'call', params: {node: id, method: 'x.big', input: {}, streamKey: key, streams: ['stdout']}}) + '\n'));
    ctl.on('data', d => { resolve(JSON.parse(String(d))); ctl.end(); });
  });
  const out = connect(path, () => out.write(JSON.stringify({stream: {key, channel: 'stdout'}}) + '\n'));
  out.pause();
  let size = 0;
  out.on('data', d => { size += d.length; out.pause(); setTimeout(() => out.resume(), 40); }).resume();
  await new Promise(r => out.once('end', r));
  assert.deepEqual([(await reply).result, size], [{}, 1_000_000]);
});
