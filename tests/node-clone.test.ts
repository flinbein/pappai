import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { ManifestSources } from '../src/manifest-sources.ts';
import { cloneNode } from '../src/node-clone.ts';
import { proxyProgram } from '../src/proxy-events/model.mjs';
import { Store } from '../src/store.ts';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const sources = new ManifestSources(store, {
    hasRunner: name => name === 'process',
    isPersistentRunning: () => false,
    apply: (id, manifest) => store.setManifest(id, manifest),
    changed() {},
    failed() {},
  });
  t.after(() => { sources.close(); db.close(); });
  const source = store.create('~', 'team', {name:'Source', permissions:null});
  const target = store.create('~', 'team', {name:'Target', permissions:null});
  return {db, store, sources, source, target};
}

const legacy = (env: Record<string, unknown> = {}) => ({
  run:{type:'process', settings:{command:'echo', cwd:process.cwd(), features:{}, env}},
  executors:{mode:'oneShot'},
});

test('clones configuration and remaps internal policy, profile and membership references', t => {
  const {db, store, source, target} = fixture(t);
  const child = store.create(source.id, 'team', {name:'Child'});
  const profile = store.create(child.id, 'profile', {name:'Internal profile'});
  const external = store.create('~', 'profile', {name:'External profile'});
  const app = store.create(child.id, 'app', {name:'Bound APP', profile:profile.id,
    manifest:{...legacy(), subscriptions:[{node:profile.id, caughtBy:source.id + '/**', events:'ready'}]}});
  const second = store.create(source.id, 'app', {name:'Second APP', profile:external.id, manifest:legacy()});
  const user = store.create(child.id, 'user', {name:'u@example.test', email:'u@example.test'});
  const client = store.create(user.id, 'client', {name:'Client'});
  store.manage('~', profile.id, '$.profile.scope.set', {scope:[app.id, external.id]});
  store.manage('~', source.id, '$.permissions.set', {permissions:[{
    node:['!' + app.id, child.id + '/&', user.id, true],
    methods:{call:{type:'object', properties:{node:{node:profile.id}, literal:{const:{node:profile.id}}}}},
  }]});
  db.prepare('INSERT INTO migrated_profile_methods VALUES(?,?)').run(source.id, JSON.stringify([{node:profile.id, methods:'connect'}]));
  for (const [team, member] of [[source.id, app.id], [child.id, profile.id], [source.id, external.id],
    [source.id, user.id], [target.id, profile.id]]) db.prepare('INSERT INTO team_members VALUES(?,?)').run(team, member);
  store.setSubscriptions(app.id, [{id:'manual', node:child.id, caughtBy:second.id, events:'event', description:second.id}]);
  store.setStatus(app.id, 'error', 'Source issue');
  store.setStatus(profile.id, 'working');
  store.setHttpName(app.id, 'unique-name');

  const {id, nodes} = cloneNode(store, source.id, target.id);
  assert.equal(nodes.length, 5);
  const [copy, childCopy, profileCopy, appCopy, secondCopy] =
    ['Source', 'Child', 'Internal profile', 'Bound APP', 'Second APP'].map(name => nodes.find(item => item.name === name)!);
  assert.equal(copy.id, id);
  assert.equal(copy.parentId, target.id);
  assert.equal(copy.status, 'working');
  assert.equal(childCopy.parentId, copy.id);
  assert.equal(appCopy.parentId, childCopy.id);
  assert.equal(appCopy.profile, profileCopy.id);
  assert.equal(secondCopy.profile, external.id);
  assert.equal(profileCopy.status, 'stopped');
  assert.equal(appCopy.status, 'stopped');
  assert.equal(appCopy.lastIssue, null);
  assert.equal(appCopy.httpName, null);
  assert.equal(store.getByHttpName('unique-name')?.id, app.id);
  assert.deepEqual(profileCopy.scope, [appCopy.id, external.id]);
  assert.deepEqual(copy.permissions, [{
    node:['!' + appCopy.id, childCopy.id + '/&', user.id, true],
    methods:{call:{type:'object', properties:{node:{node:profileCopy.id}, literal:{const:{node:profile.id}}}}},
  }]);
  assert.deepEqual(store.manage('~', copy.id, '$.permissions.get', {}).result.migratedProfileMethods,
    [{node:profileCopy.id, methods:'connect'}]);
  assert.deepEqual(store.getSubscriptions(appCopy.id),
    [{id:'manual', node:childCopy.id, caughtBy:secondCopy.id, events:'event', description:second.id}]);
  assert.deepEqual((appCopy.manifest as any).subscriptions, [{node:profileCopy.id, caughtBy:copy.id + '/**', events:'ready'}]);
  assert.deepEqual(store.manage('~', copy.id, '$.team.members.list', {}).result, [appCopy.id]);
  assert.deepEqual(store.manage('~', childCopy.id, '$.team.members.list', {}).result, [profileCopy.id]);
  assert.deepEqual(store.manage('~', profileCopy.id, '$.memberships.list', {}).result, [childCopy.id]);
  assert.equal(store.get(client.id)?.parentId, user.id);
});

