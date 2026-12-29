import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket from 'ws';
import { createAccount } from '../src/accounts.ts';
import { createSession } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { McpSession } from '../src/mcp.ts';
import { isFileName } from '../src/transfers.ts';
import { attachWebSockets } from '../src/web-socket.ts';
import { appWorld, method } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const ORIGIN = 'http://localhost:3000';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test('names of transferred files', () => {
  for (const ok of ['a.txt', 'с пробелом', '...', '-rf', '.env']) assert.ok(isFileName(ok), ok);
  for (const bad of ['', '.', '..', 'a/b', '../a', 'a\\b', 'a\nb', 'a\x1b[2J', '\ud800', 'x'.repeat(256), 5, undefined]) assert.ok(!isFileName(bad), String(bad));
});

// A web terminal of a signed-in USER and the browser's part in its transfers.
// asApp: the terminal is a method of an APP that the panel calls, with a shell in the APP's sandbox.
async function terminal(t: TestContext, {asApp = false, transfers = true, lend = false} = {}) {
  const w = appWorld(); t.after(() => w.stopAll());
  const acc = createAccount(w.ctx, 'ana@example.test', false, null);
  const user = w.ctx.tree.create('~', 'user', {name: 'Ana', account: acc.id, permissions: [{node: '~/**', methods: true, lease: true}]}).id;
  const codex = () => w.app({handlers: {main: {run: {command: '/bin/sh', cwd: '/tmp'}}}, features: {term: method('main', {streams: {terminal: 'required'}, ...(lend ? {lease: 'optional'} : {})})}}, {name: 'codex'});
  const cookie = `pappai_session=${createSession(w.ctx, acc.id)}`;
  const server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const socket = (path: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}?as=${user}`, {headers: {origin: ORIGIN, cookie}});
    ws.on('error', () => {});
    t.after(() => ws.terminate());
    return ws;
  };
  const app = asApp ? await codex() : undefined;
  const ws = socket(asApp ? '/api/ws/web' : '/api/ws/terminal');
  let text = '';
  const frames: any[] = [];
  ws.on('message', (d, binary) => { if (binary) { text += d; return; }
    const m = JSON.parse(String(d));
    if (!asApp) frames.push(m);
    else if (m.method === 'terminal.transfer') { assert.equal(m.params.request, 1); frames.push(m.params); }
    else if (m.id === 1) frames.push({exit: m});
  });
  await new Promise(r => ws.once('open', r));
  let keys = ws;
  if (app) {
    const streamKey = randomBytes(16).toString('hex');
    ws.send(JSON.stringify({id: 1, method: 'call', params: {node: app, method: 'term', streamKey, streams: ['terminal'], terminal: {rows: 24, cols: 200}, ...(transfers ? {transfers} : {}), ...(lend ? {lease: {exec: true, files: true, rpc: true}} : {})}}));
    await sleep(100);
    keys = socket('/api/ws/web');
    keys.on('message', d => { text += d; });
    await new Promise(r => keys.once('open', r));
    keys.send(JSON.stringify({stream: {key: streamKey, channel: 'terminal'}}));
  } else ws.send(JSON.stringify({start: {rows: 24, cols: 200, cwd: '/tmp'}}));
  let commands = 0, asked = 0;
  const type = (s: string) => keys.send(Buffer.from(s), {binary: true});
  const wait = async <T>(f: () => T | undefined | false, what: string): Promise<T> => {
    for (let i = 0; i < 500; i++) { const v = f(); if (v) return v; await sleep(20); }
    throw new Error(`no ${what}; the terminal shows: ${text.slice(-600)}`);
  };
  return {
    w, user, codex, app, socket, tmp: w.ctx.tmp.dir(app ?? user), ws, frames, type, wait, get text() { return text; },
    // Types a command; done() gives its exit status and what it printed.
    run(command: string) {
      const n = ++commands, from = text.length;
      type(`${command}; echo "end$((${n}+1000))=$?"\n`);
      return {done: async () => {
        const m = await wait(() => text.slice(from).match(new RegExp(`end${n + 1000}=(\\d+)`)), `end of ${command}`);
        return {status: Number(m![1]), text: text.slice(from, from + m!.index!)};
      }};
    },
    asked: async () => { const f = await wait(() => frames.filter(f => f.transfer)[asked], 'request'); asked++; return f.transfer; },
    answer: (frame: object) => ws.send(JSON.stringify(app ? {id: 2, method: 'terminal.transfer.answer', params: {request: 1, ...frame}} : frame)),
    get: (id: string, headers: Record<string, string> = {cookie}) => fetch(`http://127.0.0.1:${port}/api/transfers/${id}`, {headers}),
    // Answers an upload with files and sends each when it is asked for; cut drops the end of the content.
    async give(id: string, files: Record<string, string | Buffer>, cut = 0) {
      const list = Object.entries(files);
      this.answer({transferFiles: {id, files: list.map(([name, c]) => ({name, size: Buffer.byteLength(c as string)}))}});
      for (const [i, [, content]] of list.entries()) {
        const f = await wait(() => frames.find(f => f.transferSend?.id === id && f.transferSend.index === i), `turn of file ${i}`);
        const s = socket('/api/ws/web');
        await new Promise(r => s.once('open', r));
        s.send(JSON.stringify({stream: {key: f.transferSend.key, channel: 'browser'}}));
        const data = Buffer.from(content as string);
        s.send(data.subarray(0, data.length - cut), {binary: true});
        s.close();
      }
    },
  };
}

