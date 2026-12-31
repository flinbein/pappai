import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { appWorld } from './apps-helpers.ts';
import { INTERFACES, SYSTEM_METHODS } from '../src/system.ts';
import { validateManifest } from '../src/manifest.ts';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function world() {
  const w = appWorld();
  const t = w.ctx.tree;
  const sales = t.create('~', 'team', {name: 'Sales', permissions: null}).id;
  const ana = t.create(sales, 'user', {name: 'Ana', account: 'a', permissions: [{node: '../*', discover: true}]}).id;
  const bot = t.create(sales, 'app', {name: 'bot', permissions: null}).id;
  const dev = t.create('~', 'team', {name: 'Dev'}).id;
  const help = async (params: object, as = w.owner) => (await as.req('help', params));
  return {...w, sales, ana, bot, dev, help};
}

const DEPLOY = {
  handlers: {main: {run: {command: '/bin/true'}}},
  features: {
    deploy: {type: 'document', description: 'Deployments.', doc: '# Deploy\nRun `deploy.run`.', version: '2'},
    'deploy.run': {type: 'method', handler: 'main', description: 'Run a deployment.', version: '3', doc: 'Starts it.',
      streams: {stdout: 'optional'}, schema: {input: {type: 'object'}, result: {type: 'object'}}},
    'deploy.status': {type: 'method', handler: 'main', description: 'Read the status.', readOnly: true},
    'deploy.done': {type: 'event', description: 'A deployment finished.', schema: {data: {type: 'object'}}},
    'deploy.logs.tail': {type: 'method', handler: 'main', description: 'Tail logs.'},
    other: {type: 'method', handler: 'main', description: 'Something else.', lease: 'Pass the file to export.'},
  },
};

test('help without features is a compact index of top-level entries', async () => {
  const {help, sales} = world();
  const r = (await help({node: sales})).result;
  assert.ok(r['$.node'] && r['$.members'] && r['$.permissions'] && r['$.access']);
  assert.ok(!('$.node.get' in r) && !('$.app' in r) && !('$.new' in r));
  assert.deepEqual(Object.keys(r['$.node']).sort(), ['description', 'provides', 'type', 'version']);
  assert.equal(r['$.node'].type, 'document');
  assert.equal(r['$.node'].version, '1');
  assert.deepEqual(r['$.node'].provides, {methods: 3, documents: 2, events: 3});
  assert.deepEqual(r['$.access'].provides, {events: 1});
});

test('help drills down with patterns, schemas, docs and without descriptions', async () => {
  const {help, sales, bot} = world();
  const one = (await help({node: sales, features: '$.node.*'})).result;
  assert.deepEqual(Object.keys(one).sort(), ['$.node.changed', '$.node.clone', '$.node.created', '$.node.delete', '$.node.deleted', '$.node.get', '$.node.move', '$.node.set']);
  assert.equal(one['$.node.get'].type, 'method');
  assert.equal(one['$.node.get'].readOnly, true);
  assert.ok(!('readOnly' in one['$.node.set']));
  assert.equal(typeof one['$.node.get'].description, 'string');
  assert.equal(one['$.node.changed'].type, 'event');
  assert.ok(!('schema' in one['$.node.set']) && !('doc' in one['$.node.get']));
  const s = (await help({node: sales, features: ['$.node', '$.node.set', '$.node.changed', '$.permissions.set'], schema: true, doc: true})).result;
  assert.equal(typeof s['$.node'].doc, 'string');
  assert.ok(s['$.node.set'].schema.input.properties.name);
  assert.deepEqual(s['$.node.changed'].schema.data.required, ['fields']);
  assert.ok(s['$.permissions.set'].schema.input.properties.permissions.anyOf);
  const bare = (await help({node: bot, features: '$.app.**', description: false})).result;
  assert.ok(bare['$.app.manifest.get'] && bare['$.app.contract.changed'] && !('$.app' in bare));
  for (const e of Object.values(bare) as any[]) assert.ok(!('description' in e));
  const all = (await help({node: bot, features: true})).result;
  assert.ok(all['$.app'] && all['$.app.configure'] && all['$.lifecycle.start'] && all['$.secrets.changed'] && !all['$.members']);
  assert.deepEqual((await help({node: bot, features: 'nope.**'})).result, {});
  assert.deepEqual((await help({node: bot, features: []})).result, {});
});

