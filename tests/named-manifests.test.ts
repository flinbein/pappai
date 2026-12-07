import {configuredApp} from './configured-app.mjs';
import assert from 'node:assert/strict';
import {copyFileSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createService} from '../src/server.ts';
import {ManifestSources} from '../src/manifest-sources.ts';
import {resolvePattern} from '../src/manifest-pattern.ts';
import {Store} from '../src/store.ts';
import {compileSchema, processRunConfigurationSchema} from '../src/manifest.ts';

const fixture={settings:{cwd:'/tmp',rpc:{command:process.execPath,args:['-e',
  "process.stdin.once('data',chunk=>{const m=JSON.parse(chunk);process.stdout.write(JSON.stringify({id:m.id,result:process.env.TEST_VALUE})+'\\n',()=>process.exit(0))})"],
  env:{TEST_VALUE:{select:'/token',from:'options'}}},features:{read:{type:'method',version:'1',description:'Read'}}},
  executors:{mode:'oneShot'}};
function setup(t,filename=':memory:') {
  const db=new DatabaseSync(filename);
  const service=createService({db,origin:'http://localhost'});
  t.after(async()=>{await service.close();db.close()});
  const admin=service.store.ensureAdmin('root@example.test');
  const call=(id,method,data={},actor=admin.id)=>service.controller.call(actor,{node:id,method,data,timeoutMs:3000});
  return {...service,call,admin};
}

