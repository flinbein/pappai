import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { normalizeCreateTeamData, Store } from '../src/store.ts';

test('workspace and durable nodes, defaults, shared email and admin recovery', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-store-'));
  const file = join(dir, 'workspace.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let store = new Store(db);
  assert.equal(store.get('~')?.type, 'workspace');
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2);
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('store_migrations','migrated_profile_methods','replace_migrated_methods','personal_subscriptions')").get(), undefined);
  assert.equal(store.visible('missing').length, 0);
  const team = store.create('~', 'team', { name: 'Finance' });
  const user = store.create(team.id, 'user', { name: 'Ana', email: 'ana@example.org' });
  const app = store.create(team.id, 'app', { name: 'echo', manifest: { features: {} } });
  assert.deepEqual(user.permissions, []);
  assert.equal(user.status, 'stopped');
  assert.equal(app.status, 'stopped');
  assert.throws(() => store.create(app.id, 'app', { name: 'nested', manifest: {} }));
  assert.equal(store.isAdmin(user.id), false);
  store.setStatus(app.id, 'error', 'runner exited');
  db.close();
  db = new DatabaseSync(file);
  store = new Store(db);
  assert.equal(store.get(app.id)?.lastIssue, 'runner exited');
  assert.deepEqual(store.get(app.id)?.manifest, { features: {} });
  assert.equal(store.byEmail(' Ana@example.org ')?.id, user.id);
  const admin = store.ensureAdmin('ana@example.org');
  assert.equal(admin.parentId, '~');
  assert.equal(admin.id, user.id);
  assert.equal(admin.status, 'working');
  assert.equal(store.isAdmin(admin.id), true);
  assert.equal(store.ensureAdmin('ana@example.org').id, admin.id);
  const second = store.create(team.id, 'user', { name: 'Second account', email: 'ANA@EXAMPLE.ORG' });
  assert.deepEqual(new Set(store.usersByEmail('ana@example.org').map(node => node.id)), new Set([user.id, second.id]));
  assert.throws(() => store.ensureAdmin('ana@example.org'), /multiple users/i);
});

test('an unknown workspace schema version is rejected before bootstrapping', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA user_version=65535');
  assert.throws(()=>new Store(db),/Unsupported workspace database/);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,65535);
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all(),[]);
});

test('a different SQLite application using the same schema version is rejected', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA application_id=42; PRAGMA user_version=2; CREATE TABLE foreign_data(value TEXT)');
  assert.throws(()=>new Store(db),/Unsupported workspace database/);
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all().map(row=>row.name),['foreign_data']);
});

test('ordered first matching method rule at each level uses selectors relative to its owner', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new Store(db);
  const team = store.create('~', 'team', { name: 'project', permissions: [
    { node: './**', methods: 'chat.private.**', deny: true },
    { node: './**', nodeType: 'app', methods: 'chat.**' },
    { node: '@', methods: 'self' }
  ] });
  const app = store.create(team.id, 'app', { name: 'target', manifest: {} });
  const outside = store.create('~', 'app', { name: 'other', manifest: {} });
  const user = store.create(team.id, 'user', { name: 'user', email: 'u@example.org', permissions: [
    { node: ['!' + outside.id, true], methods: ['chat.*', 'chat.private.**', 'self'] }
  ] });
  store.setStatus(user.id, 'working');
  assert.equal(store.allows(user.id, app.id, 'chat.send'), true);
  assert.equal(store.allows(user.id, app.id, 'chat.private.view'), false);
  assert.equal(store.allows(user.id, app.id, 'chat.message.send'), false);
  assert.equal(store.allows(user.id, app.id, 'chat'), false);
  assert.equal(store.allows(user.id, outside.id, 'chat.send'), false);
  assert.equal(store.allows(user.id, user.id, 'self'), true);
  assert.equal(store.isAdmin(user.id), false);
});

test('directory adds only ancestors and never exposes settings or email', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new Store(db);
  const team = store.create('~', 'team', { name: 'team', permissions: null });
  const app = store.create(team.id, 'app', { name:'app', manifest: { run: {secret:'private'} } });
  const user = store.create('~', 'user', { name:'visitor', email:'u@example.org',
    permissions:[{ node:app.id, discover:true }] });
  store.setStatus(user.id, 'working');
  assert.equal(store.canDiscover(user.id, team.id), false);
  assert.deepEqual(new Set(store.visible(user.id).map(n => n.id)), new Set(['~', team.id, app.id]));
  const leaf = store.visible(user.id).find(n => n.id === app.id);
  assert.deepEqual(leaf, {id:app.id, parentId:team.id, name:'app', type:'app', status:'stopped'});
});