test('download sends a file and stdin to the browser', {skip: !linux}, async t => {
  const s = await terminal(t);
  const big = randomBytes(3_000_000);
  writeFileSync(join(s.tmp, 'отчёт 1.bin'), big);
  const file = s.run('download "отчёт 1.bin"');
  const asked = await s.asked();
  assert.deepEqual({...asked, id: 0}, {id: 0, kind: 'download', name: 'отчёт 1.bin', size: big.length});
  assert.equal((await s.get(asked.id, {})).status, 404, 'without a session');
  const other = createAccount(s.w.ctx, 'eve@example.test', false, null);
  assert.equal((await s.get(asked.id, {cookie: `pappai_session=${createSession(s.w.ctx, other.id)}`})).status, 404, 'another account');
  const res = await s.get(asked.id);
  assert.equal(res.headers.get('content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('отчёт 1.bin')}`);
  assert.equal(res.headers.get('content-length'), String(big.length));
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(big));
  assert.equal((await file.done()).status, 0);
  assert.equal((await s.get(asked.id)).status, 404, 'once');
  assert.ok(s.frames.some(f => f.transferEnd?.id === asked.id));

  for (const [command, name, content] of [
    ['printf "a\\nb" | download', /^terminal-\d{4}-\d\d-\d\d-\d{6}\.txt$/, 'a\nb'],
    ['printf "a\\000b" | download', /\.bin$/, 'a\0b'],
    [': | download --name empty.log', /^empty\.log$/, ''],
    ['download /proc/sys/kernel/ostype', /^ostype$/, 'Linux\n'],
    ['pappai download --name x.txt -- /proc/sys/kernel/ostype', /^x\.txt$/, 'Linux\n'],
  ] as const) {
    const r = s.run(command), a = await s.asked();
    assert.match(a.name, name, command);
    assert.equal(a.size, undefined);
    assert.equal(await (await s.get(a.id)).text(), content, command);
    assert.equal((await r.done()).status, 0, command);
  }
});

test('download says why it fails', {skip: !linux}, async t => {
  const s = await terminal(t);
  mkdirSync(join(s.tmp, 'dir'));
  writeFileSync(join(s.tmp, 'f'), 'text');
  for (const [command, status, message] of [
    ['download dir', 1, /is a folder; try: tar/], ['download missing', 1, /missing: No such file/], ['download a b', 2, /only one path/],
    ['download --name a/b f', 1, /without a folder/], ['pappai --as x download f', 2, /takes no --as/],
    ['pappai run --rpc download f', 1, /only in a terminal of the pappai panel/],
  ] as const) {
    const r = await s.run(command).done();
    assert.equal(r.status, status, command + r.text);
    assert.match(r.text, message);
  }
  const cancelled = s.run('download f');
  s.answer({transferCancel: {id: (await s.asked()).id}});
  const r = await cancelled.done();
  assert.equal(r.status, 1);
  assert.match(r.text, /error: cancelled/);
  // Ctrl+C takes the request back.
  const stopped = s.run('download f');
  const {id} = await s.asked();
  s.type('\x03');
  await s.wait(() => s.frames.some(f => f.transferEnd?.id === id), 'end of the request');
  assert.equal((await s.get(id)).status, 404);
  void stopped;
});

test('a download whose program dies is broken, not complete', {skip: !linux}, async t => {
  const s = await terminal(t);
  s.run('{ (echo start; sleep 30) | download --name x & }');
  const {id} = await s.asked();
  const res = await s.get(id);
  const reader = res.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'start\n');
  s.run('pkill -9 -f "[d]ownload --name"');
  await assert.rejects(async () => { while (!(await reader.read()).done); });
});