test('an empty APP can be configured and a selected pair survives ambiguity and source changes',async t=>{
  const {call,initialized}=setup(t);
  await initialized;
  const {id}=await configuredApp(call,'~',{name:'named',permissions:null});
  assert.deepEqual(await call(id,'$.app.runnerConfiguration.get'),{selected:null});
  await assert.rejects(call(id,'$.lifecycle.start'),/compatible/);
  const options={token:{type:'text',secret:true,required:true}};
  const put=run=>call(id,'$.app.manifest.set',{source:{manifest:{options,run}}});
  await put({first:fixture,second:fixture});
  const pairs=[{configuration:'first',runner:'process'},{configuration:'second',runner:'process'}];
  assert.deepEqual(await call(id,'$.app.runnerConfiguration.list'),{pairs});
  await call(id,'$.app.runnerConfiguration.set',pairs[1]);
  await assert.rejects(call(id,'$.lifecycle.start'),/token/);
  await call(id,'$.app.options.set',{values:{token:'sensitive'}});
  for (const method of ['$.app.options.get','$.app.manifest.get','$.app.manifest.getApplied'])
    assert.doesNotMatch(JSON.stringify(await call(id,method)),/sensitive/);
  await call(id,'$.lifecycle.start');
  assert.equal(await call(id,'read'),'sensitive');
  await call(id,'$.lifecycle.stop');
  for (let i=0;i<100 && (await call(id,'$.lifecycle.get')).status==='stopping';i++)
    await new Promise(done=>setTimeout(done,20));
  await put({first:fixture});
  assert.deepEqual(await call(id,'$.app.runnerConfiguration.get'),{selected:pairs[1]});
  await assert.rejects(call(id,'$.lifecycle.start'),/compatible/);
  await put({second:fixture});
  await call(id,'$.app.manifest.set',{source:{manifest:{options:{token:{type:'text'}},run:{second:fixture}}}});
  const fields=(await call(id,'$.app.options.get')).options;
  assert.equal(fields.token.invalid,true);
  assert.equal(fields.token.secret,true);
  assert.equal(fields.token.value,undefined);
  await assert.rejects(call(id,'$.lifecycle.start'),/option/);
  await call(id,'$.app.options.unset',{keys:['token']});
  await call(id,'$.lifecycle.start');
});
test('changing manifest formats retains the selected installation and requires a new choice',async t=>{
  const {call,initialized}=setup(t);
  await initialized;
  const source={manifest:{options:{token:{type:'text'}},run:{main:fixture}}};
  const {id}=await configuredApp(call,'~',{name:'Pin formats',permissions:null,source});
  await call(id,'$.app.manifest.set',{source:{manifest:{run:{type:'process',settings:{
    command:process.execPath,cwd:process.cwd(),features:{}}},executors:{mode:'oneShot'}}}});
  assert.deepEqual(await call(id,'$.app.runnerConfiguration.get'),{selected:{configuration:'main',runner:'process'}});
  await assert.rejects(call(id,'$.lifecycle.start'),/compatible/);
  await call(id,'$.app.runnerConfiguration.set',{configuration:'legacy',runner:'process'});
  await call(id,'$.lifecycle.start');
  await call(id,'$.lifecycle.stop');
  await call(id,'$.app.manifest.set',{source});
  assert.deepEqual(await call(id,'$.app.runnerConfiguration.get'),{selected:{configuration:'legacy',runner:'process'}});
  await assert.rejects(call(id,'$.lifecycle.start'),/compatible/);
});
test('promoting a saved value to secret permanently masks its prior value',async t=>{
  const {call,initialized}=setup(t);
  await initialized;
  const source=secret=>({manifest:{options:{token:{type:'text',secret}},run:{main:fixture}}});
  const {id}=await configuredApp(call,'~',{name:'Promote option',source:source(false)});
  await call(id,'$.app.options.set',{values:{token:'private-value'}});
  await call(id,'$.app.manifest.set',{source:source(true)});
  await call(id,'$.app.manifest.set',{source:source(false)});
  const state=(await call(id,'$.app.options.get')).options.token;
  assert.equal(state.invalid,true);
  assert.equal(state.secret,true);
  assert.equal(state.value,undefined);
  await assert.rejects(call(id,'$.lifecycle.start'),/option/);
  await call(id,'$.app.manifest.set',{source:{manifest:{run:{}}}});
  assert.equal((await call(id,'$.app.options.get')).options.token.secret,true);
  assert.doesNotMatch(JSON.stringify(await call(id,'$.app.options.get')),/private-value/);
});
test('revoking the selector permit prevents a subsequent executor launch',async t=>{
  const {call,store,initialized}=setup(t);
  await initialized;
  const source={manifest:{options:{token:{type:'text'}},run:{process:fixture}}};
  const {id}=await configuredApp(call,'~',{name:'check permission',permissions:null,source});
  const permissions=[{node:id,methods:'$.app.runnerConfiguration.set'}];
  const user=store.create('~','user',{name:'Selector',email:'selector@example.test',permissions}).id;
  store.setStatus(user,'working');
  await call(id,'$.app.runnerConfiguration.set',{runner:'process',configuration:'process'},user);
  await call(id,'$.lifecycle.start');
  await call(user,'$.permissions.set',{permissions:[]});
  await assert.rejects(call(id,'read'),/revoked/);
});
test('a method-only Codex APP ignores events without evaluating method parameters',t=>{
  const db=new DatabaseSync(':memory:'),store=new Store(db);
  const admin=store.ensureAdmin('root@example.test');
  const manager=new ManifestSources(store,{
    hasRunner:()=>true,configurations:()=>[{name:'codex',kind:'codex',schema:true}],
    isPersistentRunning:()=>false,apply:(id,m)=>store.setManifest(id,m),failed:()=>{},changed:()=>{},
  });
  t.after(()=>{manager.close();db.close()});
  const source={manifest:{run:{agent:{executors:{mode:'oneShot'},settings:{
    instructions:{from:'parameters',select:'/input/request'},
    methods:{inspect:{cwd:process.cwd(),inputSchema:true,outputSchema:true}},
  }}}}};
  const {id}=manager.system(admin.id,store.get('~'),'$.children.createApp',{name:'methods only',source}).result;
  const missing=structuredClone(source);
  delete missing.manifest.run.agent.settings.methods.inspect.cwd;
  assert.throws(()=>manager.system(admin.id,store.get(id),'$.app.manifest.set',{source:missing}),/absolute cwd/);
  assert.equal(manager.runtime(id,'codex',{input:{request:'inspect'},caller:admin.id},'inspect').methods.inspect.cwd,process.cwd());
  assert.deepEqual(manager.runtime(id,'codex',{input:{},caller:admin.id}),{methods:{}});
  assert.equal(manager.runtime(id,'codex',{input:{request:'inspect'},caller:admin.id},'inspect').instructions,'inspect');
});

