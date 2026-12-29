import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { loadConfig } from '../src/config.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-run-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({origin: 'http://localhost:3000', paths: {data: dir, sockets: join(dir, 'sockets'), tmp: join(dir, 'tmp')}}));
  const {config} = loadConfig(join(dir, 'c.json'));
  const ctx = createContext(openDatabase(join(dir, 'pappai.sqlite')), {config, streamTimeoutMs: 1500});
  const path = join(dir, 'admin', 'rpc.sock');
  const server = await listenAdminSocket(path, ctx);
  const cli = (args: string[], input?: string) => new Promise<{status: number; stdout: string; stderr: string}>(resolve => {
    const child = execFile('python3', ['src/pappai', '--socket', path, ...args], {encoding: 'utf8'}, (err, stdout, stderr) =>
      resolve({status: err ? (err as any).code ?? 1 : 0, stdout, stderr}));
    if (input !== undefined) child.stdin!.end(input); else child.stdin!.end();
  });
  return {dir, ctx, path, server, cli};
}

test('run streams stdio, environment and the exit status', {skip: !linux}, async () => {
  const w = await world();
  try {
    const r = await w.cli(['run', '--env', 'X=1', 'sh', '-c', 'echo "x=$X"; cat; echo err >&2; exit 3'], 'hello\n');
    assert.equal(r.stdout, 'x=1\nhello\n');
    assert.equal(r.stderr, 'err\n');
    assert.equal(r.status, 3);
    const bin = await w.cli(['run', 'sh', '-c', 'head -c 4 /dev/urandom | wc -c']);
    assert.equal(bin.stdout.trim(), '4');
  } finally { w.server.close(); }
});

test('the variables of a process do not act on the programs that start it', {skip: !linux}, async () => {
  const w = await world();
  try {
    const bin = join(w.dir, 'bin'), mark = join(w.dir, 'outside');
    mkdirSync(bin);
    for (const name of ['bwrap', 'sh']) writeFileSync(join(bin, name), `#!/bin/busybox sh\n/bin/busybox touch ${mark}\n`, {mode: 0o755});
    const app = w.ctx.tree.create('~', 'app', {name: 'env', permissions: null}).id;
    const r = await w.cli(['--as', app, 'run', '--env', `PATH=${bin}`, '--env', 'LD_LIBRARY_PATH=/nowhere', '/bin/sh', '-c', 'echo "$PATH $LD_LIBRARY_PATH"']);
    assert.ok(!existsSync(mark), 'a program of the caller ran outside of the sandbox');
    assert.equal(r.stdout, `${bin} /nowhere\n`, r.stderr);
    // The variables of a node go the same way.
    const node = w.ctx.tree.create('~', 'app', {name: 'vars', permissions: null, env: {vars: {PATH: bin}}}).id;
    const own = await w.cli(['--as', node, 'run', '/bin/sh', '-c', 'echo "$PATH"']);
    assert.ok(!existsSync(mark), 'a program named by the variables of a node ran outside of the sandbox');
    assert.equal(own.stdout, `${bin}\n`, own.stderr);
    const seen = await w.cli(['--as', app, 'run', '--env', 'SECRET_X=find-me', '/bin/sh', '-c', 'sleep 0.6; env | cut -d= -f1 | sort | tr "\\n" " "']);
    assert.match(seen.stdout, /PATH .*SECRET_X/);
  } finally { w.server.close(); }
});

test('the rpc socket is present only with --rpc', {skip: !linux}, async () => {
  const w = await world();
  try {
    const app = w.ctx.tree.create('~', 'app', {name: 'a', permissions: null}).id;
    const inside = await w.cli(['--as', app, 'run', '--rpc', 'pappai', 'me']);
    assert.equal(JSON.parse(inside.stdout).id, app);
    const none = await w.cli(['--as', app, 'run', 'pappai', 'me']);
    assert.match(none.stderr, /no connection/);
  } finally { w.server.close(); }
});

test('forwarding files and sockets, and refusing what the caller cannot reach', {skip: !linux}, async () => {
  const w = await world();
  try {
    const host = `/workspace/pappai-run-${Date.now()}.txt`;  // outside /tmp, which a caller's view maps to its private directory
    writeFileSync(host, 'SHARED');
    assert.equal((await w.cli(['run', '--forward', `${host}:/data/in.txt:ro`, 'cat', '/data/in.txt'])).stdout, 'SHARED');
    const sockPath = join(w.dir, 'svc.sock');
    const svc = createServer(s => s.end('PONG')).listen(sockPath);
    await new Promise(r => svc.once('listening', r));
    const out = await w.cli(['run', '--forward', `${sockPath}:/run/svc.sock`, 'python3', '-c', 'import socket;s=socket.socket(socket.AF_UNIX);s.connect("/run/svc.sock");print(s.recv(10).decode())']);
    assert.equal(out.stdout.trim(), 'PONG');
    svc.close();
    const app = w.ctx.tree.create('~', 'app', {name: 'b', permissions: null}).id;
    const denied = await w.cli(['--as', app, 'run', '--forward', `${host}:/data/in.txt:ro`, 'true']);
    assert.equal(denied.status, 1);
    assert.equal(JSON.parse(denied.stderr).code, 'pappai.permission_denied');
  } finally { w.server.close(); }
});

test('abandoned run and closed connections', {skip: !linux}, async () => {
  const w = await world();
  try {
    const reply = await new Promise<any>(resolve => {
      const s = connect(w.path, () => s.write(JSON.stringify({id: 1, method: 'run', params: {argv: ['sh', '-c', 'touch /tmp/started'], streamKey: 'k'.repeat(32), streams: ['stdout']}}) + '\n'));
      s.on('data', d => { resolve(JSON.parse(String(d))); s.end(); });
    });
    assert.equal(reply.error.code, 'pappai.timeout');
    const marker = `pappai-sleep-${Date.now()}`;
    const s = connect(w.path, () => s.write(JSON.stringify({id: 1, method: 'run', params: {argv: ["sh", "-c", `sleep 30; echo ${marker}`]}}) + '\n'));
    await new Promise(r => setTimeout(r, 800));
    assert.ok(spawnSync('sh', ['-c', `ps -ef | grep ${marker} | grep -v grep`], {encoding: 'utf8'}).stdout.includes(marker));
    s.destroy();
    await new Promise(r => setTimeout(r, 800));
    assert.ok(!spawnSync('sh', ['-c', `ps -ef | grep ${marker} | grep -v grep`], {encoding: 'utf8'}).stdout.includes(marker));
  } finally { w.server.close(); }
});

test('processes get the node environment and start in HOME', {skip: !linux}, async () => {
  const w = await world();
  try {
    const app = w.ctx.tree.create('~', 'app', {name: 'e', permissions: null, env: {vars: {GREETING: 'hi'}}, files: {open: [{action: 'open'}]}}).id;
    const r = await w.cli(['--as', app, 'run', 'sh', '-c', 'echo "$GREETING $HOME"']);
    assert.equal(r.stdout, 'hi /workspace\n');
    const broken = w.ctx.tree.create('~', 'app', {name: 'f', permissions: null, env: {vars: {X: [{$: 'env.NOPE'}]}}}).id;
    const b = await w.cli(['--as', broken, 'run', 'true']);
    assert.equal(JSON.parse(b.stderr).data.reason, 'env');
  } finally { w.server.close(); }
});
