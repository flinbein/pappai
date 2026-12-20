import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { validateManifest } from '../src/manifest.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ps = (marker: string) => spawnSync('sh', ['-c', `ps -ef | grep ${marker} | grep -v grep`], {encoding: 'utf8'}).stdout.includes(marker);

test('temporary files never follow links to the host and never outlive a failed launch', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const target = join(w.dir, 'pwned');
  const id = await w.app({
    handlers: {
      link: sh(`ln -sf ${target} /tmp/conf; ln -sf ${target}-dir /tmp/sub`),
      write: sh('cat /tmp/conf /tmp/sub/f; echo', {stdout: 'text', tempFiles: {'/tmp/conf': {content: 'owned {{input.x}}', mode: '0644'}, '/tmp/sub/f': {content: 'F'}}}),
      leak: sh('true', {tempFiles: {'/tmp/a': {content: '{{secret.t}}'}, '/tmp/b': {content: '{{secret.missing}}'}}}),
    },
    features: {'x.link': method('link'), 'x.write': method('write'), 'x.leak': method('leak')},
  });
  await w.owner.call(id, '$.secrets.set', {key: 't', value: 'S3CRET'});
  await w.owner.call(id, 'x.link');
  const r = await w.owner.call(id, 'x.write', {x: 'yes'});
  assert.equal(r.result, 'owned yesF\n');
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(target + '-dir'), false);
  assert.equal((await w.owner.call(id, 'x.leak')).error.data.reason, 'secret_missing');
  const tmp = join(w.dir, 't', id);
  assert.ok(!readdirSync(tmp).some(f => existsSync(join(tmp, f)) && !f.startsWith('.') && readFileSync(join(tmp, f), 'utf8').includes('S3CRET')));
});

test('environment secrets are not on any command line', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({handlers: {slow: sh('sleep 2', {env: {TOKEN: '{{secret.t}}'}})}, features: {'x.slow': method('slow')}});
  await w.owner.call(id, '$.secrets.set', {key: 't', value: 'CMDLINE-SECRET'});
  const pending = w.owner.call(id, 'x.slow');
  await sleep(800);
  const found = spawnSync('sh', ['-c', 'cat /proc/[0-9]*/cmdline 2>/dev/null | tr "\\0" " " | grep -c CMDLINE-SECR[E]T'], {encoding: 'utf8'}).stdout.trim();
  assert.equal(found, '0');
  await pending;
});

test('a secret path with spaces is still caught in args', () => {
  assert.throws(() => validateManifest({handlers: {h: {run: {command: '/bin/echo', args: [{$: ' secret.t'}]}}}, features: {}}), (e: any) => e.code === 'pappai.invalid_input');
});

test('handler subscriptions honour to, and stop ends event processes', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const src = await w.app({handlers: {}, features: {'s.e': {type: 'event', description: 'E.'}}});
  const other = w.ctx.tree.create('~', 'app', {name: 'other'}).id;
  const marker = `pappai-ev-${Date.now()}`;
  const listener = await w.app({
    handlers: {
      on: {...sh(`touch /tmp/ran; sleep 3; touch /tmp/finished; echo ${marker}`), subscriptions: {s: {node: src, events: 's.e'}}},
      check: sh('ls /tmp', {stdout: 'text'}),
    },
    features: {'x.check': method('check')},
  }, {permissions: [{node: true, events: true, methods: true}]});
  const pub = w.open(src);
  await pub.req('publish', {event: 's.e', data: {}, to: other});
  await sleep(1000);
  assert.ok(!(await w.owner.call(listener, 'x.check')).result.includes('ran'), 'to excludes the listener');
  await pub.req('publish', {event: 's.e', data: {}});
  await sleep(1000);
  assert.ok(ps(marker), 'the event process runs');
  await w.owner.call(listener, '$.lifecycle.stop');
  await sleep(800);
  assert.ok(!ps(marker), 'stop ends the event process');
});

const SERVER = String.raw`
import json, os, socket, sys
s = socket.socket(fileno=3)
f = s.makefile('rwb', buffering=0)
version = sys.argv[1]
for line in f:
    m = json.loads(line)
    if m.get('method') == 'x.close':
        f.close()
        s.close()
        import time; time.sleep(30)
    if 'id' in m and not m.get('method', '').startswith('$'):
        conf = open('/tmp/conf').read() if os.path.exists('/tmp/conf') else ''
        f.write((json.dumps({'id': m['id'], 'result': {'version': version, 'conf': conf, 'stdin': sys.stdin.read() if m['method'] == 'x.stdin' else ''}}) + '\n').encode())
`;
const persistent = (version: string, extra: object = {}) => ({run: {command: '/usr/bin/python3', args: ['-c', SERVER, version], ...extra}, persistent: true});