test('strips saved and applied inline secrets while preserving public options and runner choice', t => {
  const {db, store, sources, source, target} = fixture(t);
  const app = store.create(source.id, 'app', {name:'Legacy App', manifest:legacy({TOKEN:{secret:'applied-token'}, PLAIN:'public'})});
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(app.id,
    JSON.stringify({manifest:legacy({TOKEN:{secret:'saved-token'}, PLAIN:'public'})}), 1);
  db.prepare('INSERT INTO app_run_choices VALUES(?,?,?,?,?)').run(app.id, 'legacy', 'process',
    JSON.stringify({actor:'~', explicit:true}), JSON.stringify({hidden:{value:'old-secret-option',secret:true}, public:{value:'work',secret:false}}));

  const {id, nodes:[copy]} = cloneNode(store, app.id, target.id);
  const resolved = sources.system('~', copy, '$.app.manifest.get', {}).result;
  assert.deepEqual(resolved, {manifest:legacy({PLAIN:'public'})});
  assert.deepEqual(copy.manifest, legacy({PLAIN:'public'}));
  const choice = db.prepare('SELECT * FROM app_run_choices WHERE appId=?').get(id);
  assert.deepEqual({...choice}, {appId:id, configuration:'legacy', runner:'process', authority:JSON.stringify({clone:{configuration:'legacy',runner:'process'}}),
    options:JSON.stringify({public:{value:'work',secret:false}})});
  assert.equal(sources.diagnosticSecrets(id).length, 0);
  assert.equal(sources.diagnosticSecrets(app.id).length, 2);
});

test('snapshots file configuration without retaining a path or allowing latent secrets to reappear', t => {
  const {db, store, sources, source, target} = fixture(t);
  const app = store.create(source.id, 'app', {name:'File APP', manifest:legacy({FILE_TOKEN:{secret:'base-token'}})});
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(app.id,
    JSON.stringify({file:'/workspace/app/manifest.json', override:{run:{settings:{env:{OVERRIDE_TOKEN:{secret:'override-token'}}}}}}), 1);

  const {nodes:[copy]} = cloneNode(store, app.id, target.id);
  assert.deepEqual(sources.system('~', copy, '$.app.manifest.get', {}).result, {manifest:legacy()});
  assert.deepEqual(copy.manifest, legacy());
  assert.deepEqual({...db.prepare('SELECT allowLinks FROM manifest_sources WHERE appId=?').get(copy.id)}, {allowLinks:0});
  assert.equal(sources.system('~', app, '$.app.manifest.get', {}).result.file, '/workspace/app/manifest.json');
});

