import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { validateManifest } from '../src/manifest.ts';
import { builtinOps } from '../src/ops.ts';

export const MANIFEST = {
  handlers: {
    main: {run: {command: '/bin/sh', args: ['-c', 'echo {{input.text}}'], stdout: 'text'}},
    srv: {run: {command: '/usr/bin/python3', args: ['/app/srv.py']}, persistent: true, autorun: false, concurrency: 2},
  },
  features: {
    'echo.say': {type: 'method', handler: 'main', description: 'Echo text.', readOnly: true, schema: {input: {type: 'object', properties: {text: {type: 'string'}}, required: ['text']}, result: {type: 'string'}}},
    'echo.dump': {type: 'method', handler: 'srv', description: 'Dump.', streams: {stdout: 'optional'}},
    'echo.said': {type: 'event', description: 'Something was said.', schema: {data: {type: 'object'}}},
  },
};

const pathOf = (m: unknown) => { try { validateManifest(m); } catch (e: any) { assert.equal(e.code, 'pappai.invalid_input'); return e.data?.path; } assert.fail('accepted'); };

test('a valid manifest and invalid ones', () => {
  assert.deepEqual(validateManifest(MANIFEST), MANIFEST);
  const bad = (patch: (m: any) => void) => { const m = structuredClone(MANIFEST); patch(m); return pathOf(m); };
  assert.equal(bad(m => { delete m.features['echo.say'].handler; }), '/features/echo.say/handler');
  assert.equal(bad(m => { m.features['echo.say'].handler = 'nope'; }), '/features/echo.say/handler');
  assert.equal(bad(m => { m.features['$.bad'] = {type: 'event', description: 'x'}; }), '/features/$.bad');
  assert.equal(bad(m => { m.features['echo.dump'].handler = 'main'; }), '/features/echo.dump/streams');
  assert.equal(bad(m => { m.handlers.main.run.args = ['{{secret.token}}']; }), '/handlers/main/run/args');
  assert.equal(bad(m => { m.handlers.main.run.args = [{$json: {t: {$: 'secret.token'}}}]; }), '/handlers/main/run/args');
  assert.equal(bad(m => { m.handlers.main.run.args = [{$lit: '{{a}}', replace: {a: '{{secret.x}}'}}]; }), '/handlers/main/run/args');
  assert.equal(bad(m => { m.handlers.main.run.command = '{{input.cmd}}'; }), '/handlers/main/run/command');
  assert.equal(bad(m => { m.handlers.main.bogus = 1; }), '/handlers/main/bogus');
  for (const lease of [false, 1, '', {}]) assert.equal(bad(m => { m.features['echo.say'].lease = lease; }), '/features/echo.say/lease');
  assert.equal(bad(m => { m.features['echo.said'].lease = true; }), '/features/echo.said/lease');
  assert.equal(bad(m => { m.features.doc = {type: 'document', description: 'd', lease: true}; }), '/features/doc/lease');
  for (const lease of [true, 'Pass the destination file.']) { const m: any = structuredClone(MANIFEST); m.features['echo.say'].lease = lease; assert.deepEqual(validateManifest(m), m); }
  assert.equal(bad(m => { m.features['echo.said'].schema.data = {type: 'nonsense'}; }), '/features/echo.said/schema');
});

