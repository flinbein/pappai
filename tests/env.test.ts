import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { computeEnv, validateEnv } from '../src/env.ts';
import { computeKeys } from '../src/keys.ts';
import { builtinOps } from '../src/ops.ts';
import { Tree } from '../src/tree.ts';

const newTree = () => new Tree(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-env-')), 'pappai.sqlite')));
const envOf = (t: Tree, node: string) => { const snap = t.snapshot(); return computeEnv(snap, computeKeys(snap), node); };

test('inheritance, unset and references', () => {
  const t = newTree();
  const team = t.create('~', 'team', {name: 'T', env: {vars: {LANG: 'en', PATH: '/usr/bin'}}, files: {open: [], keys: {home: {origin: '~', key: 'workspace', path: '/t', access: 'RW'}}}}).id;
  const app = t.create(team, 'app', {name: 'a', env: {vars: {PATH: [{$: 'env.PATH'}, ':/opt/bin'], LANG: null, HOME: [{$key: 'home', origin: '..'}], SELF: [{$key: 'mine'}]}},
    files: {open: [{action: 'open'}], keys: {mine: {origin: '..', key: 'home', path: '/me', access: 'R'}}}}).id;
  assert.deepEqual(envOf(t, '~').vars, {HOME: '/workspace'});
  const e = envOf(t, app);
  assert.deepEqual(e.errors, []);
  assert.equal(e.vars.PATH, '/usr/bin:/opt/bin');
  assert.ok(!('LANG' in e.vars));
  assert.equal(e.vars.HOME, '/workspace/t');
  assert.equal(e.vars.SELF, '/workspace/t/me');
  const iso = t.create(team, 'app', {name: 'b', env: {inherit: false, vars: {ONLY: [{$: 'env.LANG'}]}}}).id;
  assert.deepEqual(envOf(t, iso).vars, {ONLY: 'en'});
});

test('broken references', () => {
  const t = newTree();
  const app = t.create('~', 'app', {name: 'a', env: {vars: {A: [{$: 'env.NOPE'}], B: [{$key: 'home', origin: '..'}]}}}).id;
  assert.deepEqual(envOf(t, app).errors.map(e => [e.name, e.reason]).sort(), [['A', 'missing_variable'], ['B', 'key_not_open']]);
});

test('validation', () => {
  assert.throws(() => validateEnv({vars: {PAPPAI_X: 'a'}}), (e: any) => e.data?.path === '/vars/PAPPAI_X');
  assert.throws(() => validateEnv({vars: {'1BAD': 'a'}}), (e: any) => e.code === 'pappai.invalid_input');
  assert.throws(() => validateEnv({vars: {A: [{$: 'input.x'}]}}), (e: any) => e.data?.path === '/vars/A/0');
  assert.throws(() => validateEnv({vars: {A: 5}}), (e: any) => e.code === 'pappai.invalid_input');
  validateEnv({inherit: false, vars: {A: null, B: 'x', C: ['a', {$: 'env.B'}, {$key: 'k', origin: '..'}]}});
});

test('$.env methods and discover home', async () => {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-envs-')), 'pappai.sqlite')));
  const out: any[] = [];
  const conn = new Connection(ctx, {nodeId: '~', owner: true}, l => out.push(JSON.parse(l)), builtinOps);
  let n = 0;
  const req = async (method: string, params: unknown) => { const id = ++n; conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n')); await new Promise(r => setImmediate(r)); return out.find(m => m.id === id); };
  const team = ctx.tree.create('~', 'team', {name: 'T'}).id;
  assert.deepEqual((await req('call', {node: team, method: '$.env.get'})).result, {env: {inherit: true, vars: {}}, version: 1});
  assert.deepEqual((await req('call', {node: team, method: '$.env.set', input: {env: {vars: {HOME: '/workspace/t'}}, baseVersion: 1}})).result, {version: 2});
  assert.equal((await req('call', {node: team, method: '$.env.state'})).result.vars.HOME, '/workspace/t');
  assert.equal((await req('call', {node: team, method: '$.env.set', input: {env: {vars: {PAPPAI_A: 'x'}}}})).error.code, 'pappai.invalid_input');
  const nodes = (await req('discover', {home: true})).result.nodes;
  assert.equal(nodes.find((x: any) => x.id === team).home, '/workspace/t');
  assert.equal(nodes.find((x: any) => x.id === '~').home, '/workspace');
});