test('upload gives a file to stdout, to a file and to a program', {skip: !linux}, async t => {
  const s = await terminal(t);
  const big = randomBytes(2_000_000);
  const toFile = s.run('upload "my file"');
  const asked = await s.asked();
  assert.deepEqual({...asked, id: 0}, {id: 0, kind: 'upload', prompt: "upload 'my file'", multiple: false});
  await s.give(asked.id, {'photo.jpg': big});
  assert.equal((await toFile.done()).status, 0);
  assert.ok(readFileSync(join(s.tmp, 'my file')).equals(big));

  const pipe = s.run('upload --id abc --prompt "  $(printf "Pick\\n\\033[31mone")" | wc -c');
  const second = await s.asked();
  assert.deepEqual({...second, id: 0}, {id: 0, kind: 'upload', prompt: 'Pick [31mone', multiple: false, fileId: 'abc'});
  await s.give(second.id, {a: 'hello'});
  assert.match((await pipe.done()).text, /\b5\s/);

  const screen = s.run('upload');
  await s.give((await s.asked()).id, {'a.txt': 'on-the-' + 'screen'});
  assert.match((await screen.done()).text, /on-the-screen/);
  const binary = s.run('upload');
  await s.give((await s.asked()).id, {'a.bin': Buffer.from([0, 1, 2, 65])});
  const refused = await binary.done();
  assert.equal(refused.status, 1);
  assert.match(refused.text, /a\.bin is a binary file; use: upload FILE/);

  // A replaced file keeps its mode, and a link its target.
  writeFileSync(join(s.tmp, 'run.sh'), 'old');
  chmodSync(join(s.tmp, 'run.sh'), 0o750);
  symlinkSync('run.sh', join(s.tmp, 'link'));
  const link = s.run('upload link');
  await s.give((await s.asked()).id, {x: 'new'});
  assert.equal((await link.done()).status, 0);
  assert.equal(readFileSync(join(s.tmp, 'run.sh'), 'utf8'), 'new');
  assert.equal(statSync(join(s.tmp, 'run.sh')).mode & 0o777, 0o750);
  const empty = s.run('upload none');
  await s.give((await s.asked()).id, {x: ''});
  assert.equal((await empty.done()).status, 0);
  assert.equal(readFileSync(join(s.tmp, 'none'), 'utf8'), '');
});

test('an upload that is cancelled or cut leaves the old file', {skip: !linux}, async t => {
  const s = await terminal(t);
  mkdirSync(join(s.tmp, 'dir'));
  writeFileSync(join(s.tmp, 'f'), 'old');
  const before = readdirSync(s.tmp).sort();
  const cut = s.run('upload f');
  await s.give((await s.asked()).id, {x: 'a longer text'}, 4);
  const r = await cut.done();
  assert.equal(r.status, 1);
  assert.match(r.text, /interrupted/);
  const cancelled = s.run('upload f');
  s.answer({transferCancel: {id: (await s.asked()).id}});
  assert.equal((await cancelled.done()).status, 1);
  const names = s.run('upload f');
  s.answer({transferFiles: {id: (await s.asked()).id, files: [{name: '../x', size: 1}]}});
  assert.match((await names.done()).text, /unusable names/);
  for (const [command, message] of [['upload dir', /use: upload -d dir/], ['upload no/file', /is not a folder/], ['upload --force f', /--force needs -d/]] as const)
    assert.match((await s.run(command).done()).text, message);
  assert.equal(readFileSync(join(s.tmp, 'f'), 'utf8'), 'old');
  assert.deepEqual(readdirSync(s.tmp).sort(), before, 'no temporary files stay');
});

