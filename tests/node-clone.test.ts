import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initializeAuth } from '../src/auth.ts';
import { ManifestSources } from '../src/manifest-sources.ts';
import { cloneNode } from '../src/node-clone.ts';
import { processRunConfigurationSchema } from '../src/manifest.ts';
import { Store } from '../src/store.ts';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const sources = new ManifestSources(store, {
    configurations: () => [{name:'process',schema:processRunConfigurationSchema}],
    isPersistentRunning: () => false,
    apply: (id, manifest) => store.setManifest(id, manifest),
    changed() {},
    failed() {},
  });
  t.after(() => { sources.close(); db.close(); });
  const source = store.create('~', 'team', {name:'Source', permissions:null});
  const target = store.create('~', 'team', {name:'Target', permissions:null});
  const call = (id: string, method: string, data = {}) => sources.system('~',store.get(id)!,method,data).result;
  return {db, store, sources, source, target, call};
}

test('clones configuration and remaps internal policy, profile and membership references', t => {
  const {store, source, target, call} = fixture(t);
  const child = store.create(source.id, 'team', {name:'Child'});
  const profile = store.create(child.id, 'profile', {name:'Internal profile'});
  const external = store.create('~', 'profile', {name:'External profile'});
  const {id:appId}=call(child.id,'$.children.createApp',{name:'Bound APP',profile:profile.id,source:{manifest:{worker:{settings:{
    persistent:{watcher:{command:'echo',subscriptions:{
      incoming:{node:profile.id,events:{ready:{type:'object',properties:{node:{node:profile.id},literal:{const:profile.id}}}}},
    }}},
    triggers:[{node:[profile.id,external.id],events:'ready',run:{command:'echo',args:[profile.id],
      subscriptions:{after:{node:profile.id,events:'done'}}}}],
  }}}}});
  const app=store.get(appId)!;
  const {id:secondId}=call(source.id,'$.children.createApp',{name:'Second APP',profile:external.id});
  const second=store.get(secondId)!;
  const user = store.create(child.id, 'user', {name:'u@example.test', email:'u@example.test'});
  const client = store.create(user.id, 'client', {name:'Client'});
  const memberApp = store.create(source.id, 'membership', {name:'App member', target:app.id, permissions:null});
  const memberProfile = store.create(child.id, 'membership', {name:'Profile member', target:profile.id});
  const memberExternal = store.create(source.id, 'membership', {name:'External member', target:external.id});
  const memberUser = store.create(source.id, 'membership', {name:'User member', target:user.id});
  store.create(target.id, 'membership', {name:'Outside link', target:profile.id});
  store.setStatus(memberApp.id, 'working');
  store.setStatus(user.id, 'working');
  store.manage('~', profile.id, '$.profile.scope.set', {scope:[app.id, external.id]});
  store.manage('~', source.id, '$.permissions.set', {permissions:[{
    node:['!' + app.id, child.id + '/*/&', memberUser.id + '/&/..', user.id, true],
    methods:{call:{type:'object', properties:{node:{node:profile.id}, literal:{const:{node:profile.id}}}}},
  }]});
  store.setStatus(app.id, 'error', 'Source issue');
  store.setStatus(profile.id, 'working');
  store.manage('~',profile.id,'$.node.setIcon',{icon:'🧪'});
  store.setHttpName(app.id, 'unique-name');

  const {id, nodes} = cloneNode(store, source.id, target.id);
  assert.equal(nodes.length, 10);
  const named = (name: string) => nodes.find(item => item.name === name)!;
  const [copy, childCopy, profileCopy, appCopy, secondCopy, userCopy] =
    ['Source', 'Child', 'Internal profile', 'Bound APP', 'Second APP', user.name].map(named);
  assert.equal(copy.id, id);
  assert.equal(copy.parentId, target.id);
  assert.equal(copy.status, 'working');
  assert.equal(childCopy.parentId, copy.id);
  assert.equal(appCopy.parentId, childCopy.id);
  assert.equal(appCopy.profile, profileCopy.id);
  assert.equal(secondCopy.profile, external.id);
  assert.equal(profileCopy.status, 'stopped');
  assert.equal(profileCopy.icon,'🧪');
  assert.equal(appCopy.status, 'stopped');
  assert.equal(appCopy.lastIssue, null);
  assert.equal(appCopy.httpName, null);
  assert.equal(store.getByHttpName('unique-name')?.id, app.id);
  assert.deepEqual(profileCopy.scope, [appCopy.id, external.id]);
  assert.deepEqual(copy.permissions, [{
    node:['!' + appCopy.id, childCopy.id + '/*/&', named(memberUser.name).id + '/&/..', userCopy.id, true],
    methods:{call:{type:'object', properties:{node:{node:profileCopy.id}, literal:{const:{node:profile.id}}}}},
  }]);
  assert.deepEqual(store.manage('~', copy.id, '$.permissions.get', {}).result, {permissions:copy.permissions});
  const settings=call(appCopy.id,'$.app.manifest.get').manifest.worker.settings;
  assert.deepEqual(settings.persistent.watcher.subscriptions.incoming,{
    node:profileCopy.id,events:{ready:{type:'object',properties:{node:{node:profileCopy.id},literal:{const:profile.id}}}},
  });
  assert.deepEqual(settings.triggers[0].node,[profileCopy.id,external.id]);
  assert.deepEqual(settings.triggers[0].run.subscriptions.after,{node:profileCopy.id,events:'done'});
  assert.deepEqual(settings.triggers[0].run.args,[profile.id]);
  assert.deepEqual(call(appCopy.id,'$.app.manifest.getApplied').worker.settings,settings);
  assert.equal(named(memberApp.name).targetId, appCopy.id);
  assert.equal(named(memberApp.name).parentId, copy.id);
  assert.equal(named(memberApp.name).status, 'stopped');
  assert.equal(named(memberApp.name).permissions, null);
  assert.equal(named(memberProfile.name).targetId, profileCopy.id);
  assert.equal(named(memberProfile.name).parentId, childCopy.id);
  assert.equal(named(memberExternal.name).targetId, external.id);
  assert.equal(named(memberUser.name).targetId, userCopy.id);
  assert.equal(userCopy.email, user.email);
  assert.equal(userCopy.status, 'stopped');
  assert.equal(userCopy.parentId, childCopy.id);
  assert.equal(nodes.some(node => node.type === 'client'), false);
  assert.equal(store.get(client.id)?.parentId, user.id);
});