test('a configuration dictionary selects per-pair options and preserves stored values on a switch', t => {
  const db = new DatabaseSync(':memory:'), store = new Store(db);
  const admin = store.ensureAdmin('root@example.test');
  const manager = new ManifestSources(store, {
    hasRunner: name => name === 'test-runner',
    configurations: () => [{name:'test-runner',schema:true,options:{runnerOption:{type:'text',default:'runner'}}}],
    isPersistentRunning: () => false,
    apply: (id, value) => store.setManifest(id, value),
    failed: () => {},
    changed: () => {},
  });
  t.after(() => { manager.close(); db.close(); });
  const source = {manifest:{
    first:{settings:{features:{}},options:{format:{type:'enum',values:['json']}}},
    second:{settings:{features:{}},options:{format:{type:'enum',values:['plain']}}},
    conflict:{settings:{features:{}},options:{runnerOption:{type:'text'}}},
  }};
  const {id} = manager.system(admin.id, store.get('~'), '$.children.createApp', {name:'Options by pair',source}).result;
  const call = (method: string, data = {}) => manager.system(admin.id,store.get(id),method,data).result;
  assert.deepEqual(call('$.app.runnerConfiguration.list').pairs, [
    {configuration:'first',runner:'test-runner'}, {configuration:'second',runner:'test-runner'},
  ]);
  call('$.app.runnerConfiguration.set',{configuration:'first',runner:'test-runner'});
  call('$.app.options.set',{values:{format:'json'}});
  assert.equal(call('$.app.options.get').options.runnerOption.value,'runner');
  call('$.app.runnerConfiguration.set',{configuration:'second',runner:'test-runner'});
  const format = call('$.app.options.get').options.format;
  assert.equal(format.value,'json');
  assert.equal(format.invalid,true);
  const choice = {runner:'test-runner',template:'eventHandler'};
  call('$.app.manifest.set',{source:{...source,templates:{second:choice}}});
  assert.deepEqual(call('$.app.manifest.get').templates,{second:choice});
  const edited = structuredClone(source);
  edited.manifest.second.settings = {features:{},note:'Edited by hand'};
  call('$.app.manifest.set',{source:edited});
  assert.deepEqual(call('$.app.manifest.get').templates,{second:choice});
});

test('a process configuration describes short commands and persistent workers together', () => {
  const validate = compileSchema(processRunConfigurationSchema)!;
  const settings = {
    queue:{slots:10},
    features:{status:{type:'method',version:'1',description:'Status'}},
    triggers:[
      {node:'producer',events:{alarm:{type:'object'}},run:{command:'/workspace/on-alarm'},input:{stdin:''}},
      {method:'status',run:{command:'/workspace/status'},response:{stdout:'json'}},
    ],
    persistent:{inbox:{command:'/workspace/inbox',http:true,autorun:true,subscriptions:{
      incoming:{node:'producer',events:['!$.**',true]},
    }}},
  };
  assert.equal(validate({settings}),true);
  assert.equal(validate({settings:{...settings,triggers:[{...settings.triggers[0],deny:true}]}}),false);
  assert.equal(validate({settings:{...settings,queue:{slots:0}}}),false);
});
test('Pattern uses JSON Pointer, one pass, active-path cycles and bounded expansion',()=>{
  const sources={configuration:{shared:'{{later}}',cycle:{select:'/cycle',from:'configuration',resolve:true}},
    options:{'a/b~c':'value'},parameters:{input:{number:2},caller:'user'}};
  const shared={select:'/shared',from:'configuration',resolve:true};
  assert.equal(resolvePattern({value:'{{a}} {{b}} {{v}} {{n}}',replace:{
    a:shared,b:shared,v:{select:'/a~1b~0c',from:'options'},n:{select:'/input',from:'parameters'},later:'WRONG'}},sources),
    '{{later}} {{later}} value {"number":2}');
  assert.throws(()=>resolvePattern(sources.configuration.cycle,sources),/cycle/);
  assert.throws(()=>resolvePattern({from:'parameters',select:'/caller',resolve:true},sources),/selector/);
  assert.throws(()=>resolvePattern({value:'{{a}}'.repeat(2048),replace:{a:'x'.repeat(1024)}},sources),/limit/);
});
test('a copied legacy APP database preserves identity, profile, permissions and the source file',async t=>{
  const root=mkdtempSync(join(process.platform==='linux'?'/workspace':tmpdir(),'pappai-migration-'));

  const original=join(root,'old.sqlite'), migrated=join(root,'new.sqlite'), file=join(root,'manifest.json');
  const db=new DatabaseSync(original), old=new Store(db);
  const manifest={run:{type:'process',settings:{cwd:root,command:process.execPath,features:{}}},executors:{mode:'oneShot'}};
  const profile=old.create('~','profile',{name:'credentials',scope:[true],permissions:null});
  old.setStatus(profile.id,'working');
  const app=old.create('~','app',{name:'original',manifest,profile:profile.id,permissions:null});
  writeFileSync(file,JSON.stringify(manifest));
  db.exec('CREATE TABLE manifest_sources(appId TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,source TEXT NOT NULL,allowLinks INTEGER NOT NULL) STRICT');
  db.prepare('INSERT INTO manifest_sources VALUES(?,?,1)').run(app.id,JSON.stringify({file}));
  db.close();copyFileSync(original,migrated);
  const {call,store,initialized}=setup(t,migrated);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  // The permission matcher uses Linux absolute paths in production.
  if (process.platform==='win32') {
    const permits=store.allowsFile.bind(store);
    store.allowsFile=(id,path,write)=>id===app.id && path===file && !write || permits(id,path,write);
  }
  await initialized;
  assert.equal(store.get(app.id)?.profile,profile.id);
  assert.equal(store.get(app.id)?.permissions,null);
  assert.deepEqual(await call(app.id,'$.app.manifest.get'),{file});
  assert.deepEqual(await call(app.id,'$.app.runnerConfiguration.get'),{selected:{configuration:'legacy',runner:'process'}});
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),manifest);
});

