import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const cli = (args: string[], stdin = '') => new Promise<{code: number | null; out: string; err: string}>(resolve => {
  const p = spawn('python3', ['src/pappai', ...args]);
  let out = '', err = '';
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
  p.on('close', code => resolve({code, out, err}));
  p.stdin.on('error', () => {});
  p.stdin.end(stdin);
});
const lines = (out: string) => out.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const rpc = (...messages: [string, object?][]) => messages.map(([method, params], i) => JSON.stringify({jsonrpc: '2.0', id: i + 1, method, params: params ?? {}}) + '\n').join('');

// The administrator socket enters a lease of USER `lessor` with rpc and processes.
async function world(t: {after(fn: () => void): void}) {
  const w = appWorld();
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => { server.close(); w.stopAll(); });
  const app = await w.app({handlers: {tag: sh('printf %s "$T"', {stdout: 'text', env: {T: '{{call.tag.session}}'}})}, features: {'x.tag': method('tag')}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}, {node: app, methods: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true, exec: true, files: {open: []}})).result.id as string;
  return {...w, app, lessor, holder, lease, as: ['--socket', path, '--as', lease], socket: ['--socket', path]};
}

test('processes of a lease inherit the tag of the holder and cannot change it', {skip: !linux}, async t => {
  const w = await world(t);
  const tag = ['--tag', 'session=s1'];
  assert.equal(JSON.parse((await cli([...w.as, ...tag, 'call', w.app, 'x.tag'])).out), 's1');
  const inner = await cli([...w.as, ...tag, 'run', '--rpc', 'pappai', 'call', w.app, 'x.tag']);
  assert.equal(JSON.parse(inner.out || 'null'), 's1', inner.err);
  const nested = await cli([...w.as, ...tag, 'run', '--rpc', 'pappai', 'run', '--rpc', 'pappai', 'me']);
  assert.deepEqual(JSON.parse(nested.out || 'null')?.tag, {session: 's1'}, nested.err);
  const change = await cli([...w.as, ...tag, 'run', '--rpc', 'pappai', '--as', w.lease, '--tag', 'session=s2', 'me']);
  assert.equal(change.code, 1);
  assert.match(change.err, /cannot switch again/);
});

test('--tag needs --as and NAME=VALUE', {skip: !linux}, async t => {
  const w = await world(t);
  for (const args of [[...w.socket, '--tag', 's=1', 'me'], [...w.as, '--tag', 'novalue', 'me'], [...w.as, '--tag']]) assert.equal((await cli(args)).code, 2, args.join(' '));
  assert.match((await cli([...w.socket, '--as', w.holder, '--tag', 's=1', 'me'])).err, /A tag applies to a lease/);
});

test('pappai mcp works under a tag and offers only the tools asked for', {skip: !linux}, async t => {
  const w = await world(t);
  const r = lines((await cli([...w.as, '--tag', 'session=s1', 'mcp', '--tools', 'pappai_me,pappai_help'],
    rpc(['initialize'], ['tools/list'], ['tools/call', {name: 'pappai_me', arguments: {}}], ['tools/call', {name: 'pappai_exec', arguments: {argv: ['true']}}]))).out);
  assert.deepEqual(r[1].result.tools.map((x: any) => x.name), ['pappai_me', 'pappai_help']);
  assert.deepEqual(JSON.parse(r[2].result.content[0].text).tag, {session: 's1'});
  assert.equal(r[3].result.isError, true);
  assert.equal(JSON.parse(r[3].result.content[0].text).message, 'The tool is not enabled');
});

test('pappai mcp answers initialize with the reason it cannot start', {skip: !linux}, async t => {
  const w = await world(t);
  const first = async (args: string[]) => lines((await cli(args, rpc(['initialize'], ['tools/list']))).out);
  const unknown = await first([...w.as, 'mcp', '--tools', 'nope']);
  assert.equal(unknown.length, 1);
  assert.deepEqual([unknown[0].id, unknown[0].error.message, unknown[0].error.data.code], [1, 'Unknown tool: nope', 'pappai.invalid_input']);
  assert.match((await first([...w.socket, '--as', 'missing', 'mcp']))[0].error.message, /No node missing/);
  assert.equal((await cli([...w.as, 'mcp', '--tools'])).code, 2);
});

test('a run answers as soon as its output is taken', {skip: !linux}, async t => {
  const w = await world(t);
  const timed = async (...args: string[]) => { const start = Date.now(), r = await cli([...w.as, 'run', ...args]); return {...r, ms: Date.now() - start}; };
  const small = await timed('echo', 'x');
  assert.deepEqual([small.code, small.out], [0, 'x\n'], small.err);
  assert.ok(small.ms < 1500, `${small.ms} ms`);
  // Everything arrives, also when it does not fit into the buffers of the sockets.
  const large = await timed('sh', '-c', 'head -c 5000000 /dev/zero | tr "\\0" a; echo end >&2');
  assert.deepEqual([large.code, large.out.length, large.err], [0, 5_000_000, 'end\n']);
  assert.ok(large.ms < 1900, `${large.ms} ms`);
});
