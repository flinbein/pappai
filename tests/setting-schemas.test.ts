import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Ajv } from 'ajv';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { validateManifest } from '../src/manifest.ts';
import { builtinOps } from '../src/ops.ts';
import { validateRules } from '../src/rules.ts';
import { manifestSchema, permissionsSchema } from '../src/setting-schemas.ts';

const ajv = new Ajv({strict: false});

test('help publishes descriptive schemas for permission rules and the manifest', async () => {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-sch-')), 'pappai.sqlite')));
  const app = ctx.tree.create('~', 'app', {name: 'a'}).id;
  const out: any[] = [];
  const conn = new Connection(ctx, {nodeId: '~', owner: true}, l => out.push(JSON.parse(l)), builtinOps);
  conn.receive(Buffer.from(JSON.stringify({id: 1, method: 'help', params: {node: app, features: '$.**', schema: true}}) + '\n'));
  await new Promise(r => setImmediate(r));
  const methods = out.find(m => m.id === 1).result;
  assert.deepEqual(methods['$.permissions.set'].schema.input.properties.permissions, permissionsSchema);
  assert.deepEqual(methods['$.app.configure'].schema.input.properties.manifest, manifestSchema);
});

// Values the controller's own checks accept must match the published schemas, so forms never refuse a valid value.
const RULES = [
  null, [],
  [{node: '~/**', methods: true, events: true, discover: true, checkPermissions: true}],
  [{node: './*', methods: ['$.node.get', '$.files.*'], readOnly: true}, {node: ['./*', '!~'], deny: true, methods: ['!$.**', true]}],
  [{node: ['./*', '..', true], methods: {'deploy.*': {type: 'object', properties: {dryRun: {const: true}}}, 'x': true}}],
  [{node: '@', membership: true}, {node: '~', lease: true, network: true, http: true}],
  [{node: '..', events: 'deploy.*', lease: {type: 'object'}}],
];
const MANIFESTS = [
  {handlers: {}, features: {}},
  {handlers: {main: {run: {command: '/bin/sh', args: ['-c', 'echo {{input.x}}'], env: {A: '{{secret.token}}'}, cwd: '/tmp', stdout: 'json',
    tempFiles: {'/tmp/cfg.json': {content: {$json: {a: 1}}}}}, persistent: false, concurrency: 2, queue: 4, timeoutMs: 5000, onFailure: 'error', inheritEnv: ['PATH']}},
   features: {run: {type: 'method', handler: 'main', description: 'Run.', version: '1', readOnly: true, timeoutMs: null,
     schema: {input: {type: 'object'}, result: {type: 'object'}}}, done: {type: 'event', description: 'Done.', doc: 'When it is done.', schema: {data: {type: 'object'}}},
     runs: {type: 'method', handler: 'main', description: 'Any lease.', lease: true}, send: {type: 'method', handler: 'main', description: 'Send.', lease: 'The file to send.'},
     run2: {type: 'document', description: 'About running.', doc: '# Run', version: '2'}}},
  {handlers: {web: {run: {command: '/usr/bin/node', stdin: '{{input}}'}, persistent: true, autorun: true, http: true, inheritEnv: false,
    subscriptions: {s1: {node: '~/**', events: 'deploy.*'}}}},
   features: {tail: {type: 'method', handler: 'web', description: 'Tail.', streams: {stdin: 'optional', stdout: 'required'}}}},
];

test('every value the checks accept matches the published schemas', () => {
  const rules = ajv.compile(permissionsSchema), manifest = ajv.compile(manifestSchema);
  for (const r of RULES) {
    validateRules(r);
    assert.ok(rules(r), `${JSON.stringify(r)}: ${ajv.errorsText(rules.errors)}`);
  }
  for (const m of MANIFESTS) {
    validateManifest(m);
    assert.ok(manifest(m), `${JSON.stringify(m)}: ${ajv.errorsText(manifest.errors)}`);
  }
});