test('APP form generation is independent of manifest access and applying a preview',async t=>{
  const {call,store,initialized}=setup(t);
  await initialized;
  const {id}=await configuredApp(call,'~',{name:'Template app'});
  const descriptor={runner:'process',template:'persistentProcess'};
  const formMethod='$.app.manifest.template.createForm',generate='$.app.manifest.template.generate';
  const user=store.create('~','user',{name:'Editor',email:'editor@example.test',
    permissions:[{node:id,methods:[formMethod,generate]}]});
  store.setStatus(user.id,'working');
  const form=await call(id,formMethod,descriptor,user.id);
  assert.ok(form.elements.some(e=>e.type==='paragraph' && e.level==='warning'));
  const formData={...form.formData,command:{command:'/bin/cat',args:[]},cwd:'/',autorun:true};
  const manifest=await call(id,generate,{...descriptor,formData},user.id);
  assert.equal(manifest.persistentProcess.settings.persistent.main.command,'/bin/cat');
  assert.equal(manifest.persistentProcess.settings.persistent.main.autorun,true);
  assert.equal(manifest.persistentProcess.settings.triggers,undefined);
  await assert.rejects(call(id,'$.app.manifest.set',{source:{manifest}},user.id),/denied/i);
  assert.deepEqual((await call(id,'$.app.manifest.get')).manifest.run,{});
  await call(id,'$.app.manifest.set',{source:{manifest}});
  const filled=await call(id,formMethod,descriptor);
  assert.equal(filled.formData.command.command,'/bin/cat');
});

test('USER env uses ordinary method permissions and supports empty and removed defaults',async t=>{
  const {call,admin,store}=setup(t);
  const editor=store.create('~','user',{name:'Local editor',email:'local-editor@example.test',
    permissions:[{node:admin.id,methods:'$.user.env.set'}]});
  store.setStatus(editor.id,'working');
  const set=value=>call(admin.id,'$.user.env.set',{key:'HOME',value},editor.id);
  await set('/workspace/ivan');
  assert.deepEqual(await call(admin.id,'$.user.env.list'),{env:{HOME:'/workspace/ivan'}});
  await assert.rejects(call(admin.id,'$.user.env.list',{},editor.id),/denied/i);
  await assert.rejects(call(admin.id,'$.user.env.set',{key:'PAPPAI_ENDPOINT',value:'x'},editor.id));
  await set('');
  assert.deepEqual(await call(admin.id,'$.user.env.list'),{env:{HOME:''}});
  await set(null);
  assert.deepEqual(await call(admin.id,'$.user.env.list'),{env:{}});
});

