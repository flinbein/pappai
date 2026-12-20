import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection, type Op } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';

const ctx = () => createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-conn-')), 'pappai.sqlite')));
const admin = {nodeId: '~', owner: true};

function setup(ops: Map<string, Op> = builtinOps) {
  const out: any[] = [];
  const conn = new Connection(ctx(), admin, line => out.push(JSON.parse(line)), ops);
  const send = (msg: unknown) => conn.receive(Buffer.from(typeof msg === 'string' ? msg : JSON.stringify(msg) + '\n'));
  const settle = () => new Promise(r => setImmediate(r));
  return {conn, out, send, settle};
}

test('me returns the workspace for the administrator', async () => {
  const {out, send, settle} = setup();
  send({id: 1, method: 'me'});
  await settle();
  assert.deepEqual(out, [{id: 1, result: {id: '~', type: 'workspace', name: 'Workspace'}}]);
});

test('call $.node.get', async () => {
  const {out, send, settle} = setup();
  send({id: 1, method: 'call', params: {node: '~', method: '$.node.get'}});
  send({id: 2, method: 'call', params: {node: 'nope', method: '$.node.get'}});
  send({id: 3, method: 'call', params: {node: '~', method: '$.node.rename'}});
  await settle();
  assert.deepEqual(out[0], {id: 1, result: {id: '~', type: 'workspace', name: 'Workspace', icon: null, description: null, parentId: null, version: 1}});
  assert.equal(out[1].error.code, 'pappai.not_found');
  assert.equal(out[2].error.code, 'pappai.not_found');
});

test('discover lists nodes', async () => {
  const {out, send, settle} = setup();
  send({id: 1, method: 'discover'});
  await settle();
  assert.deepEqual(out[0].result, {nodes: [{id: '~', parentId: null, type: 'workspace', name: 'Workspace', icon: null}]});
});

test('invalid line keeps connection', async () => {
  const {out, send, settle} = setup();
  send('x\n');
  send({id: 2, method: 'me'});
  await settle();
  assert.equal(out[0].id, null);
  assert.equal(out[0].error.code, 'pappai.invalid_request');
  assert.equal(out[1].result.id, '~');
});

test('unknown op and failing op', async () => {
  const ops = new Map<string, Op>([['boom', () => { throw new Error('boom secret'); }]]);
  const {out, send, settle} = setup(ops);
  send({id: 1, method: 'nope'});
  send({id: 2, method: 'boom'});
  await settle();
  assert.equal(out[0].error.code, 'pappai.not_found');
  assert.equal(out[1].error.code, 'pappai.failed');
  assert.ok(!JSON.stringify(out[1]).includes('boom secret'));
});

test('closed connection', async () => {
  let release!: () => void;
  const ops = new Map<string, Op>([['slow', () => new Promise<void>(r => { release = r; })]]);
  const {conn, out, send, settle} = setup(ops);
  send({id: 1, method: 'slow'});
  await settle();
  conn.close();
  release();
  await settle();
  assert.deepEqual(out, []);
});

test('notifications without id get no reply', async () => {
  const {out, send, settle} = setup();
  send({method: 'me'});
  await settle();
  assert.deepEqual(out, []);
});