test('upload -d saves several files and replaces only with --force', {skip: !linux}, async t => {
  const s = await terminal(t);
  const many = s.run('upload -d new/dir');
  const asked = await s.asked();
  assert.equal(asked.multiple, true);
  assert.ok(!existsSync(join(s.tmp, 'new')), 'no folder before the answer');
  await s.give(asked.id, {'a.txt': 'A', 'b c': 'B'});
  const r = await many.done();
  assert.equal(r.status, 0);
  assert.match(r.text, /new\/dir\/a\.txt\r\nnew\/dir\/b c/);
  assert.equal(readFileSync(join(s.tmp, 'new/dir/b c'), 'utf8'), 'B');

  const conflict = s.run('upload new/dir -d');
  s.answer({transferFiles: {id: (await s.asked()).id, files: [{name: 'fresh', size: 1}, {name: 'a.txt', size: 1}]}});
  const refused = await conflict.done();
  assert.equal(refused.status, 1);
  assert.match(refused.text, /nothing was uploaded[^]*new\/dir\/a\.txt/);
  assert.ok(!existsSync(join(s.tmp, 'new/dir/fresh')));
  const forced = s.run('upload --dir --force new/dir');
  await s.give((await s.asked()).id, {'a.txt': 'again'});
  assert.equal((await forced.done()).status, 0);
  assert.equal(readFileSync(join(s.tmp, 'new/dir/a.txt'), 'utf8'), 'again');
});

test('a terminal has at most 8 open transfers, and its end ends them', {skip: !linux}, async t => {
  const s = await terminal(t);
  s.run('for i in 1 2 3 4 5 6 7 8; do upload f$i & done');
  const ids: string[] = [];
  for (let i = 0; i < 8; i++) ids.push((await s.asked()).id);
  const ninth = await s.run('upload f9').done();
  assert.equal(ninth.status, 1);
  assert.match(ninth.text, /At most 8 transfers/);
  s.answer({transferCancel: {id: ids[3]}});
  await s.wait(() => s.frames.some(f => f.transferEnd?.id === ids[3]), 'end');
  s.run('echo text | download --name last');
  const {id} = await s.asked();
  s.ws.close();
  await s.wait(() => !s.w.ctx.downloads!.size, 'end of the transfers');
  assert.equal((await s.get(id)).status, 404);
});

test('download waits for a stdin that another program left non-blocking', {skip: !linux}, async t => {
  const s = await terminal(t);
  const r = s.run(`(echo one; sleep 1; echo two) | (python3 -c 'import os; os.set_blocking(0, False)'; download --name x)`);
  assert.equal(await (await s.get((await s.asked()).id)).text(), 'one\ntwo\n');
  assert.equal((await r.done()).status, 0);
  const closed = await s.run('download <&-').done();
  assert.equal(closed.status, 1);
  assert.match(closed.text, /error: stdin is closed/);
});

test('upload writes to pipes, and a reader that leaves is no interruption', {skip: !linux}, async t => {
  const s = await terminal(t);
  const pipe = s.run('upload /dev/stdout | wc -c');
  await s.give((await s.asked()).id, {a: 'hello'});
  assert.match((await pipe.done()).text, /\b5\s/);
  for (const size of [3, 2_000_000]) {
    const left = s.run('upload | true');
    await sleep(300);
    await s.give((await s.asked()).id, {a: 'x'.repeat(size)}).catch(() => {});
    assert.doesNotMatch((await left.done()).text, /interrupted|Exception|Traceback/);
  }
});

