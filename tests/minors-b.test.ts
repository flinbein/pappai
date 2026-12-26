// Deferred review findings of the sandbox, process, limits, stream and APP runtime code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Cgroups } from '../src/cgroups.ts';
import { loadConfig } from '../src/config.ts';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';
import { launch } from '../src/process.ts';
import { StreamHub } from '../src/streams.ts';
import { resolveArgs, type Scope } from '../src/substitute.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const cgroup = process.env.PAPPAI_TEST_CGROUP === '1';
const fakeSocket = () => ({destroy() {}}) as unknown as Socket;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-mb-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({origin: 'http://localhost:3000', paths: {data: dir, sockets: join(dir, 's'), tmp: join(dir, 't')}}));
  const ctx = createContext(openDatabase(join(dir, 'pappai.sqlite')), {config: loadConfig(join(dir, 'c.json')).config,
    cgroups: cgroup && linux ? Cgroups.init('/sys/fs/cgroup', `pappai-test-${Date.now()}-${Math.random().toString(36).slice(2)}`) : null});
  const base = `/workspace/mb-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(join(base, 'data'), {recursive: true});
  const app = ctx.tree.create('~', 'app', {name: 'a', permissions: null, files: {open: [], keys: {
    data: {origin: '~', key: 'workspace', path: base.slice('/workspace'.length) + '/data', access: 'RW'},
  }}}).id;
  let text = '';
  // A fresh stream per process: a finished process ends the stream it was piped into.
  const run = (node: string, argv: string[], extra: object = {}) => {
    const out = new PassThrough();
    out.on('data', d => { text += d; });
    return launch(ctx, {nodeId: node, owner: false}, argv, {stdio: {stdout: out, stderr: out}, ...extra});
  };
  return {dir, ctx, base, app, run, output: () => text};
}
const failure = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return `${e.code}:${e.data?.reason ?? ''}:${e.message}`; } };

// 63: a stream key is bound to the identities of the request.
test('a stream is refused from another identity that knows the key', async () => {
  const hub = new StreamHub();
  const key = 'k'.repeat(20);
  const pending = hub.expect(key, ['A'], ['stdout'], 1000);
  assert.equal(hub.accept(fakeSocket(), {nodeId: 'B', owner: false}, {key, channel: 'stdout'}), false);
  assert.equal(hub.accept(fakeSocket(), {nodeId: 'A', owner: false}, {key, channel: 'stdout'}), true);
  assert.ok((await pending).has('stdout'));
});

// 71: an expectation ends with the request.
test('pending streams are dropped when the request ends', async () => {
  const hub = new StreamHub();
  const abort = new AbortController();
  const pending = hub.expect('x'.repeat(20), ['A'], ['stdin', 'stdout'], 60_000, abort.signal);
  let destroyed = false;
  hub.accept({destroy() { destroyed = true; }} as unknown as Socket, {nodeId: 'A', owner: false}, {key: 'x'.repeat(20), channel: 'stdin'});
  abort.abort();
  await assert.rejects(pending, (e: any) => e.code === 'pappai.cancelled');
  assert.equal(hub.pending, 0);
  assert.ok(destroyed, 'a connected stream is closed');

  const w = appWorld();
  const id = await w.app({handlers: {main: sh('true')}, features: {'x.go': method('main', {streams: {stdout: 'optional'}})}});
  const caller = w.open('~', true);
  caller.conn.receive(Buffer.from(JSON.stringify({id: 1, method: 'call', params: {node: id, method: 'x.go', input: {}, streamKey: 'y'.repeat(20), streams: ['stdout']}}) + '\n'));
  await wait(50);
  assert.equal(w.ctx.streams.pending, 1);
  caller.conn.close();
  await wait(20);
  assert.equal(w.ctx.streams.pending, 0, 'closing the connection drops the expectation');
  w.stopAll();
});

// 81: calls do not leave closures on a long connection.
test('finished calls release their close handlers', async () => {
  const w = appWorld();
  const id = await w.app({handlers: {main: sh('true')}, features: {'x.go': method('main')}});
  const before = w.owner.conn.closeHandlers;
  for (let i = 0; i < 5; i++) assert.equal((await w.owner.call(id, 'x.none')).error.code, 'pappai.not_found');
  assert.equal(w.owner.conn.closeHandlers, before);
  w.stopAll();
});

// 84: no existence oracle before the permission check.
test('call answers permission_denied before telling what the node is', async () => {
  const w = appWorld();
  const team = w.ctx.tree.create('~', 'team', {name: 't', permissions: null}).id;
  const caller = w.ctx.tree.create('~', 'app', {name: 'c', permissions: []}).id;
  const c = w.open(caller);
  assert.equal((await c.call(team, 'x.go')).error.code, 'pappai.permission_denied');
  assert.equal((await c.call('00000000-0000-0000-0000-000000000000', 'x.go')).error.code, 'pappai.permission_denied');
  assert.equal((await w.owner.call(team, 'x.go')).error.code, 'pappai.not_found');
});

// 82: templates take strings and numbers; $opt drops a group only for a missing value.
test('templates refuse booleans and $opt keeps type errors', () => {
  const scope: Scope = {input: {flag: true, obj: {a: 1}, text: 'hi'}};
  assert.throws(() => resolveArgs(['--x={{input.flag}}'], scope), (e: any) => e.data?.reason === 'substitution');
  assert.throws(() => resolveArgs([{$opt: ['--o', '{{input.obj}}']}], scope), (e: any) => e.data?.reason === 'substitution');
  assert.deepEqual(resolveArgs([{$opt: ['--m', '{{input.missing}}']}, {$opt: ['--t', '{{input.text}}']}], scope), ['--t', 'hi']);
});

// 65: the workspace takes its limits from the configuration file.
test('$.limits is not a workspace interface', async () => {
  const w = appWorld();
  assert.equal((await w.owner.call('~', '$.limits.get')).error.code, 'pappai.not_found');
  assert.equal((await w.owner.call('~', '$.limits.set', {limits: {memory: 1024 ** 3}})).error.code, 'pappai.not_found');
});

// 80, 106: the call data has terminal and createdBy; return null gives null.
test('call data carries terminal and createdBy, and return passes null through', {skip: !linux}, async t => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({
    handlers: {info: {run: {command: '/bin/sh', args: ['-c', 'printf %s "$1"', 'sh', {$: 'call', json: true}], stdout: 'json'}}, nil: sh('pappai return null')},
    features: {'x.info': method('info', {lease: true}), 'x.nil': method('nil')},
  });
  const plain = (await w.owner.call(id, 'x.info')).result;
  assert.equal(plain.terminal, null);
  assert.equal(plain.createdBy, null);
  const lender = w.ctx.tree.create('~', 'app', {name: 'l', permissions: null}).id;
  const c = w.open(lender);
  const lent = (await c.req('call', {node: id, method: 'x.info', input: {}, lease: {files: {open: []}}})).result;
  assert.ok(lent.lent);
  assert.deepEqual([lent.lease, lent.createdBy], [null, null], 'the lease given to the call is not the one the caller acts through');
  assert.equal(lent.from, lender);
  assert.equal((await w.owner.call(id, 'x.nil')).result, null);
});

// 83: only the process that received the call opens its streams.
test('a call stream is refused to other sockets of the same APP', {skip: !linux}, async t => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const HOLD = String.raw`
import json, socket, time
s = socket.socket(fileno=3)
f = s.makefile('rwb', buffering=0)
for line in f:
    m = json.loads(line)
    if 'id' not in m or m.get('method', '').startswith('$'):
        continue
    open('/tmp/callid', 'w').write(m['params']['call']['id'])
    time.sleep(1.5)
    f.write((json.dumps({'id': m['id'], 'result': {}}) + '\n').encode())