function world() {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-man-')), 'pappai.sqlite')));
  const out: any[] = [];
  const conn = new Connection(ctx, {nodeId: '~', owner: true}, l => out.push(JSON.parse(l)), builtinOps);
  ctx.bus.attach(conn);
  let n = 0;
  const req = async (method: string, params: unknown) => { const id = ++n; conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n')); await new Promise(r => setImmediate(r)); return out.find(m => m.id === id); };
  return {ctx, out, req};
}

test('the filters of handler subscriptions are checked', () => {
  const manifest = (sub: object) => ({handlers: {h: {run: {command: 'x'}, subscriptions: {s: sub}}}, features: {}});
  validateManifest(manifest({node: ['~/**', '!./**'], events: {'msg.*': {type: 'object', properties: {chat: {const: 5}}}, 'msg.new': true}}));
  assert.throws(() => validateManifest(manifest({events: {'msg.*': {type: 'nope'}}})), (e: any) => e.code === 'pappai.invalid_input' && e.data.path === '/handlers/h/subscriptions/s/events');
  assert.throws(() => validateManifest(manifest({events: 'msg..new'})), {code: 'pappai.invalid_input'});
  assert.throws(() => validateManifest(manifest({node: '!x'})), (e: any) => e.code === 'pappai.invalid_input' && e.data.path === '/handlers/h/subscriptions/s/node');
});

test('configure an app, contract, events and help', async () => {
  const {ctx, out, req} = world();
  const app = ctx.tree.create('~', 'app', {name: 'echo'}).id;
  assert.equal((await req('call', {node: app, method: '$.app.get'})).result.status, 'unconfigured');
  await req('subscriptions.add', {subscriptions: [{id: 'a'}]});
  assert.deepEqual((await req('call', {node: app, method: '$.app.configure', input: {manifest: MANIFEST, baseVersion: 0}})).result, {version: 1});
  assert.equal((await req('call', {node: app, method: '$.app.get'})).result.status, 'stopped');
  const names = out.filter(m => m.method === '$.event').map(m => m.params.name);
  assert.ok(names.includes('$.app.manifest.changed') && names.includes('$.app.contract.changed'));
  // The first manifest moves the APP from unconfigured to stopped: watchers of its status learn it.
  assert.deepEqual(out.filter(m => m.method === '$.event' && m.params.name === '$.lifecycle.changed').map(m => m.params.data), [{status: 'stopped'}]);
  assert.equal((await req('call', {node: app, method: '$.app.configure', input: {manifest: MANIFEST, baseVersion: 0}})).error.code, 'pappai.conflict');
  assert.deepEqual((await req('call', {node: app, method: '$.app.manifest.get'})).result, {manifest: MANIFEST, version: 1});
  const help = (await req('help', {node: app, features: 'echo.*'})).result;
  assert.equal(help['echo.say'].readOnly, true);
  assert.equal(help['echo.said'].type, 'event');
  const reader = ctx.tree.create('~', 'app', {name: 'r', permissions: [{node: true, methods: true, readOnly: true}]}).id;
  const {authorize} = await import('../src/authorize.ts');
  const {isReadOnly} = await import('../src/system.ts');
  const snap = ctx.tree.snapshot();
  assert.equal(authorize(snap, reader, {type: 'call', node: app, method: 'echo.say'}, {isReadOnly}), 'allowed');
  assert.equal(authorize(snap, reader, {type: 'call', node: app, method: 'echo.dump'}, {isReadOnly}), 'denied');
});

test('names of variables in run.env are checked with the manifest', () => {
  const run = (env: object) => ({handlers: {h: {run: {command: '/bin/true', env}}}, features: {}});
  assert.ok(validateManifest(run({TELEGRAM_TOKEN: '{{secret.t}}', _x1: 1})));
  for (const name of ['PAPPAI_TOKEN', 'A-B', '1A', '']) assert.equal(pathOf(run({[name]: 'x'})), `/handlers/h/run/env/${name}`);
  assert.throws(() => validateManifest(run({PAPPAI_TOKEN: 'x'})), /PAPPAI_ is reserved/);
});

test('hints describe a value and are never compiled', () => {
  const at = '/features/echo.say/hints';
  const pathWith = (hints: unknown, name = 'echo.say') => { const m: any = structuredClone(MANIFEST); m.features[name].hints = hints; return pathOf(m); };
  const foreign = {$schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', 'x-own': 1, properties: {at: {type: 'string', format: 'uri'}, pair: {prefixItems: [{}]}, p: {$ref: '#/$defs/none'}}};
  const m: any = structuredClone(MANIFEST);
  m.features['echo.say'].hints = {'input.arguments': {format: 'json-schema', content: foreign}, input: {format: 'typescript', content: '{text: string}'}, result: {format: 'text', content: null}};
  m.features['echo.said'].hints = {data: {format: 'text', content: 'What was said.'}};
  assert.deepEqual(validateManifest(m), m);
  assert.equal(pathOf({...MANIFEST, features: {...MANIFEST.features, 'echo.say': {...MANIFEST.features['echo.say'], schema: {input: foreign}}}}), '/features/echo.say/schema');
  assert.equal(pathWith([]), at);
  assert.equal(pathWith({output: {format: 'text', content: ''}}), `${at}/output`);
  assert.equal(pathWith({'input.': {format: 'text', content: ''}}), `${at}/input.`);
  assert.equal(pathWith({data: {format: 'text', content: ''}}), `${at}/data`);
  assert.equal(pathWith({input: {format: 'text', content: ''}}, 'echo.said'), '/features/echo.said/hints/input');
  assert.equal(pathWith({input: {content: ''}}), `${at}/input/format`);
  assert.equal(pathWith({input: {format: 'text'}}), `${at}/input/content`);
  assert.equal(pathWith({input: {format: 'text', content: '', extra: 1}}), `${at}/input/extra`);
  assert.equal(pathOf({...MANIFEST, features: {d: {type: 'document', description: 'D.', hints: {}}}}), '/features/d/hints');
});