test('help of NODE/+ shows the creation interface', async () => {
  const {help, sales, bot} = world();
  const r = (await help({node: sales + '/+', features: true})).result;
  assert.deepEqual(Object.keys(r).sort(), ['$.new', '$.new.app', '$.new.clone', '$.new.move', '$.new.team', '$.new.user']);
  assert.deepEqual(Object.keys((await help({node: bot + '/+', features: true})).result).sort(), ['$.new', '$.new.lease']);
});

test('help of a hidden or missing node is empty; bad parameters are refused', async () => {
  const {help, open, ana, bot, dev} = world();
  assert.ok((await help({node: bot}, open(ana))).result['$.node']);
  assert.deepEqual((await help({node: dev}, open(ana))).result, {});
  assert.deepEqual((await help({node: 'nope'}, open(ana))).result, {});
  for (const bad of [{}, {node: bot, features: 5}, {node: bot, features: 'a..b'}, {node: bot, schema: 'yes'}, {node: bot, extra: 1}])
    assert.equal((await help(bad)).error.code, 'pappai.invalid_input', JSON.stringify(bad));
});

test('an APP contract mixes documents, groups and versions', async () => {
  const {help, owner, bot} = world();
  assert.deepEqual((await owner.call(bot, '$.app.configure', {manifest: DEPLOY})).result, {version: 1});
  const index = (await help({node: bot})).result;
  assert.deepEqual(index.deploy, {type: 'document', version: '2', description: 'Deployments.', provides: {methods: 3, events: 1}});
  assert.deepEqual(index.other, {type: 'method', version: '1', description: 'Something else.', lease: 'Pass the file to export.'});
  assert.ok(!('deploy.run' in index) && !('deploy.logs.tail' in index));
  const deep = (await help({node: bot, features: ['deploy', 'deploy.**'], schema: true, doc: true})).result;
  assert.equal(deep.deploy.doc, '# Deploy\nRun `deploy.run`.');
  assert.deepEqual(deep['deploy.run'], {type: 'method', version: '3', description: 'Run a deployment.', streams: {stdout: 'optional'},
    schema: {input: {type: 'object'}, result: {type: 'object'}}, doc: 'Starts it.'});
  assert.equal(deep['deploy.status'].readOnly, true);
  assert.deepEqual(deep['deploy.done'].schema, {data: {type: 'object'}});
  assert.ok(deep['deploy.logs.tail']);
  assert.deepEqual(Object.keys((await help({node: bot, features: 'deploy.*'})).result).sort(), ['deploy.done', 'deploy.run', 'deploy.status']);
});

test('the manifest accepts documents and doc, and refuses invalid ones', () => {
  validateManifest(DEPLOY);
  const bad = (patch: (m: any) => void) => {
    const m = structuredClone(DEPLOY); patch(m);
    try { validateManifest(m); } catch (e: any) { return e.data?.path; }
    assert.fail('accepted');
  };
  assert.equal(bad(m => { m.features.deploy.handler = 'main'; }), '/features/deploy/handler');
  assert.equal(bad(m => { m.features.deploy.schema = {}; }), '/features/deploy/schema');
  assert.equal(bad(m => { m.features.deploy.doc = 5; }), '/features/deploy/doc');
  assert.equal(bad(m => { m.features.deploy.type = 'page'; }), '/features/deploy/type');
});

test('call and publish check an optional version', async () => {
  const {owner, open, bot} = world();
  await owner.call(bot, '$.app.configure', {manifest: DEPLOY});
  assert.equal((await owner.req('call', {node: bot, method: '$.node.get', version: '1'})).result.id, bot);
  assert.equal((await owner.req('call', {node: bot, method: '$.node.get', version: '2'})).error.code, 'pappai.version_mismatch');
  assert.equal((await owner.req('call', {node: bot, method: 'deploy.run', version: '1'})).error.code, 'pappai.version_mismatch');
  assert.equal((await owner.req('call', {node: bot, method: 'other', version: '2'})).error.code, 'pappai.version_mismatch');
  assert.equal((await owner.req('call', {node: bot, method: 'other', version: 1})).error.code, 'pappai.invalid_input');
  // A matching version reaches the APP (stopped here).
  assert.equal((await owner.req('call', {node: bot, method: 'deploy.run', version: '3'})).error.code, 'pappai.app_stopped');
  const self = open(bot);
  assert.equal((await self.req('publish', {event: 'deploy.done', version: '2'})).error.code, 'pappai.version_mismatch');
  assert.deepEqual((await self.req('publish', {event: 'deploy.done', version: '1'})).result, {});
});