test('strips saved inline secrets while preserving declarations, public options and runner choice', t => {
  const {db, store, sources, source, target, call} = fixture(t);
  const manifest={worker:{options:{hidden:{type:'text',secret:true},public:{type:'text'}},settings:{
    persistent:{watcher:{command:'echo',env:{TOKEN:{from:'options',select:'/hidden'}}}},
  }}};
  const {id:appId}=call(source.id,'$.children.createApp',{name:'Inline APP',source:{manifest}});
  const app=store.get(appId)!;
  call(app.id,'$.app.options.set',{values:{hidden:'private',public:'work'}});

  const {id, nodes:[copy]} = cloneNode(store, app.id, target.id);
  const resolved = sources.system('~', copy, '$.app.manifest.get', {}).result;
  assert.deepEqual(resolved, {manifest});
  assert.deepEqual(call(copy.id,'$.app.manifest.getApplied'),manifest);
  const choice = db.prepare('SELECT * FROM app_run_choices WHERE appId=?').get(id);
  assert.deepEqual({...choice}, {appId:id, configuration:'worker', runner:'process', authority:JSON.stringify({clone:{configuration:'worker',runner:'process'}}),
    options:JSON.stringify({public:{value:'work',secret:false}})});
  assert.equal(sources.diagnosticSecrets(id).length, 0);
  assert.equal(sources.diagnosticSecrets(app.id).length, 1);
});

test('a file snapshot uses the current source and drops the stale applied configuration', t => {
  const {db, store, source, target, call} = fixture(t);
  const stale={settings:{cwd:'.',queue:{slots:1}}};
  const app = store.create(source.id, 'app', {name:'File APP',
    manifest:{configuration:'worker',template:stale,run:{type:'process',settings:{features:{}}},executors:{mode:'oneShot'}}});
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(app.id,
    JSON.stringify({file:'/workspace/app/manifest.json'}), 1);

  const manifest={worker:{settings:{cwd:'.',queue:{slots:2}}}};
  const {nodes:[copy]} = cloneNode(store, app.id, target.id, {fileManifest:()=>manifest});
  assert.deepEqual(call(copy.id,'$.app.manifest.get'),{manifest:{
    worker:{settings:{cwd:resolve('/workspace/app'),queue:{slots:2}}},
  }});
  assert.deepEqual(call(copy.id,'$.app.manifest.getApplied'),{});
  assert.deepEqual({...db.prepare('SELECT allowLinks FROM manifest_sources WHERE appId=?').get(copy.id)}, {allowLinks:0});
  assert.equal(call(app.id,'$.app.manifest.get').file, '/workspace/app/manifest.json');
});