test('sandbox intersects path and network grants, null on a restricted branch is still restricted', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new Store(db);
  const team = store.create('~', 'team', { name: 'outer', permissions: [
    {read:'/workspace/data/in', write:'/workspace/data/out', network:true, deny:false}
  ] });
  const app = store.create(team.id,'app',{name:'inner', manifest:{}, permissions:[
    {network:true, deny:true}, {network:true, write:['/workspace/data', '/extra']}
  ]});
  const effective = store.sandbox(app.id);
  assert.ok(effective);
  assert.equal(effective.network,false);
  assert.deepEqual(effective.read,['/workspace/data/in']);
  assert.deepEqual(effective.write,['/workspace/data/out']);
  const inherited = store.create(team.id,'app',{name:'inherited', permissions:null, manifest:{}});
  assert.equal(store.isAdmin(inherited.id),false);
  assert.equal(store.sandbox(inherited.id)?.network,true);
  const full = store.create('~','app',{name:'full', permissions:null, manifest:{}});
  assert.deepEqual(store.sandbox(full.id),{read:[],write:['/workspace'],network:true});
  assert.equal(store.allowsFile(full.id,'/var/lib/pappai/workspace.sqlite'),false);
  assert.equal(store.allowsFile(full.id,'/usr/bin',true),false);
  const limited = store.create('~','app',{name:'limited', manifest:{}});
  assert.deepEqual(store.sandbox(limited.id),{read:[],write:[],network:false});
});

test('malformed rules and invalid filesystem paths are rejected before use', (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const store = new Store(db);
  for (const rule of [
    { node:'!x', methods:true }, { node:'*/x', methods:true }, {node:'@//**', methods:true},
    { node:['~','!x'], discover:true }, { methods: { a: { type:'unknown' } } },
    { methods:true, customCondition:true }, { write:'/opt/../private' }, { read:'relative' }
  ]) {
    assert.throws(() => store.create('~','app',{name:'bad',manifest:{},permissions:[rule]}));
  }
  const app = store.create('~','app',{name:'example',manifest:{},permissions:[{read:'/workspace/data/secret',deny:true},{write:'/workspace/data'}]});
  assert.equal(store.allowsFile(app.id,'/workspace/data/public',true),true);
  assert.equal(store.allowsFile(app.id,'/workspace/data/secret/x'),false);
});

test('membership composes ordinary grants through the TEAM and link independently of admission', t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db), admin=store.ensureAdmin('owner@example.test');
  const home=store.create('~','team',{name:'home',permissions:[{membership:true}]});
  const other=store.create('~','team',{name:'other',permissions:[{methods:'data.save',read:'/shared'}]});
  const target=store.create('~','app',{name:'storage',manifest:{}});
  const user=store.create(home.id,'user',{name:'member',email:'member@example.test',permissions:[{membership:true}]});
  store.setStatus(user.id,'working');
  const check=(data:unknown)=>store.allows(user.id,target.id,'data.save',data);
  assert.equal(check(1),false);
  const link=store.create(other.id,'membership',{target:user.id,
    permissions:[{methods:{'data.save':{type:'integer'}},read:'/shared'}]});
  assert.throws(()=>store.create(other.id,'membership',{target:user.id}),/already exists/i);
  assert.equal(store.selects(other.id,user.id,'*/&'),true);
  assert.equal(check(1),false);
  store.setStatus(link.id,'working');
  assert.ok(store.permissionSubjects(other.id).includes(user.id));
  assert.deepEqual(store.manage(admin.id,user.id,'$.memberships.list',{}).result,[
    {id:link.id,parentId:other.id,type:'membership',name:user.name,status:'working'},
  ]);
  assert.deepEqual(store.manage(admin.id,link.id,'$.membership.get',{}).result,{targetId:user.id});
  assert.equal(check(1),true);
  assert.equal(check('string'),false);
  assert.equal(store.allowsFile(user.id,'/shared/input'),true);
  assert.equal(store.allowsFile(user.id,'/shared/input',true),false);
  assert.equal(store.isAdmin(user.id),false);
  store.setStatus(link.id,'stopped');
  assert.equal(store.permissionSubjects(other.id).includes(user.id),false);
  assert.equal(check(1),false);
  assert.equal(store.allowsFile(user.id,'/shared/input'),false);
});

test('an unrestricted membership permission path does not grant administrator authority', t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db);
  const limited=store.create('~','team',{name:'Admission only',permissions:[{membership:true}]});
  const unrestricted=store.create('~','team',{name:'Unrestricted',permissions:null});
  const user=store.create(limited.id,'user',{name:'Visitor',permissions:null});
  const link=store.create(unrestricted.id,'membership',{target:user.id,permissions:null});
  store.setStatus(user.id,'working');
  store.setStatus(link.id,'working');
  assert.equal(store.allows(user.id,'~','$.workspace'),true);
  assert.equal(store.isAdmin(user.id),false);
  assert.equal(store.contextAdmin(user.id),false);
  assert.equal(store.contextAllows(user.id,undefined,'~','methods','$.runners.list'),false);
});

