import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const cli = (args: string[], stdin = '') => new Promise<{code: number; out: string; err: string}>(resolve => {
  const p = execFile('python3', ['src/pappai', ...args], (e, out, err) => resolve({code: e ? (e as any).code ?? 1 : 0, out, err}));
  p.stdin!.end(stdin);
});

test('pappai call --read lends a file for the duration of the call', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  const reader = await w.app({handlers: {read: sh('pappai --as "$LEASE" files read /tmp/in.txt', {stdout: 'text', env: {LEASE: '{{call.lease}}'}})},
    features: {'x.read': method('read')}});
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: reader, methods: true}]}).id;
  const tmp = join(w.dir, 't', user);
  mkdirSync(tmp, {recursive: true});
  writeFileSync(join(tmp, 'in.txt'), 'LENT');
  const r = await cli(['--socket', path, '--as', user, 'call', reader, 'x.read', '--read', '/tmp/in.txt']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out || 'null'), 'LENT', r.err + r.out);
  assert.deepEqual(w.ctx.leases.ofLessor(user), [], 'the lease ends with the call');
  const rpc = await cli(['--socket', path, '--as', user, 'call', reader, 'x.read', '--lease', '{"rpc": true}']);
  assert.equal(JSON.parse(rpc.err).code, 'pappai.permission_denied', 'rpc needs the lend permit');
  const plain = await cli(['--socket', path, '--as', user, 'call', reader, 'x.read']);
  assert.notEqual(plain.code, 0, 'without the lease the handler cannot read the file');
});

test('no ephemeral lease through a lease', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const target = await w.app({handlers: {ok: sh('true')}, features: {'x.ok': method('ok')}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}, {node: target, methods: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true})).result.id;
  const H = w.open(holder);
  await H.req('as', {node: lease});
  assert.deepEqual((await H.req('call', {node: target, method: 'x.ok', input: {}})).result, {});
  assert.equal((await H.req('call', {node: target, method: 'x.ok', input: {}, lease: {files: true}})).error.code, 'pappai.permission_denied');
});
