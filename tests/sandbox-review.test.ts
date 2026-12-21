import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Cgroups } from '../src/cgroups.ts';
import { loadConfig } from '../src/config.ts';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';
import { launch } from '../src/process.ts';
import { PassThrough } from 'node:stream';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const cgroup = process.env.PAPPAI_TEST_CGROUP === '1';

function world(limits?: object) {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-sr-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({origin: 'http://localhost:3000', paths: {data: dir, sockets: join(dir, 's'), tmp: join(dir, 't')}, ...(limits ? {limits} : {})}));
  const config = loadConfig(join(dir, 'c.json')).config;
  writeFileSync(join(dir, 'secret-db'), 'DBCONTENT');
  const ctx = createContext(openDatabase(join(dir, 'pappai.sqlite')), {config, cgroups: cgroup ? Cgroups.init('/sys/fs/cgroup', `pappai-test-${Date.now()}-${Math.random().toString(36).slice(2)}`) : null});
  const base = `/workspace/sr-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(join(base, 'data', 'sub', 'secrets'), {recursive: true});
  writeFileSync(join(base, 'data', 'sub', 'secrets', 'pw'), 'SECRETPW');
  const sub = base.slice('/workspace'.length);
  const app = ctx.tree.create('~', 'app', {name: 'a', permissions: null, files: {open: [], keys: {
    data: {origin: '~', key: 'workspace', path: sub + '/data', access: 'RW', exclude: ['/sub/secrets']},
  }}}).id;
  const out = new PassThrough();
  let text = '';
  out.on('data', d => { text += d; });
  const run = (argv: string[], extra: object = {}) => launch(ctx, {nodeId: app, owner: false}, argv, {stdio: {stdout: out, stderr: out}, ...extra});
  let n = 0;
  const conn = new Connection(ctx, {nodeId: app, owner: false}, l => replies.push(JSON.parse(l)), builtinOps);
  const replies: any[] = [];
  const req = async (method: string, params: unknown) => {
    const id = ++n;
    conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
    for (let i = 0; i < 400 && !replies.some(m => m.id === id); i++) await new Promise(r => setTimeout(r, 25));
    return replies.find(m => m.id === id);
  };
  return {dir, ctx, base, app, run, req, output: () => text};
}
const reason = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return e.code + ':' + (e.data?.reason ?? ''); } };

test('forwarding refuses symbolic links in the caller\'s view and in its /tmp', {skip: !linux}, async () => {
  const w = world();
  symlinkSync(w.dir, join(w.base, 'data', 'link'));
  assert.match(await reason(w.run(['true'], {forward: [{src: join(w.base, 'data', 'link'), dst: '/x', mode: 'ro'}]})), /permission_denied|unsafe_path/);
  const tmp = join(w.dir, 't', w.app);
  mkdirSync(tmp, {recursive: true});
  symlinkSync(join(w.dir, 'secret-db'), join(tmp, 'l'));
  assert.match(await reason(w.run(['cat', '/x'], {forward: [{src: '/tmp/l', dst: '/x', mode: 'ro'}]})), /permission_denied|unsafe_path/);
  assert.ok(!w.output().includes('DBCONTENT'));
});

test('a renamed parent of an exclusion does not expose it', {skip: !linux}, async () => {
  const w = world();
  await w.run(['sh', '-c', `mv ${w.base}/data/sub ${w.base}/data/sub2 2>&1; echo rc=$?`]);
  assert.ok(existsSync(join(w.base, 'data', 'sub', 'secrets', 'pw')), 'the sandbox cannot rename a pinned parent');
  assert.ok(w.output().includes('rc=') && !w.output().includes('rc=0'), w.output());
  assert.ok((await w.req('files.move', {from: `${w.base}/data/sub`, to: `${w.base}/data/moved`})).error);
  renameSync(join(w.base, 'data', 'sub'), join(w.base, 'data', 'sub3'));   // moved from outside the sandbox
  assert.match(await reason(w.run(['cat', `${w.base}/data/sub3/secrets/pw`])), /pappai.failed:exclude_(missing|changed)/);
  assert.ok(!w.output().includes('SECRETPW'));
});

test('a process does not start after its connection closed', {skip: !linux}, async () => {
  const w = world();
  const abort = new AbortController();
  abort.abort();
  const start = Date.now();
  await reason(w.run(['sleep', '3'], {signal: abort.signal}));
  assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
});

test('errors inside launch leave no sockets behind', {skip: !linux}, async () => {
  const w = world();
  assert.match(await reason(w.run(['a\0b'], {rpc: true})), /invalid_input/);
  assert.deepEqual(existsSync(join(w.dir, 's')) ? readdirSync(join(w.dir, 's')) : [], []);
});

test('negative read lengths are rejected', {skip: !linux}, async () => {
  const w = world();
  writeFileSync(join(w.base, 'data', 'big'), 'x'.repeat(2 * 1024 * 1024));
  assert.equal((await w.req('files.read', {path: `${w.base}/data/big`, length: -1})).error.code, 'pappai.invalid_input');
});

test('memory kills are reported and workspace defaults stay applied', {skip: !cgroup || !linux}, async () => {
  const w = world({memory: 900 * 1024 * 1024});
  w.ctx.cgroups!.apply(['~'], {memory: 900 * 1024 * 1024});
  w.ctx.tree.setLimits(w.app, {memory: 30 * 1024 * 1024});
  const r: any = await w.run(['sh', '-c', `x=$(head -c 104857600 /dev/zero | tr '\\0' a); echo survived`]);
  assert.equal(r.reason, 'memory');
  assert.equal(readFileSync(join(w.ctx.cgroups!.pathFor(['~']), 'memory.max'), 'utf8').trim(), String(900 * 1024 * 1024));
});

test('the tmp limit bounds a node\'s /tmp', {skip: !cgroup || !linux}, async () => {
  const w = world();
  w.ctx.tree.setLimits(w.app, {tmp: 1024 * 1024});
  await w.run(['sh', '-c', 'head -c 3000000 /dev/zero > /tmp/fill 2>&1; echo rc=$?']);
  assert.ok(!w.output().includes('rc=0'), w.output());
});

test('pappai files read returns whole files over 1 MiB', {skip: !linux}, async () => {
  const w = world();
  const {listenAdminSocket} = await import('../src/admin-socket.ts');
  const path = join(w.dir, 'admin', 'rpc.sock');
  const server = await listenAdminSocket(path, w.ctx);
  try {
    const file = join(w.dir, 'big.bin');
    writeFileSync(file, Buffer.alloc(3 * 1024 * 1024 + 17, 7));
    const size = await new Promise<number>(resolve => execFile('sh', ['-c', `python3 src/pappai --socket ${path} files read ${file} | wc -c`], (e, out) => resolve(Number(out.trim()))));
    assert.equal(size, 3 * 1024 * 1024 + 17);
  } finally { server.close(); }
});