test('a chosen file is sent once, and names cannot reorder themselves', {skip: !linux}, async t => {
  const s = await terminal(t);
  writeFileSync(join(s.tmp, 'again.py'), `
import json, socket
c = socket.socket(socket.AF_UNIX); c.connect('/run/pappai/rpc.sock'); f = c.makefile('rw')
def ask(i, method, params):
    f.write(json.dumps({'id': i, 'method': method, 'params': params}) + '\\n'); f.flush()
    return json.loads(f.readline())
r = ask(1, 'terminal.upload', {'prompt': 'p'})['result']
for i in (2, 3):
    f.write(json.dumps({'id': i, 'method': 'terminal.upload.receive', 'params': {'transfer': r['transfer'], 'index': 0, 'streamKey': str(i) * 32}}) + '\\n')
f.flush()
print('second:', json.loads(f.readline()))
`);
  const r = s.run('python3 again.py');
  const {id} = await s.asked();
  s.answer({transferFiles: {id, files: [{name: 'a', size: 1}]}});
  assert.match((await r.done()).text, /second: \{'id': 3, 'error': .*No such file/);
  assert.equal(s.frames.filter(f => f.transferSend).length, 1);
  writeFileSync(join(s.tmp, 'invoice\u202efdp.exe'), 'x');
  const renamed = s.run('download invoice*'), asked = await s.asked();
  assert.equal(asked.name, 'invoice_fdp.exe');
  s.answer({transferCancel: {id: asked.id}});
  await renamed.done();
  assert.match((await s.run(`download --name "$(printf 'a\\342\\200\\256b')" again.py`).done()).text, /direction/);
  const many = s.run('upload -d all');
  s.answer({transferFiles: {id: (await s.asked()).id, files: Array.from({length: 1001}, (_, i) => ({name: 'f' + i, size: 0}))}});
  assert.match((await many.done()).text, /At most 1000 files/);
});

// Both directions with whoever answers the terminal s; from: the node that the request names.
async function bothWays(s: Awaited<ReturnType<typeof terminal>>, from?: string) {
  const down = s.run('echo report > r.txt; download r.txt'), d = await s.asked();
  assert.deepEqual({...d, id: 0}, {id: 0, kind: 'download', name: 'r.txt', size: 7, ...(from ? {from} : {})});
  assert.equal((await s.get(d.id, {})).status, 404, 'without a session');
  assert.equal(await (await s.get(d.id)).text(), 'report\n');
  assert.equal((await down.done()).status, 0);
  const up = s.run('upload in.txt && cat in.txt'), u = await s.asked();
  assert.equal(u.from, from);
  await s.give(u.id, {'x.txt': 'from the browser'});
  const r = await up.done();
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /from the browser/);
}

test('a method on a terminal asks the panel that called it', {skip: !linux}, async t => {
  const s = await terminal(t, {asApp: true});
  await bothWays(s, 'codex');
  // Only the opener of the terminal sends the file, not the APP that asked.
  const up = s.run('upload'), u = await s.asked();
  s.answer({transferFiles: {id: u.id, files: [{name: 'a', size: 1}]}});
  const {key} = (await s.wait(() => s.frames.find(f => f.transferSend?.id === u.id), 'turn')).transferSend;
  assert.equal(s.w.ctx.streams.accept({} as never, {nodeId: s.app!, owner: false}, {key, channel: 'browser'}), false);
  s.answer({transferCancel: {id: u.id}});
  assert.equal((await up.done()).status, 1);
  // The end of the call ends its requests.
  s.run('(sleep 0.5; kill -9 $$) & download r.txt');
  const last = await s.asked();
  await s.wait(() => s.frames.some(f => f.transferEnd?.id === last.id), 'end of the request');
  assert.equal((await s.get(last.id)).status, 404);
});

test('a call whose client does not answer transfers, and calls without a terminal, refuse them at once', {skip: !linux}, async t => {
  const s = await terminal(t, {asApp: true, transfers: false});
  const r = await s.run('echo x | download').done();
  assert.equal(r.status, 1);
  assert.match(r.text, /only in a terminal of the pappai panel/);
  const conn = s.w.open(s.user);
  for (const params of [{transfers: true}, {transfers: 'yes'}, {transfers: true, terminal: {rows: 1, cols: 1}, streams: ['terminal'], streamKey: 'k'.repeat(20)}])
    assert.equal((await conn.req('call', {node: s.app, method: 'term', ...params})).error.code, 'pappai.invalid_input');
  assert.equal((await conn.req('terminal.transfer.answer', {request: 1, transferCancel: {id: 'x'}})).error.code, 'pappai.not_found');
});