test('named file snapshots keep all recipes and remove secret options even when the saved sensitivity is stale', t => {
  const {db, store, sources, source, target} = fixture(t);
  const application = {
    first:{options:{token:{type:'text',secret:true}, greeting:{type:'text'}},
      settings:{cwd:'.',persistent:{main:{command:'echo',cwd:'./script'}}}},
    second:{settings:{cwd:process.cwd()}},
  };
  const id = store.create(source.id, 'app', {name:'Named',
    manifest:{configuration:'first', template:application.first, run:{type:'process', settings:{features:{}}}, executors:{mode:'oneShot'}}}).id;
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(id, JSON.stringify({file:'/workspace/pkg/manifest.json'}), 1);
  db.prepare('INSERT INTO app_run_choices VALUES(?,?,?,?,?)').run(id, 'first', 'process', '{}',
    JSON.stringify({token:{value:'was-public', secret:false}, greeting:{value:'hello', secret:false}}));

  const snapshots = cloneNode(store, id, target.id, {fileManifest:() => application});
  const copy = snapshots.nodes[0];
  const saved = sources.system('~', copy, '$.app.manifest.get', {}).result.manifest;
  assert.deepEqual(Object.keys(saved), ['first','second']);
  assert.deepEqual(saved.first.options, application.first.options);
  assert.equal(saved.first.settings.persistent.main.cwd, resolve('/workspace/pkg/script'));
  assert.deepEqual((copy.manifest as any).template, saved.first);
  assert.deepEqual({...db.prepare('SELECT authority,options FROM app_run_choices WHERE appId=?').get(copy.id)}, {
    authority:JSON.stringify({clone:{configuration:'first',runner:'process'}}),
    options:JSON.stringify({greeting:{value:'hello',secret:false}}),
  });
});

test('rejects invalid endpoints and rolls back an entire branch on a copy failure', t => {
  const {db, store, source, target} = fixture(t);
  const user = store.create(source.id, 'user', {name:'u@example.test', email:'u@example.test'});
  const client = store.create(user.id, 'client', {name:'Client'});
  const app = store.create(source.id, 'app', {name:'Unavailable file',
    manifest:{configuration:'first', run:{type:'process', settings:{features:{}}}, executors:{mode:'oneShot'}}});
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,?)').run(app.id, JSON.stringify({file:'/workspace/unavailable.json'}), 0);
  assert.throws(() => cloneNode(store, '~', target.id), /source/i);
  assert.throws(() => cloneNode(store, client.id, target.id), /source/i);
  assert.throws(() => cloneNode(store, app.id, '~'), /target/i);
  assert.throws(() => cloneNode(store, source.id, target.id), /file manifest/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE parentId=?').get(target.id)?.count, 0);
  assert.equal(store.get(app.id)?.parentId, source.id);
});

test('clones a standalone USER with its email and permissions and without CLIENT children', t => {
  const {db, store, source, target} = fixture(t);
  initializeAuth(db);
  const user = store.create(source.id, 'user', {name:'User', email:'user@example.test'});
  store.manage('~', user.id, '$.permissions.set', {permissions:[{node:user.id, discover:true}]});
  store.create(user.id, 'client', {name:'Client'});
  store.setStatus(user.id, 'working');
  const expires = Date.now() + 60_000;
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?)').run('passkey-id', user.id, Buffer.alloc(16), 0);
  db.prepare('INSERT INTO web_sessions VALUES(?,?,?,?)').run('session-hash', 'passkey-id', expires, expires);
  db.prepare('INSERT INTO email_tokens VALUES(?,?,?)').run(user.id, 'email-token-hash', expires);

  const {nodes:[copy], id} = cloneNode(store, user.id, target.id);
  assert.notEqual(id, user.id);
  assert.equal(copy.id, id);
  assert.equal(copy.parentId, target.id);
  assert.equal(copy.name, user.name);
  assert.equal(copy.email, user.email);
  assert.equal(copy.status, 'stopped');
  assert.deepEqual(copy.permissions, [{node:id, discover:true}]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE parentId=?').get(id)?.count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM passkeys WHERE user_id=?').get(id)?.count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM email_tokens WHERE user_id=?').get(id)?.count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM web_sessions').get()?.count, 1);

  const noEmail = store.create(source.id, 'user', {name:'No email'});
  assert.equal(cloneNode(store, noEmail.id, target.id).nodes[0].email, null);
});

test('clones a standalone MEMBERSHIP and enforces placement and uniqueness', t => {
  const {db, store, source, target} = fixture(t);
  const nested = store.create(target.id, 'team', {name:'Nested'});
  const membership = store.create(source.id, 'membership', {name:'Link', target:target.id,
    permissions:[{node:target.id, discover:true}]});
  const other = store.create('~', 'team', {name:'Other'});
  store.setStatus(membership.id, 'working');

  const {nodes:[copy]} = cloneNode(store, membership.id, other.id);
  assert.equal(copy.targetId, target.id);
  assert.deepEqual(copy.permissions, membership.permissions);
  assert.equal(copy.status, 'stopped');
  assert.throws(() => cloneNode(store, membership.id, other.id), /duplicate|unique|already/i);
  assert.throws(() => cloneNode(store, membership.id, target.id), /target|ancestor/i);
  assert.throws(() => cloneNode(store, membership.id, nested.id), /target|ancestor/i);
  assert.throws(() => cloneNode(store, source.id, nested.id), /target|ancestor/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE parentId=?').get(nested.id)?.count, 0);
});
