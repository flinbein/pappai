import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { ManifestSources } from '../src/manifest-sources.ts';
import { Store } from '../src/store.ts';
import { compileSchema, processRunConfigurationSchema } from '../src/manifest.ts';
import { openMountSource } from '../src/file-view.ts';

async function until(check) {
  for (let i = 0; i < 100; ++i) {
    if (check()) return;
    await setTimeout(35);
  }
  assert.ok(check(),'Expected watcher to publish new state');
}
function setup(t) {
  const dir = mkdtempSync(join(process.platform==='linux'?'/workspace':tmpdir(),'pappai-manifest-'));
  const file = join(dir,'manifest.json');
  const manifest = {worker:{options:{token:{type:'text',secret:true}},settings:{
    persistent:{main:{command:'node',env:{BASE:'package',TOKEN:{from:'options',select:'/token'}}}},
  }}};
  const publish = manifest => {
    writeFileSync(file + '.new',JSON.stringify(manifest));
    renameSync(file + '.new',file);
  };
  publish(manifest);
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const admin = store.ensureAdmin('admin@example.test');
  const running = new Set(), denied = new Set();
  const hooks = {configurations:()=>[{name:'process',schema:processRunConfigurationSchema}],isPersistentRunning:id=>running.has(id),
    apply:(id,manifest)=>store.setManifest(id,manifest),changed:()=>{},failed:(id,issue)=>store.setStatus(id,'error',issue)};
  // Native Windows fixtures use a drive-letter path; production permits use Linux paths.
  if (process.platform==='win32') {
    const snapshot=store.fileSnapshot.bind(store);
    store.fileSnapshot=(...args)=>{
      const view=snapshot(...args);
      return {...view,allows:(path,write)=>path===file && !write || view.allows(path,write)};
    };
  }
  const permission = store.allowsFile.bind(store);
  store.allowsFile = (id,path,write) => !denied.has(id) && permission(id,path,write);
  const manager = new ManifestSources(store,hooks);
  const call = (id,method,data={}) => manager.system(admin.id,store.get(id),method,data).result;
  const create = name => call('~','$.children.createApp',{name,permissions:null,source:{file}}).id;
  t.after(()=>{manager.close(); db.close(); rmSync(dir,{force:true,recursive:true});});
  return {dir,file,manifest,publish,store,manager,call,create,running,denied};
}

test('APPs reading the same file have separate secret option values', t=>{
  const {file,manifest,manager,create,call} = setup(t);
  const first=create('First APP'), second=create('Second APP');
  const set=(id, token)=>call(id,'$.app.options.set',{values:{token}});
  const instance=id=>manager.instanceConfiguration(id,'process');
  set(first,'private-first');
  set(second,'private-second');
  assert.deepEqual(call(first,'$.app.manifest.get'),{file});
  assert.deepEqual(call(first,'$.app.manifest.get',{resolve:true}),{manifest});
  assert.deepEqual(call(first,'$.app.manifest.getApplied'),manifest);
  assert.doesNotMatch(JSON.stringify(call(first,'$.app.options.get')),/private-first/);
  assert.equal(instance(first).directory,dirname(file));
  assert.equal(instance(first).options.token,'private-first');
  assert.equal(instance(second).options.token,'private-second');
  call(first,'$.app.options.unset',{keys:['token']});
  assert.throws(()=>set(first,{secret:true}),/Invalid APP option/);
  assert.equal(instance(first).options.token,undefined);
  assert.equal(instance(second).options.token,'private-second');
});

test('APP method schemas use static JSON Schema; node selectors belong to permits', ()=>{
  assert.throws(()=>compileSchema({node:'.'}),/schema|selector/i);
});

test('atomic replacement updates each permitted APP, defers a running persistent APP and fails a denied reader', async t=>{
  const {manifest,publish,store,create,manager,call,running,denied} = setup(t);
  const a=create('Running APP'), b=create('Stopped APP'), c=create('Denied reader');
  running.add(a);
  denied.add(c);
  const v2 = structuredClone(manifest);
  v2.worker.settings.persistent.main.subscriptions={work:{events:'work.event'}};
  publish(v2);
  await until(()=>manager.manifestChanged(a) && store.get(c).status === 'error');
  assert.deepEqual(call(a,'$.app.manifest.getApplied'),manifest);
  assert.deepEqual(call(b,'$.app.manifest.getApplied'),v2);
  running.delete(a);
  manager.applyPending(a);
  assert.deepEqual(call(a,'$.app.manifest.getApplied'),v2);
  assert.equal(manager.manifestChanged(a),false);
  assert.throws(()=>call(c,'$.lifecycle.start'),/denied/i);
  assert.deepEqual(call(c,'$.app.manifest.getApplied'),manifest);
});