test('persistent handlers: reconfigure during start, closed channel, tempFiles and stdin', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const manifest = (v: string) => ({handlers: {srv: persistent(v, {tempFiles: {'/tmp/conf': {content: 'C-{{secret.k}}'}}, stdin: 'IN'})},
    features: {'x.v': method('srv'), 'x.close': method('srv', {timeoutMs: 20000}), 'x.stdin': method('srv')}});
  const id = await w.app(manifest('v1'));
  await w.owner.call(id, '$.secrets.set', {key: 'k', value: 'K'});
  void w.owner.call(id, 'x.v');
  await w.owner.call(id, '$.app.configure', {manifest: manifest('v2')});
  const r = (await w.owner.call(id, 'x.v')).result;
  assert.equal(r.version, 'v2');
  assert.equal(r.conf, 'C-K');
  assert.equal((await w.owner.call(id, 'x.stdin')).result.stdin, 'IN');
  const t0 = Date.now();
  assert.equal((await w.owner.call(id, 'x.close')).error.code, 'pappai.failed');
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});

test('a crashing persistent handler stops restarting', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({handlers: {srv: {run: {command: '/bin/sh', args: ['-c', 'exit 1']}, persistent: true}}, features: {'x.v': method('srv')}});
  for (let i = 0; i < 6; i++) await w.owner.call(id, 'x.v');
  assert.equal((await w.owner.call(id, '$.lifecycle.get')).result.status, 'error');
});

test('inheritEnv, restartRequired and pappai secret', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({
    handlers: {
      plain: {...sh('echo "[$HOME]"', {stdout: 'text'}), inheritEnv: false},
      set: sh('pappai secret set fresh VALUE > /dev/null && pappai secret list', {stdout: 'json'}),
      srv: persistent('v', {env: {T: '{{secret.k}}'}}),
    },
    features: {'x.plain': method('plain'), 'x.set': method('set'), 'x.v': method('srv')},
  });
  assert.equal((await w.owner.call(id, 'x.plain')).result, '[]\n');
  assert.ok((await w.owner.call(id, 'x.set')).result.secrets.some((s: any) => s.key === 'fresh'));
  await w.owner.call(id, '$.secrets.set', {key: 'k', value: 'old'});
  assert.ok((await w.owner.call(id, 'x.v')).result);
  assert.deepEqual((await w.owner.call(id, '$.secrets.set', {key: 'k', value: 'new'})).result, {restartRequired: true});
  assert.deepEqual((await w.owner.call(id, '$.secrets.set', {key: 'unused', value: 'x'})).result, {restartRequired: false});
});

test('deleting a running app stops its processes; broken inherited env blocks launches', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const marker = `pappai-del-${Date.now()}`;
  const id = await w.app({handlers: {srv: {run: {command: '/bin/sh', args: ['-c', `sleep 30; echo ${marker}`]}, persistent: true, autorun: true}}, features: {}});
  await sleep(800);
  assert.ok(ps(marker));
  await w.owner.call(id, '$.node.delete');
  await sleep(800);
  assert.ok(!ps(marker));
  const team = w.ctx.tree.create('~', 'team', {name: 'T', permissions: null, env: {vars: {HOME: [{$key: 'home'}]}}}).id;
  const child = w.ctx.tree.create(team, 'app', {name: 'c', permissions: null}).id;
  await w.owner.call(child, '$.app.configure', {manifest: {handlers: {h: sh('true')}, features: {'x.h': method('h')}}});
  await w.owner.call(child, '$.lifecycle.start');
  assert.equal((await w.owner.call(child, 'x.h')).error.data.reason, 'env');
});

test('pappai subscribe keeps running with stdin closed', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  const child = spawn('python3', ['src/pappai', '--socket', path, 'subscribe'], {stdio: ['ignore', 'pipe', 'pipe']});
  await sleep(1000);
  assert.equal(child.exitCode, null);
  child.kill();
  void execFile;
});