test('TEAM defaults delegate creation on the team and node management below it', t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db), settings={name:'branch'};
  const team=store.create('~','team',settings);
  assert.deepEqual(team.permissions,normalizeCreateTeamData(settings).permissions);
  const user=store.create(team.id,'user',{name:'manager',email:'manager@example.test',permissions:null});
  store.setStatus(user.id,'working');
  for (const type of ['Team','User','App','Profile','Membership']) assert.ok(store.allows(user.id,team.id,'$.children.create'+type));
  assert.equal(store.allows(user.id,team.id,'$.permissions.set'),false);
  assert.equal(store.allows(user.id,user.id,'$.permissions.set'),true);
  assert.equal(store.allows(user.id,'~','$.children.createTeam'),false);
  assert.equal(store.allows(user.id,user.id,'shell',{}),true);
  assert.equal(store.allowsEvent(user.id,user.id,'update'),true);
  assert.equal(store.canDiscover(user.id,user.id),true);
  assert.equal(store.hasHttp(user.id),true);
  assert.equal(store.allowsFile(user.id,'/private/report'),false);
  assert.equal(store.sandbox(user.id)?.network,true);
  for (const permissions of [null,[],[{read:'/workspace/data'}]]) {
    assert.deepEqual(store.create('~','team',{name:'custom',permissions}).permissions,permissions);
  }
});

test('local permission changes respect rule order and ignore object key order', t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db), owner=store.ensureAdmin('owner@example.test');
  const profile=store.create('~','profile',{name:'profile',scope:[true]});
  const manage=(method:string,data={})=>store.manage(owner.id,profile.id,method,data);
  const rules=[{node:'.',methods:true},{read:'/work'}];
  assert.equal(manage('$.permissions.set',{permissions:rules}).changed,true);
  assert.equal(manage('$.permissions.set',{permissions:[{methods:true,node:'.'},{read:'/work'}]}).changed,false);
  assert.equal(manage('$.permissions.set',{permissions:rules.reverse()}).changed,true);
  assert.deepEqual(manage('$.permissions.get').result,{permissions:rules});
  assert.deepEqual(manage('$.profile.scope.get').result,{scope:[true]});
  store.setStatus(profile.id,'working');
  const summary={id:profile.id,parentId:'~',name:'profile',type:'profile',status:'working'};
  assert.deepEqual(manage('$.node.get').result,summary);
  assert.deepEqual(store.visible(owner.id).find(n=>n.id===profile.id),summary);
});

test('membership creation can restrict its target with a method input schema', t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db);
  const team=store.create('~','team',{name:'target'});
  const profile=store.create('~','profile',{name:'profile'});
  const permissions=[{node:team.id,methods:{'$.children.createMembership':{
    type:'object',required:['target'],properties:{target:{const:profile.id}}
  }}}];
  const user=store.create('~','user',{name:'operator',email:'operator@example.test',permissions});
  store.setStatus(user.id,'working');
  const allows=(data:unknown)=>store.allows(user.id,team.id,'$.children.createMembership',data);
  assert.equal(allows({target:user.id}),false);
  assert.equal(allows({appId:profile.id}),false);
  assert.equal(allows({target:profile.id}),true);
});

test('PROFILE terminal and RPC methods use the same stored ordered rules', t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=new Store(db);
  const profile=store.create('~','profile',{name:'profile'}).id;
  const rules=[{node:profile,methods:{'fixture.login':{const:{reject:true}}},deny:true},
    {node:profile,methods:true}];
  const team=store.create('~','team',{name:'ops',permissions:rules}).id;
  assert.equal(store.allows(team,profile,'fixture.login',{}),true);
  assert.equal(store.allows(team,profile,'fixture.login',{reject:true}),false);
  assert.equal(store.allows(team,profile,'fixture.status',{}),true);
  assert.deepEqual(store.manage('~',team,'$.permissions.get',{}).result,{permissions:rules});
  assert.equal(store.manage('~',team,'$.permissions.set',{permissions:rules}).changed,false);
  assert.throws(()=>store.create('~','team',{name:'old',permissions:[{node:profile,cli:true}]}),/Unsupported permission/);
});

test('version one workspaces gain nullable icons without replacing existing nodes', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const previous=new Store(db);
  const admin=previous.ensureAdmin('admin@example.test');
  const team=previous.create('~','team',{name:'Existing team'});
  if (db.prepare("SELECT name FROM pragma_table_info('nodes') WHERE name='icon'").get()) {
    db.exec('ALTER TABLE nodes DROP COLUMN icon');
  }
  db.exec('PRAGMA user_version=1');

  const migrated=new Store(db);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,2);
  assert.equal(migrated.get(team.id)?.name,'Existing team');
  assert.equal(migrated.get(team.id)?.icon,null);
  assert.equal(migrated.byEmail('admin@example.test')?.id,admin.id);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(new Store(db).get(team.id)?.icon,null);

  migrated.manage('~',team.id,'$.node.setIcon',{icon:'🧪'});
  db.exec('PRAGMA user_version=1');
  assert.equal(new Store(db).get(team.id)?.icon,'🧪');
});