test('invalid creation and a legacy file replacement preserve the current configuration', t=>{
  const {call,file,store,publish,manifest:fileManifest} = setup(t);
  const manifest={inline:{settings:{cwd:dirname(file)}}};
  const {id}=call('~','$.children.createApp',{name:'Inline APP',permissions:null,source:{manifest}});
  assert.deepEqual(call(id,'$.app.manifest.get'),{manifest});
  const count = store.db.prepare('SELECT count(*) AS n FROM nodes').get().n;
  assert.throws(()=>call('~','$.children.createApp',{name:'bad',httpName:'webhook',permissions:null,source:{file:file + '.missing'}}));
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM nodes').get().n,count);
  assert.equal(store.getByHttpName('webhook'),undefined);
  publish({run:{type:'process',settings:{cwd:dirname(file),command:'node'}},executors:{mode:'oneShot'}});
  assert.throws(()=>call(id,'$.app.manifest.set',{source:{file}}),/Invalid named manifest/);
  assert.throws(()=>call(id,'$.app.manifest.set',{source:{file,override:{}}}),/Unexpected manifest source field/);
  assert.deepEqual(call(id,'$.app.manifest.get'),{manifest});
  assert.deepEqual(call(id,'$.app.manifest.getApplied'),manifest);
  publish(fileManifest);
  call(id,'$.app.manifest.set',{source:{file}});
  assert.deepEqual(call(id,'$.app.manifest.get'),{file});
});

test('delegated package installation rejects a later symlink to another authorized file',
  {skip:process.platform!=='linux'},async t=>{
    const {manager,store,manifest} = setup(t);
    const dir = mkdtempSync('/workspace/pappai-publisher-');
    t.after(()=>rmSync(dir,{force:true,recursive:true}));
    const file=join(dir,'manifest.json'), moved=join(dir,'other.json');
    const user = store.create('~','user',{name:'operator',email:'op@example.test',
      permissions:[{node:'~',methods:'$.children.createApp'},{node:'~/*',methods:'$.app.runnerConfiguration.set'}]});
    store.setStatus(user.id,'working');
    writeFileSync(file,JSON.stringify(manifest));
    const {id} = manager.system(user.id,store.get('~'),'$.children.createApp',{
      name:'published',source:{file},permissions:[{read:dir}]}).result;
    assert.deepEqual(manager.manifestSelection(id).selected,{configuration:'worker',runner:'process'});
    renameSync(file,moved);
    symlinkSync(moved,file);
    await until(()=>store.get(id).status==='error');
    assert.match(store.get(id).lastIssue,/denied/i);
  });

test('restricting a file-based installation checks the caller view before creating the APP', {skip:process.platform!=='linux'},t=>{
  const {store,manager,manifest}=setup(t);
  const dir=mkdtempSync('/workspace/pappai-limited-package-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'manifest.json');
  writeFileSync(file,JSON.stringify(manifest));
  const actor=store.ensureAdmin('installer@example.test').id;
  const subject=store.create('~','team',{name:'operator',permissions:[{node:'~',methods:'$.children.createApp'}]}).id;
  const context=store.restrict(actor,undefined,[subject]);
  const install=()=>manager.system(actor,store.get('~'),'$.children.createApp',
    {name:'package',source:{file},permissions:null},context);
  assert.throws(install,/denied/);
  const mount={sandbox:{read:[],write:[],network:false},allows:()=>false};
  assert.throws(()=>manager.system(actor,store.get('~'),'$.children.createApp',
    {name:'package',source:{file},permissions:null},undefined,mount),/denied/);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE name='package'").get().n,0);
  store.manage(actor,subject,'$.permissions.set',{permissions:[{node:'~',methods:'$.children.createApp'},{read:file}]});
  assert.ok(install().result.id);
  const fd=openMountSource(file);
  try {
    renameSync(file,file+'.previous');
    writeFileSync(file,JSON.stringify(manifest));
    const view={...store.fileSnapshot(actor,context),mountSources:new Map([[file,fd]])};
    assert.throws(()=>manager.system(actor,store.get('~'),'$.children.createApp',
      {name:'replacement',source:{file},permissions:null},context,view),/changed|denied/);
  } finally { closeSync(fd); }
});
