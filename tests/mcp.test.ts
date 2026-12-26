import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { McpSession } from '../src/mcp.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

function world() {
  const w = appWorld();
  let n = 0;
  const open = (identity: {nodeId: string; owner: boolean}) => {
    const mcp = new McpSession(w.ctx, identity);
    const rpc = async (method: string, params: unknown = {}) => (await mcp.handle({jsonrpc: '2.0', id: ++n, method, params})) as any;
    const tool = async (name: string, args: unknown = {}) => {
      const r = (await rpc('tools/call', {name, arguments: args})).result;
      return {isError: !!r.isError, value: JSON.parse(r.content[0].text)};
    };
    return {mcp, rpc, tool};
  };
  return {...w, open};
}

test('initialize, tool list with annotations, me, discover, help, call and errors', async t => {
  const w = world(); t.after(() => w.stopAll());
  const s = w.open({nodeId: '~', owner: true});
  const init = (await s.rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 't', version: '1'}})).result;
  assert.equal(init.serverInfo.name, 'pappai');
  assert.ok(init.capabilities.tools);
  const tools = (await s.rpc('tools/list')).result.tools;
  const byName = Object.fromEntries(tools.map((x: any) => [x.name, x]));
  for (const name of ['pappai_me', 'pappai_discover', 'pappai_help', 'pappai_call', 'pappai_exec', 'pappai_subscribe', 'pappai_stream_open', 'pappai_stream_read', 'pappai_stream_write', 'pappai_stream_resize', 'pappai_stream_close_input', 'pappai_stream_cancel'])
    assert.ok(byName[name], name);
  assert.equal(byName.pappai_exec.annotations.destructiveHint, true);
  for (const name of ['pappai_discover', 'pappai_help', 'pappai_subscribe']) assert.equal(byName[name].annotations.readOnlyHint, true, name);
  assert.deepEqual((await s.tool('pappai_me')).value, {id: '~', type: 'workspace', name: 'Workspace'});
  assert.ok((await s.tool('pappai_discover')).value.nodes.some((n: any) => n.id === '~'));
  assert.ok((await s.tool('pappai_help', {node: '~', features: '$.node.*'})).value['$.node.get']);
  assert.equal((await s.tool('pappai_call', {node: '~', method: '$.node.get'})).value.id, '~');
  const err = await s.tool('pappai_call', {node: 'nope', method: '$.node.get'});
  assert.equal(err.isError, true);
  assert.equal(err.value.code, 'pappai.not_found');
  assert.equal((await s.rpc('nope/method')).error.code, -32601);
});

test('subscriptions read events with a long poll; overflow is reported', async t => {
  const w = world(); t.after(() => w.stopAll());
  const s = w.open({nodeId: '~', owner: true});
  const {streamId} = (await s.tool('pappai_subscribe', {node: '~'})).value;
  const pending = s.tool('pappai_stream_read', {streamId, waitMs: 3000});
  await new Promise(r => setTimeout(r, 100));
  await w.owner.call('~', '$.node.set', {description: 'x'});
  const read = (await pending).value;
  assert.equal(read.lines[0].name, '$.node.changed');
  for (let i = 0; i < 1010; i++) w.ctx.bus.emit('~', '$.node.changed', {fields: ['description']});
  const lines = (await s.tool('pappai_stream_read', {streamId, waitMs: 0})).value.lines;
  assert.deepEqual(lines.at(-1), {dropped: 10});
  const t0 = Date.now();
  assert.deepEqual((await s.tool('pappai_stream_read', {streamId, waitMs: 300})).value.lines, []);
  assert.ok(Date.now() - t0 >= 250);
});

