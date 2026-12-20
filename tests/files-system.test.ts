import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';

function world() {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-fsys-')), 'pappai.sqlite')));
  let n = 0;
  const open = (nodeId: string, owner = false) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner}, line => out.push(JSON.parse(line)), builtinOps);
    ctx.bus.attach(conn);
    const req = async (method: string, params: unknown) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      await new Promise(r => setImmediate(r));
      return out.find(m => m.id === id);
    };
    const call = async (node: string, method: string, input: unknown = {}) => {
      const r = await req('call', {node, method, input});
      if (r.error) { const e: any = new Error(r.error.message); e.code = r.error.code; throw e; }
      return r.result;
    };
    return {req, call, events: () => out.filter(m => m.method === '$.event').map(m => [m.params.name, m.params.from])};
  };
  return {ctx, open, owner: open('~', true)};
}

test('files methods, events and file checks', async () => {
  const {owner, open} = world();
  const {id: team} = await owner.call('~/+', '$.new.team', {name: 'T', files: {open: [], keys: {
    data: {origin: '..', key: 'workspace', path: '/data', access: 'RW'},
    docs: {origin: '..', key: 'workspace', path: '/docs', access: 'R'},
  }}});
  const {id: app} = await owner.call(team + '/+', '$.new.app', {name: 'a', permissions: null, files: {open: [{action: 'open'}]}});
  const got = await owner.call(team, '$.files.get');
  assert.equal(got.version, 1);
  await owner.req('subscriptions.add', {subscriptions: [{id: 'all'}]});
  await owner.call(team, '$.files.set', {files: {...got.files, keys: {...got.files.keys, logs: {path: '/workspace/logs', access: 'RW'}}}, baseVersion: 1});
  const ev = owner.events();
  assert.ok(ev.some(([name, from]) => name === '$.files.changed' && from === team));
  assert.ok(ev.some(([name, from]) => name === '$.access.changed' && from === app));
  await assert.rejects(owner.call(team, '$.files.set', {files: {open: []}, baseVersion: 1}), (e: any) => e.code === 'pappai.conflict');
  await assert.rejects(owner.call(team, '$.files.set', {files: {open: [], keys: {x: {path: 'rel', access: 'R'}}}}), (e: any) => e.code === 'pappai.invalid_input');
  assert.ok((await owner.call(app, '$.files.state')).tree.length >= 3);
  const a = open(app);
  assert.deepEqual((await a.req('checkPermissions', {action: {type: 'write', path: '/workspace/data/x'}})).result, {allowed: true});
  assert.deepEqual((await a.req('checkPermissions', {action: {type: 'write', path: '/workspace/docs/x'}})).result, {allowed: false});
  assert.deepEqual((await a.req('checkPermissions', {action: {type: 'read', path: '/workspace/docs/x'}})).result, {allowed: true});
  assert.equal((await a.req('checkPermissions', {action: {type: 'read', path: 'relative'}})).error.code, 'pappai.invalid_input');
});
