import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';
import { resolveArgs, resolveString, type Scope } from '../src/substitute.ts';

const scope: Scope = {input: {text: 'hi', n: 3, list: ['a', 'b'], obj: {k: 1}}, call: {id: 'c1'}, secret: k => k === 'token' ? 'S3CRET' : undefined};
const fails = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: any) => re.test(e.data?.reason ?? '') || re.test(e.message));

test('strings and typed values', () => {
  assert.deepEqual(resolveArgs(['say {{input.text}} {{input.n}}', {$: 'input.list', spread: true}, {$: 'input.list', join: ','}, {$: 'input.obj', json: true}], scope),
    ['say hi 3', 'a', 'b', 'a,b', '{"k":1}']);
  assert.deepEqual(resolveArgs([{$: 'input.missing', default: 'd'}, {$opt: ['--x', {$: 'input.missing'}]}, {$opt: ['--t', '{{input.text}}']}], scope), ['d', '--t', 'hi']);
  assert.deepEqual(resolveArgs([{$lit: '{{keep}}'}, {$lit: '{{a}}-{{b}}', replace: {a: '{{input.text}}'}}], scope), ['{{keep}}', 'hi-{{b}}']);
  assert.equal(resolveString({$json: {t: {$: 'input.text'}, n: {$: 'input.n'}}}, scope), '{"t":"hi","n":3}');
  assert.equal(resolveString('{{secret.token}}', scope), 'S3CRET');
});

test('errors', () => {
  fails(() => resolveArgs(['{{input.obj}}'], scope), /object|array/i);
  fails(() => resolveArgs(['{{input.missing}}'], scope), /missing/);
  fails(() => resolveString('{{secret.other}}', scope), /secret_missing/);
  fails(() => resolveArgs([{$lit: 'x', replace: {nope: 'y'}}], scope), /replace/i);
});

test('secrets are write-only', async () => {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-sec-')), 'pappai.sqlite')));
  const out: any[] = [];
  const conn = new Connection(ctx, {nodeId: '~', owner: true}, l => out.push(JSON.parse(l)), builtinOps);
  let n = 0;
  const call = async (node: string, method: string, input: unknown = {}) => { const id = ++n; conn.receive(Buffer.from(JSON.stringify({id, method: 'call', params: {node, method, input}}) + '\n')); await new Promise(r => setImmediate(r)); return out.find(m => m.id === id); };
  const app = ctx.tree.create('~', 'app', {name: 'a'}).id;
  assert.deepEqual((await call(app, '$.secrets.set', {key: 'token', value: 'abc'})).result, {restartRequired: false});
  const list = (await call(app, '$.secrets.list')).result.secrets;
  assert.equal(list.length, 1);
  assert.equal(list[0].key, 'token');
  assert.ok(!JSON.stringify(list).includes('abc'));
  await call(app, '$.secrets.set', {key: 'token', value: null});
  assert.deepEqual((await call(app, '$.secrets.list')).result.secrets, []);
  assert.equal((await call(app, '$.secrets.set', {key: 'bad key', value: 'x'})).error.code, 'pappai.invalid_input');
});

test('a default covers a secret that is not set', () => {
  const scope: Scope = {input: {}, secret: k => k === 'b' ? 'x' : undefined};
  assert.equal(resolveString({$json: {c: {$: 'secret.a', default: ''}, d: {$: 'secret.b', default: ''}}}, scope), '{"c":"","d":"x"}');
  assert.throws(() => resolveString({$: 'secret.a'}, scope), (e: any) => e.data.reason === 'secret_missing');
  // An optional group vanishes for a missing value, never for a forgotten secret.
  assert.throws(() => resolveArgs([{$opt: ['--x', {$: 'secret.a'}]}], scope), (e: any) => e.data.reason === 'secret_missing');
});