test('pappai_exec runs a process through a lease; stream_open streams a method', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', permissions: [{node: holder, lease: true}, {node: '~/**', methods: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], files: true, exec: true, rpc: true})).result.id;
  const s = w.open({nodeId: holder, owner: false});
  assert.equal((await s.mcp.as(lease)).id, lessor);
  const {streamId} = (await s.tool('pappai_exec', {argv: ['sh', '-c', 'read x; echo "got:$x"; echo err >&2; exit 3']})).value;
  await s.tool('pappai_stream_write', {streamId, data: 'hi\n'});
  await s.tool('pappai_stream_close_input', {streamId});
  let out = '', done: any;
  for (let i = 0; i < 50 && !done; i++) {
    const r = (await s.tool('pappai_stream_read', {streamId, waitMs: 1000})).value;
    out += r.data ?? '';
    if (r.closed) done = r;
  }
  assert.match(out, /got:hi/);
  assert.match(out, /err/);
  assert.equal(done.result.exitCode, 3);
  const app = await w.app({handlers: {up: sh('tr a-z A-Z')}, features: {'x.up': method('up', {streams: {stdin: 'required', stdout: 'required'}})}});
  const o = w.open({nodeId: '~', owner: true});
  const call = (await o.tool('pappai_stream_open', {node: app, method: 'x.up'})).value.streamId;
  await o.tool('pappai_stream_write', {streamId: call, data: 'abc'});
  await o.tool('pappai_stream_close_input', {streamId: call});
  let text = '', end: any;
  for (let i = 0; i < 50 && !end; i++) {
    const r = (await o.tool('pappai_stream_read', {streamId: call, waitMs: 1000})).value;
    text += r.data ?? '';
    if (r.closed) end = r;
  }
  assert.equal(text, 'ABC');
  assert.deepEqual(end.result, {});
});

test('pappai mcp speaks MCP on stdio through the socket', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const {listenAdminSocket} = await import('../src/admin-socket.ts');
  const {join} = await import('node:path');
  const {spawn} = await import('node:child_process');
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  const child = spawn('python3', ['src/pappai', '--socket', path, 'mcp'], {stdio: ['pipe', 'pipe', 'inherit']});
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 't', version: '1'}}}) + '\n');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'pappai_me', arguments: {}}}) + '\n');
  for (let i = 0; i < 200 && out.split('\n').filter(Boolean).length < 2; i++) await new Promise(r => setTimeout(r, 20));
  child.kill();
  const replies = out.split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(replies[0].result.serverInfo.name, 'pappai');
  assert.equal(JSON.parse(replies[1].result.content[0].text).id, '~');
});

test('stdout and stderr decode apart without splitting characters; a finished stream is released once read', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const s = w.open({nodeId: '~', owner: true});
  const {streamId} = (await s.tool('pappai_exec', {argv: ['sh', '-c', String.raw`printf '\303'; sleep 0.3; printf x >&2; sleep 0.3; printf '\251'`]})).value;
  let out = '', done: any;
  for (let i = 0; i < 50 && !done; i++) {
    const r = (await s.tool('pappai_stream_read', {streamId, waitMs: 1000})).value;
    out += r.data ?? '';
    if (r.closed) done = r;
  }
  assert.equal([...out].sort().join(''), ['é', 'x'].sort().join(''));
  const again = await s.tool('pappai_stream_read', {streamId});
  assert.equal(again.isError, true);
  assert.equal(again.value.code, 'pappai.not_found');
});

test('pappai_call lends paths and a lease object for one call', {skip: !linux}, async t => {
  const w = world(); t.after(() => w.stopAll());
  const base = `/workspace/mcp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(base, {recursive: true});
  writeFileSync(join(base, 'f'), 'DATA');
  const env = {LEASE: '{{call.lent}}', P: '{{input.path}}'};
  const app = await w.app({handlers: {read: sh('pappai --as "$LEASE" files read "$P"', {stdout: 'text', env}), add: sh('printf + | pappai --as "$LEASE" files write --append "$P"', {env})},
    features: {'x.read': method('read', {lease: 'The file to read.'}), 'x.add': method('add', {lease: true}), 'x.plain': method('read')}});
  const user = w.ctx.tree.create('~', 'user', {name: 'u', permissions: [{node: app, methods: true}],
    files: {open: [], keys: {d: {origin: '~', key: 'workspace', path: base.slice('/workspace'.length), access: 'RW'}}}}).id;
  const s = w.open({nodeId: user, owner: false});
  const props = (await s.rpc('tools/list')).result.tools.find((x: any) => x.name === 'pappai_call').inputSchema.properties;
  assert.ok(props.read && props.write && props.lease);
  const call = (method: string, path: string, extra: object) => s.tool('pappai_call', {node: app, method, input: {path}, ...extra});
  const f = `${base}/f`;
  assert.deepEqual(await call('x.read', f, {read: [f]}), {isError: false, value: 'DATA'});
  assert.equal((await call('x.add', f, {write: [f]})).isError, false);
  assert.equal((await call('x.read', f, {lease: {files: {open: [], keys: {k: {path: f, access: 'R'}}}}})).value, 'DATA+');
  mkdirSync(join(w.dir, 't', user), {recursive: true});
  writeFileSync(join(w.dir, 't', user, 'x'), 'TMP');
  assert.equal((await call('x.read', '/tmp/x', {read: ['/tmp/x'], lease: {files: {open: []}}})).value, 'TMP');
  assert.equal((await call('x.plain', f, {read: [f]})).value.message, 'The method does not accept a lease');
  assert.deepEqual((({code, message}) => [code, message])((await call('x.read', '/etc/passwd', {read: ['/etc/passwd']})).value), ['pappai.permission_denied', 'No access to /etc/passwd']);
  assert.equal((await call('x.read', f, {read: 'f'})).value.code, 'pappai.invalid_input');
  assert.equal((await call('x.read', f, {read: [f], lease: 'ID'})).value.code, 'pappai.invalid_input');
});
