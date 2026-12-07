import { createService } from '../src/server.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {systemContract} from '../src/system-contract/index.ts';
import type {NodeType} from '../src/permits.ts';

// Listing a shared service is a promise to clients that have already learned its
// complete interface from a different node.
const serviceNames: Record<NodeType, string[]> = {
  workspace: ['node','workspace', 'children', 'runners'],
  team: ['node', 'permissions', 'effectivePermissions', 'children', 'memberships'],
  user: ['node', 'lifecycle', 'permissions', 'effectivePermissions', 'memberships', 'user'],
  app: ['node', 'lifecycle', 'permissions', 'effectivePermissions', 'memberships', 'app'],
  profile: ['node', 'lifecycle', 'permissions', 'effectivePermissions', 'memberships', 'profile'],
  client: ['node', 'lifecycle', 'permissions', 'effectivePermissions'],
  membership: ['node', 'lifecycle', 'permissions', 'effectivePermissions', 'membership'],
};

test('every node advertises complete, documented system interfaces', () => {
  const seen = new Map();
  for (const type of Object.keys(serviceNames) as NodeType[]) {
    const contract = systemContract(type);
    const roots = [...contract.keys()].filter(name => name.split('.').length === 2);
    assert.deepEqual(roots.sort(), serviceNames[type].map(name => '$.' + name).sort());
    for (const name of roots) {
      assert.equal(contract.get(name)?.type, 'document', name);
      const service = [...contract].filter(([key]) => key !== '$.children.createMembership' &&
        (key === name || key.startsWith(name + '.')));
      if (seen.has(name)) assert.deepEqual(service, seen.get(name), name);
      seen.set(name, service);
    }
    for (const [name, entry] of contract) {
      assert.ok(entry.description && entry.doc && entry.version, name);
      if (name.split('.').length > 2)
        assert.equal(contract.get(name.slice(0, name.lastIndexOf('.')))?.type, 'document', name);
      if (entry.type === 'method') {
        assert.ok(entry.schema?.input && entry.schema?.output && entry.input && entry.output, name);
      } else if (entry.type === 'event') {
        assert.ok(entry.schema?.data && entry.data, name);
      }
    }
  }
});

test('management schemas describe the entire replacement or change payload', () => {
  const permit = systemContract('app').get('$.permissions.set')!.input!;
  assert.equal(permit({permissions: null}), true);
  assert.equal(permit({permissions: [{node: ['!~', true], membership:true, methods: {'$.children.createMembership': {
    properties: {target: {node: './**', nodeType: 'user'}},
  }}}]}), true);
  assert.equal(systemContract('app').has('$.subscriptions.get'),false);
  const set = systemContract('app').get('$.app.manifest.set')!.input!;
  const main={settings:{},options:{format:{type:'enum',values:['json']}}};
  assert.ok(set({source:{manifest:{main},templates:{main:{runner:'process',template:'commandMethods'}}}}));
  assert.ok(set({source:{file:'/workspace/app.json'}}));
  assert.equal(set({source:{file:'app.json'}}),false);
  assert.equal(set({source:{file:'/workspace/../app.json'}}),false);
  assert.equal(set({source:{manifest:{main:{...main,executors:{mode:'oneShot'}}}}}),false);
  assert.equal(set({source:{manifest:{main:{settings:{},options:{token:{type:'text',secret:true,default:'value'}}}}}}),false);
  const start = systemContract('profile').get('$.lifecycle.start')!.input!;
  assert.equal(start({force: true}), false);
  const member = systemContract('team').get('$.children.createMembership')!.input!;
  assert.equal(member({target: 'someone'}), true);
  assert.equal(member({target: 'someone', name:'Label'}), true);
  assert.equal(member({appId: 'someone'}), false);
  assert.equal(systemContract('workspace').has('$.children.createMembership'), false);
});

test('help schemas describe actual responses on each supported node type', async t => {
  const db = new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost'});
  t.after(async()=>{await service.close(); db.close();});
  await service.initialized;
  const {controller,store}=service;
  const admin = store.ensureAdmin('admin@example.org');
  const manifest = {run: {type: 'process', settings: {command: 'node', cwd: process.cwd(), features: {}}}, executors: {mode: 'oneShot'}};
  const app = store.create('~', 'app', {name: 'example', manifest});
  const team = store.create('~', 'team', {name: 'example'});
  const profile = store.create('~', 'profile', {name: 'example'});
  const membership = store.create(team.id, 'membership', {target:profile.id});
  const client = store.create(admin.id, 'client', {name:'Example client'});
  for (const node of [store.get('~')!, team, admin, app, profile, membership, client]) {
    const entries = systemContract(node.type);
    const help = controller.help(admin.id, {node: node.id, features: true, doc: true, schema: true});
    for (const [name, entry] of entries) {
      assert.equal(help[name].doc, entry.doc, name);
      assert.deepEqual(help[name].schema, entry.schema, name);
      if (!entry.output || !/\.(get|getApplied|list)$/.test(name)) continue;
      const result = await controller.call(admin.id, {node: node.id, method: name});
      assert.equal(entry.output(result), true, name + ' ' + JSON.stringify(result));
    }
  }
});