test('a wrong method name says so, and names a near one, to a caller that may read the help', async () => {
  const {ctx, owner, open, ana, bot, dev} = world();
  await owner.call(bot, '$.app.configure', {manifest: DEPLOY});
  const denied = async (method: string, node = bot) => (await open(ana).req('call', {node, method})).error;
  assert.deepEqual(await denied('run'), {code: 'pappai.permission_denied', message: `Not allowed to call run on ${bot}. It has no such method; did you mean deploy.run?`});
  assert.equal((await denied('logs.tail')).message, `Not allowed to call logs.tail on ${bot}. It has no such method; did you mean deploy.logs.tail?`);
  assert.equal((await denied('fly')).message, `Not allowed to call fly on ${bot}. It has no such method`);
  assert.equal((await denied('done')).message, `Not allowed to call done on ${bot}. It has no such method`, 'an event is not called');
  assert.equal((await denied('deploy.run')).message, `Not allowed to call deploy.run on ${bot}`);
  assert.equal((await denied('$.node.fly')).code, 'pappai.not_found');
  // Without the right to its help a caller learns nothing about the node.
  const hidden = ctx.tree.create(dev, 'app', {name: 'hidden', permissions: null}).id;
  await owner.call(hidden, '$.app.configure', {manifest: DEPLOY});
  assert.equal((await denied('run', hidden)).message, `Not allowed to call run on ${hidden}`);
  assert.equal((await denied('run', 'nope')).message, 'Not allowed to call run on nope');
  assert.equal((await owner.req('call', {node: bot, method: 'run'})).error.message, `Unknown method run on ${bot}; did you mean deploy.run?`);
});

test('every system method and every emitted system event is in the interface table', () => {
  for (const [name, m] of Object.entries(SYSTEM_METHODS)) {
    const iface = Object.keys(INTERFACES).filter(i => name.startsWith(i + '.')).sort((a, b) => b.length - a.length)[0];
    assert.ok(iface, `${name} has no interface`);
    const spec = INTERFACES[iface];
    assert.equal(!!spec.plus, !!m.plus, name);
    for (const t of m.types) assert.ok(spec.types.includes(t), `${name}: ${t} not in ${iface}`);
    assert.ok(typeof spec.methods[name] === 'string' && spec.methods[name].length > 0, `${name} has no description`);
  }
  for (const spec of Object.values(INTERFACES)) for (const name of Object.keys(spec.methods)) assert.ok(SYSTEM_METHODS[name], `${name} is not a method`);
  const listed = new Set(Object.values(INTERFACES).flatMap(i => Object.keys(i.events)));
  const emitted = new Set<string>();
  for (const f of readdirSync(join(root, 'src')).filter(f => f.endsWith('.ts')))
    for (const m of readFileSync(join(root, 'src', f), 'utf8').matchAll(/emit\([^,()]+,\s*'(\$\.[\w.]+)'/g)) emitted.add(m[1]);
  assert.ok(emitted.size > 10);
  for (const e of emitted) assert.ok(listed.has(e), `${e} is emitted but not listed`);
  for (const e of listed) assert.ok(emitted.has(e), `${e} is listed but never emitted`);
});

test('help shows that a method accepts a lease', async () => {
  const {help, bot, owner} = world();
  await owner.call(bot, '$.app.configure', {manifest: DEPLOY});
  const r = (await help({node: bot, features: true})).result;
  assert.equal(r.other.lease, 'Pass the file to export.');
  assert.ok(!('lease' in r['deploy.run']));
});

test('hints are shown with the schemas, also without one', async () => {
  const {help, owner, bot} = world();
  const hints = {'input.arguments': {format: 'json-schema', content: {type: 'object', properties: {at: {type: 'string', format: 'date-time'}}}}};
  const manifest = {handlers: {main: {run: {command: '/bin/true'}}}, features: {a: {type: 'method', handler: 'main', description: 'A.', hints}}};
  assert.deepEqual((await owner.call(bot, '$.app.configure', {manifest})).result, {version: 1});
  assert.ok(!('hints' in (await help({node: bot, features: 'a'})).result.a));
  const {a} = (await help({node: bot, features: 'a', schema: true})).result;
  assert.deepEqual([a.hints, 'schema' in a], [hints, false]);
});