test('an invalid combined option edit leaves removed and updated values intact',async t=>{
  const {call,initialized}=setup(t);
  await initialized;
  const source={manifest:{options:{token:{type:'text',secret:true},level:{type:'enum',values:['info','debug']}},run:{main:fixture}}};
  const {id}=await configuredApp(call,'~',{name:'Atomic options',source});
  const update=(set,remove)=>call(id,'$.app.options.update',{set,remove});
  await update({token:'example',level:'debug'},[]);
  await assert.rejects(update({level:'oops'},['token']));
  const {options}=await call(id,'$.app.options.get');
  assert.equal(options.token.set,true);
  assert.equal(options.token.value,undefined);
  assert.equal(options.level.value,'debug');
  await update({level:'info'},['token']);
  assert.equal((await call(id,'$.app.options.get')).options.token.set,false);
});

test('persistent runner features follow the selected configuration flag', t => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const admin = store.ensureAdmin('root@example.test');
  const context = {'agent.context.get':{type:'method',version:'1',description:'Read context'}};
  const manager = new ManifestSources(store, {
    hasRunner:()=>true,
    configurations:()=>[{name:'codex',kind:'codex',schema:true,
      conditionalPersistentFeatures:{trackContext:context}}],
    isPersistentRunning:()=>false,apply:(id,manifest)=>store.setManifest(id,manifest),failed:()=>{},changed:()=>{},
  });
  t.after(()=>{manager.close();db.close()});
  const variant={executors:{mode:'persistent'},settings:{cwd:process.platform==='win32' ? process.cwd() : '/workspace',trackContext:true}};
  const source={manifest:{run:{agent:variant}}};
  const {id}=manager.system(admin.id,store.get('~'),'$.children.createApp',{name:'Context agent',source}).result;
  assert.deepEqual(store.get(id)?.manifest.run.settings.features,context);
  variant.settings.trackContext=false;
  manager.system(admin.id,store.get(id),'$.app.manifest.set',{source});
  assert.deepEqual(store.get(id)?.manifest.run.settings.features,{});
});

test('an APP creator can retrieve and apply the installed runner manifest schema', async t=>{
  const {call,initialized,store,controller}=setup(t);
  await initialized;
  const team=store.create('~','team',{name:'Manifest authoring'});
  const request={runner:'process'};
  const reader=store.create('~','user',{name:'Manifest reader',email:'manifest-reader@example.test',
    permissions:[{node:team.id,methods:'$.children.appManifestSchema',discover:true}]});
  store.setStatus(reader.id,'working');
  const help=controller.help(reader.id,{node:team.id,features:'$.children.appManifestSchema',doc:true,schema:true});
  assert.equal(help['$.children.appManifestSchema'].type,'method');
  const description=await call(team.id,'$.children.appManifestSchema',request,reader.id);
  assert.equal(description.runner,'process');
  assert.equal(description.format,'dictionary');
  assert.match(description.doc,/stdin/);
  const validate=compileSchema(description.schema)!;
  const example=description.schema.examples[0];
  assert.ok(validate(example),JSON.stringify(validate.errors));
  assert.equal(validate({...example,executors:{mode:'oneShot'}}),false);
  assert.equal(validate({...example,options:{format:{type:'enum'}}}),false);
  assert.equal(validate({...example,settings:{unknown:true}}),false);
  assert.equal(validate({...example,options:{token:{type:'text',required:true,secret:true}}}),true);

  const {id}=await call(team.id,'$.children.createApp',{name:'Schema example'});
  assert.deepEqual(await call(id,'$.app.manifest.getSchema',request),description);
  const source={manifest:{example},templates:{example:{runner:'process',template:'commandMethods'}}};
  await call(id,'$.app.manifest.set',{source});
  assert.deepEqual(await call(id,'$.app.manifest.get'),source);
  assert.deepEqual(await call(id,'$.app.runnerConfiguration.list'),{pairs:[{runner:'process',configuration:'example'}]});
  await assert.rejects(call(team.id,'$.children.appManifestSchema',{runner:'missing'}),/Runner unavailable/);
  await assert.rejects(call(team.id,'$.children.appManifestSchema',request,id),/Permission denied/);
  if (process.platform==='linux') {
    await call(id,'$.permissions.set',{permissions:null});
    await call(id,'$.lifecycle.start');
    assert.deepEqual(await call(id,'echo',{status:'ok'}),{status:'ok'});
  }
});