test('named file snapshots keep all recipes and remove secret options even when the saved sensitivity is stale', t => {
  const {db, store, sources, source, target} = fixture(t);
  const application = {
    options:{token:{type:'text',secret:true}, greeting:{type:'text'}},
    run:{
      first:{settings:{cwd:'.', rpc:{command:'echo',cwd:'./script'},features:{}},executors:{mode:'oneShot'}},
      second:{settings:{cwd:process.cwd(),features:{}},executors:{mode:'oneShot'}},
    },
  };
  const id = store.create(source.id, 'app', {name:'Named',
    manifest:{configuration:'first', template:application.run.first, run:{type:'process', settings:{features:{}}}, executors:{mode:'oneShot'}}}).id;
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(id, JSON.stringify({file:'/workspace/pkg/manifest.json'}), 1);
  db.prepare('INSERT INTO app_run_choices VALUES(?,?,?,?,?)').run(id, 'first', 'process', '{}',
    JSON.stringify({token:{value:'was-public', secret:false}, greeting:{value:'hello', secret:false}}));

  const snapshots = cloneNode(store, id, target.id, {fileManifest:() => application});
  const copy = snapshots.nodes[0];
  const saved = sources.system('~', copy, '$.app.manifest.get', {}).result.manifest;
  assert.deepEqual(Object.keys(saved.run), ['first','second']);
  assert.deepEqual(saved.options, application.options);
  assert.equal(saved.run.first.settings.rpc.cwd.endsWith(process.platform === 'win32' ? '\\workspace\\pkg\\script' : '/workspace/pkg/script'), true);
  assert.deepEqual((copy.manifest as any).template, saved.run.first);
  assert.deepEqual({...db.prepare('SELECT authority,options FROM app_run_choices WHERE appId=?').get(copy.id)}, {
    authority:JSON.stringify({clone:{configuration:'first',runner:'process'}}),
    options:JSON.stringify({greeting:{value:'hello',secret:false}}),
  });
});

test('rejects invalid endpoints and rolls back an entire branch on a copy failure', t => {
  const {db, store, source, target} = fixture(t);
  const user = store.create(source.id, 'user', {name:'u@example.test', email:'u@example.test'});
  const app = store.create(source.id, 'app', {name:'Unavailable file',
    manifest:{configuration:'first', run:{type:'process', settings:{features:{}}}, executors:{mode:'oneShot'}}});
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(app.id, JSON.stringify({file:'/workspace/unavailable.json'}), 0);
  assert.throws(() => cloneNode(store, '~', target.id), /source/i);
  assert.throws(() => cloneNode(store, user.id, target.id), /source/i);
  assert.throws(() => cloneNode(store, app.id, '~'), /target/i);
  assert.throws(() => cloneNode(store, source.id, target.id), /file manifest/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE parentId=?').get(target.id)?.count, 0);
  assert.equal(store.get(app.id)?.parentId, source.id);
});

test('remaps generated proxy recipe targets and retains literals and custom commands', t => {
  const {db, store, sources, source, target} = fixture(t);
  const destination = store.create(source.id, 'app', {name:'Destination', manifest:legacy()});
  const rules = [{name:'Forward', when:'true', target:destination.id, method:'receive', data:JSON.stringify(destination.id)}];
  const recipe = (program: string) => ({
    settings:{rpc:{command:'jq', cwd:process.cwd(), args:['-nc','--unbuffered',program]}, features:{}},
    templateData:{template:'proxyEvents',version:1,rules},
    executors:{mode:'oneShot'},
  });
  const generated = recipe(proxyProgram(rules));
  const custom = recipe(proxyProgram(rules) + ' ');
  const app = store.create(source.id, 'app', {name:'Proxy',
    manifest:{configuration:'route', template:generated, run:{type:'process', settings:{features:{}}}, executors:generated.executors}});
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(app.id,
    JSON.stringify({manifest:{run:{route:generated, custom}}}), 0);

  const {nodes} = cloneNode(store, source.id, target.id);
  const copiedDestination = nodes.find(node => node.name === 'Destination')!;
  const copy = nodes.find(node => node.name === 'Proxy')!;
  const {run} = sources.system('~', copy, '$.app.manifest.get', {}).result.manifest;
  const rewrittenRules = [{...rules[0], target:copiedDestination.id}];
  assert.deepEqual(run.route.templateData.rules, rewrittenRules);
  assert.equal(run.route.settings.rpc.args[2], proxyProgram(rewrittenRules));
  assert.deepEqual((copy.manifest as any).template, run.route);
  assert.deepEqual(run.custom, custom);
});