test('programs that a shell of the panel gives its terminal ask in that shell', {skip: !linux}, async t => {
  const s = await terminal(t);
  const app = await s.codex();
  const enter = async (command: string) => { const from = s.text.length; s.type(command + '\n'); await s.wait(() => /# (\x1b\[6n)?$/.test(s.text.slice(from + command.length)), 'prompt'); };
  await bothWays(s);
  await enter('pappai run --rpc --tty -- sh -c "cd /tmp; exec sh"');
  await bothWays(s);                              // the same node: nothing to name
  await enter(`pappai call ${app} term --tty`);   // two levels deep
  await bothWays(s, 'codex');
  // The limit of 8 is shared by all levels, and the end of an inner program leaves the outer requests alone.
  s.run('for i in 1 2 3; do echo x | download --name in$i & done');
  const inner = [await s.asked(), await s.asked(), await s.asked()];
  // A background job would keep the inner terminal open.
  await enter('pkill -f bin/download; wait; exit');
  await s.wait(() => inner.every(a => s.frames.some(f => f.transferEnd?.id === a.id)), 'end of the inner requests');
  s.run('for i in 1 2 3 4 5 6 7 8; do echo x | download --name o$i & done');
  const outer = []; for (let i = 0; i < 8; i++) outer.push(await s.asked());
  await enter(`pappai call ${app} term --tty`);
  const ninth = await s.run('echo x | download').done();
  assert.equal(ninth.status, 1);
  assert.match(ninth.text, /At most 8/);
  s.type('exit\n');
  await sleep(500);
  assert.equal(await (await s.get(outer[7].id)).text(), 'x\n');
});

test('a program through a lease is named, and ends its requests with the lease', {skip: !linux}, async t => {
  const s = await terminal(t);
  const lender = s.w.ctx.tree.create('~', 'user', {name: 'Lender', account: createAccount(s.w.ctx, 'l@example.test', false, null).id, permissions: [{node: s.user, lease: true}]}).id;
  const made = await s.w.open(lender).call(`${lender}/+`, '$.new.lease', {name: 'lent shell', to: [s.user], exec: true, files: true, rpc: true});
  assert.ok(made.result, JSON.stringify(made));
  s.type(`pappai --as ${made.result.id} run --rpc --tty -- sh -c "cd /tmp; exec sh"\n`);
  await sleep(1500);
  await bothWays(s, 'lent shell');
  s.run('echo x | download');
  const a = await s.asked();
  s.w.ctx.leases.revoke(made.result.id, 'revoked');
  await s.wait(() => s.frames.some(f => f.transferEnd?.id === a.id), 'end of the request');
});

// The lease that the call of the terminal s was given.
const lentLease = (s: Awaited<ReturnType<typeof terminal>>) =>
  s.wait(() => (s.w.ctx.db.prepare('SELECT node_id FROM leases WHERE ephemeral = 1').get() as {node_id: string} | undefined)?.node_id, 'lent lease');
async function mcp(s: Awaited<ReturnType<typeof terminal>>, lease: string) {
  const session = new McpSession(s.w.ctx, {nodeId: s.app!, owner: false});
  await session.as(lease);
  return {
    tools: async () => ((await session.handle({id: 0, method: 'tools/list'})) as any).result.tools.map((t: any) => t.name) as string[],
    use: async (name: string, args: object, id = 1) => { const {result} = await session.handle({id, method: 'tools/call', params: {name, arguments: args}}) as any; return {error: !!result.isError, value: JSON.parse(result.content[0].text)}; },
    session,
  };
}

test('what works through the lease of a call asks in the terminal of that call', {skip: !linux}, async t => {
  const s = await terminal(t, {asApp: true, lend: true});
  const lease = await lentLease(s), {tmp} = {tmp: s.w.ctx.tmp.dir(s.user)};
  writeFileSync(join(tmp, 'r.txt'), 'report');
  // No terminal is given on here, and the caller lent the lease itself, so the request is not named.
  const down = s.run(`pappai --as ${lease} run --rpc -- download /tmp/r.txt`), d = await s.asked();
  assert.deepEqual({...d, id: 0}, {id: 0, kind: 'download', name: 'r.txt', size: 6});
  assert.equal(await (await s.get(d.id)).text(), 'report');
  assert.equal((await down.done()).status, 0);
  // The lease lets nothing else into the call: it cannot answer it or take its terminal.
  const through = s.w.open(s.app!);
  assert.ok((await through.req('as', {node: lease})).result);
  for (const op of ['return', 'throw']) assert.ok((await through.req(op, {value: 1})).error, op);
  assert.equal((await through.req('terminal.transfer.answer', {request: 1, transferCancel: {id: d.id}})).error.code, 'pappai.not_found');
  // A lasting lease of the same user finds no terminal.
  const made = await s.w.open(s.user).call(`${s.user}/+`, '$.new.lease', {name: 'lasting', to: [s.app], exec: true, files: true, rpc: true});
  const refused = await s.run(`pappai --as ${made.result.id} run --rpc -- download /tmp/r.txt`).done();
  assert.equal(refused.status, 1);
  assert.match(refused.text, /only in a terminal/);
  assert.ok(!(await (await mcp(s, made.result.id)).tools()).includes('pappai_send_file'));
  // The end of the call ends the request.
  s.run(`pappai --as ${lease} run --rpc -- download /tmp/r.txt`);
  const last = await s.asked();
  s.ws.close();
  await s.wait(() => !s.w.ctx.leases.get(lease), 'end of the lease');
  assert.equal((await s.get(last.id)).status, 404);
});

test('MCP tools send and request files in the terminal of the call that lent the lease', {skip: !linux}, async t => {
  const s = await terminal(t, {asApp: true, lend: true});
  const m = await mcp(s, await lentLease(s)), tmp = s.w.ctx.tmp.dir(s.user);
  assert.ok((await m.tools()).includes('pappai_request_file'));
  writeFileSync(join(tmp, 'r.txt'), 'report');
  const sent = m.use('pappai_send_file', {path: '/tmp/r.txt', name: 'Отчёт.txt'}), d = await s.asked();
  assert.equal(d.name, 'Отчёт.txt');
  assert.equal(await (await s.get(d.id)).text(), 'report');
  assert.deepEqual(await sent, {error: false, value: {}});

  const several = m.use('pappai_request_file', {folder: '/tmp/in', prompt: 'Photos', multiple: true}), u = await s.asked();
  assert.deepEqual({...u, id: 0}, {id: 0, kind: 'upload', prompt: 'Photos', multiple: true});
  await s.give(u.id, {'a b.txt': 'one', 'c.txt': 'two'});
  assert.deepEqual(await several, {error: false, value: {files: ['/tmp/in/a b.txt', '/tmp/in/c.txt']}});
  assert.equal(readFileSync(join(tmp, 'in/c.txt'), 'utf8'), 'two');

  const again = m.use('pappai_request_file', {folder: '/tmp/in', prompt: 'One'}), o = await s.asked();
  assert.equal(o.multiple, false);
  s.answer({transferFiles: {id: o.id, files: [{name: 'c.txt', size: 1}]}});
  const exists = await again;
  assert.ok(exists.error);
  assert.match(exists.value.message, /exist already/);
  const over = m.use('pappai_request_file', {folder: '/tmp/in', prompt: 'One', overwrite: true});
  await s.give((await s.asked()).id, {'c.txt': 'new'});
  assert.deepEqual((await over).value, {files: ['/tmp/in/c.txt']});
  assert.equal(readFileSync(join(tmp, 'in/c.txt'), 'utf8'), 'new');

  const declined = m.use('pappai_send_file', {path: '/tmp/r.txt'});
  s.answer({transferCancel: {id: (await s.asked()).id}});
  assert.equal((await declined).value.code, 'pappai.cancelled');
  assert.match((await m.use('pappai_send_file', {path: '/tmp/none'})).value.message, /No such file/);
  assert.equal((await m.use('pappai_send_file', {path: 'r.txt'})).value.code, 'pappai.invalid_input');
  // The client gives up waiting.
  const dropped = m.use('pappai_send_file', {path: '/tmp/r.txt'}, 77), waiting = await s.asked();
  await m.session.handle({method: 'notifications/cancelled', params: {requestId: 77}});
  assert.ok((await dropped).error);
  await s.wait(() => s.frames.some(f => f.transferEnd?.id === waiting.id), 'end of the request');
});

test('pappai mcp goes on while a file waits for the person', {skip: !linux}, async t => {
  const s = await terminal(t, {asApp: true, lend: true});
  const lease = await lentLease(s);
  writeFileSync(join(s.w.ctx.tmp.dir(s.user), 'r.txt'), 'report');
  writeFileSync(join(s.tmp, 'ask'), [{id: 1, method: 'tools/call', params: {name: 'pappai_send_file', arguments: {path: '/tmp/r.txt'}}}, {id: 2, method: 'tools/call', params: {name: 'pappai_me', arguments: {}}}].map(m => JSON.stringify(m) + '\n').join(''));
  const r = s.run(`(cat ask; sleep 4) | pappai --as ${lease} mcp > answers`);
  const d = await s.asked();
  await s.wait(() => readFileSync(join(s.tmp, 'answers'), 'utf8').includes('"id":2'), 'answer of the other tool');
  assert.equal(await (await s.get(d.id)).text(), 'report');
  await r.done();
  assert.match(readFileSync(join(s.tmp, 'answers'), 'utf8'), /"id":2[^]*"id":1/);
});