`;
  const id = await w.app({handlers: {live: {run: {command: '/usr/bin/python3', args: ['-c', HOLD]}, persistent: true}},
    features: {'x.live': method('live', {streams: {stdout: 'optional'}})}});
  const out = new PassThrough();
  const call = w.ctx.apps!.call(id, 'x.live', {}, {from: '~', stdio: {stdout: out}});
  const file = join(w.dir, 't', id, 'callid');
  for (let i = 0; i < 100 && !existsSync(file); i++) await wait(50);
  const callId = readFileSync(file, 'utf8');
  const stream = () => new PassThrough() as unknown as import('node:stream').Duplex;
  assert.equal((w.ctx.apps as any).acceptCallStream(stream(), {nodeId: id}, {call: callId, channel: 'stdout'}), false);
  assert.equal((w.ctx.apps as any).acceptCallStream(stream(), {nodeId: id, process: {onExit() {}}}, {call: callId, channel: 'stdout'}), false);
  await call;
});

// 85: stopping a process sends SIGINT first.
test('a stopped process gets SIGINT before SIGKILL', {skip: !linux}, async () => {
  const w = world();
  const abort = new AbortController();
  const p = w.run(w.app, ['sh', '-c', 'trap "echo got-int; exit 7" INT; echo ready; while :; do sleep 0.1; done'], {signal: abort.signal});
  for (let i = 0; i < 100 && !w.output().includes('ready'); i++) await wait(50);
  const start = Date.now();
  abort.abort();
  const r: any = await p;
  assert.ok(w.output().includes('got-int'), w.output());
  assert.equal(r.exitCode, 7);
  assert.ok(Date.now() - start < 5000);
});

// 64: no nested user namespaces.
test('a sandboxed process cannot create a user namespace', {skip: !linux}, async () => {
  const w = world();
  await w.run(w.app, ['python3', '-c', 'import os\ntry:\n os.unshare(os.CLONE_NEWUSER); print("created")\nexcept OSError as e: print("refused", e.errno)']);
  assert.match(w.output(), /refused 1/);
  assert.equal(spawnSync('true').status, 0);
});

// 67: a working directory the process cannot see is an error.
test('an inaccessible working directory fails the launch', {skip: !linux}, async () => {
  const w = world();
  assert.match(await failure(w.run(w.app, ['pwd'], {cwd: '/opt'})), /^pappai.permission_denied/);
  assert.match(await failure(w.run(w.app, ['pwd'], {cwd: 'rel'})), /^pappai.invalid_input/);
  await w.run(w.app, ['pwd'], {cwd: `${w.base}/data`});
  assert.ok(w.output().includes(`${w.base}/data`));
});

// 68: a forward destination inside a key leaves nothing on the host.
test('forward mount points inside a key are removed after the process', {skip: !linux}, async () => {
  const w = world();
  const src = join(w.dir, 'src.txt');
  writeFileSync(src, 'FWD');
  const dst = `${w.base}/data/new/dir/in.txt`;
  await w.run(w.app, ['cat', dst], {trustedForward: [{src, dst, mode: 'ro'}]});
  assert.ok(w.output().includes('FWD'), w.output());
  assert.equal(existsSync(`${w.base}/data/new`), false);
});

// 70: a TEAM has no /tmp of its own.
test('a TEAM process gets an empty /tmp that does not persist', {skip: !linux}, async () => {
  const w = world();
  const team = w.ctx.tree.create('~', 'team', {name: 't', permissions: null}).id;
  await w.run(team, ['sh', '-c', 'echo x > /tmp/f && echo wrote']);
  await w.run(team, ['sh', '-c', 'cat /tmp/f 2>/dev/null || echo absent']);
  assert.match(w.output(), /wrote\s+absent/);
  assert.equal(existsSync(join(w.dir, 't', team)), false);
  assert.match(await failure(w.run(team, ['true'], {forward: [{src: '/tmp/f', dst: '/x', mode: 'ro'}]})), /^pappai.permission_denied/);
});

// 66: limits apply live; a deleted node's group goes away.
test('limit changes reach the running group and deleted nodes lose theirs', {skip: !linux || !cgroup}, async () => {
  const w = world();
  const conn = new Connection(w.ctx, {nodeId: '~', owner: true}, l => replies.push(JSON.parse(l)), builtinOps);
  const replies: any[] = [];
  let n = 0;
  const call = async (node: string, m: string, input: unknown = {}) => {
    const id = ++n;
    conn.receive(Buffer.from(JSON.stringify({id, method: 'call', params: {node, method: m, input}}) + '\n'));
    for (let i = 0; i < 200 && !replies.some(r => r.id === id); i++) await wait(10);
    return replies.find(r => r.id === id);
  };
  const abort = new AbortController();
  const p = w.run(w.app, ['sleep', '30'], {signal: abort.signal});
  const dir = w.ctx.cgroups!.pathFor(['~', w.app]);
  for (let i = 0; i < 100 && !existsSync(dir); i++) await wait(50);
  await call(w.app, '$.limits.set', {limits: {memory: 64 * 1024 * 1024}});
  assert.equal(readFileSync(join(dir, 'memory.max'), 'utf8').trim(), String(64 * 1024 * 1024));
  abort.abort();
  await p;
  await call(w.app, '$.node.delete');
  assert.equal(existsSync(dir), false);
});
