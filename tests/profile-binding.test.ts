import {configuredApp} from './configured-app.mjs';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Controller } from '../src/controller.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/store.ts';
import { createService } from '../src/server.ts';

function appliedManifest(runner,settings) {
  return {configuration:'main',template:{settings},run:{type:runner,settings:{features:settings.features}},executors:{mode:'oneShot'}};
}

function instanceHarness(store,{work,options={}}={}) {
  const starts=new Map(), stopped=[], responses=[];
  const runner=Object.assign(new EventEmitter(),{
    respond(_worker,id,data) { responses.push({id,...data}); },
  });
  const reserve=(appId,callId,id=randomUUID())=>{
    const binding=starts.get(appId);
    let response;
    runner.emit('instanceExecutor',binding.runner,{appId,instanceId:binding.instanceId,id,cwd:'/',callId},
      (result,error)=>{response={result,error};});
    return {...response,id};
  };
  const controller=new Controller(store,runner,{
    ...options,
    instanceConfiguration:id=>store.get(id).manifest.template,
    async instanceRequest(name,operation,data,signal){
      if (operation==='configure') starts.set(data.appId,{runner:name,...data});
      if (operation==='stop') stopped.push(data.appId);
      if (operation==='call') return work?.(data,signal);
      return {};
    },
  });
  return {controller,runner,starts,stopped,reserve,responses};
}

function pendingUntilAbort(signal) {
  return new Promise((_resolve,reject)=>{
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
}

test('a process APP can start outside profile scope and uses its own ordinary and file permits', async t=>{
  const db=new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost'});
  t.after(async ()=>{await service.close();db.close();});
  await service.initialized;
  const {store,controller}=service;
  const admin=store.ensureAdmin('profiles@example.test');
  const call=(actor,node,method,data={})=>controller.call(actor,{node,method,data,timeoutMs:3000});
  const {id:profile}=await call(admin.id,'~','$.children.createProfile',{name:'limited'});
  await call(admin.id,profile,'$.permissions.set',{permissions:[{methods:'echo',read:'/workspace/work'}]});
  const manifest={main:{settings:{cwd:'/',features:{echo:{type:'method',version:'1',description:'example'}},
    triggers:[{method:'echo',run:{command:'echo'},response:{stdout:'text'}}]}}};
  const {id:app}=await configuredApp((n,m,d)=>call(admin.id,n,m,d),'~',{name:'actor',permissions:null,profile,source:{manifest}});
  assert.equal((await call(admin.id,app,'$.app.get')).profile,profile);
  await call(admin.id,profile,'$.lifecycle.start');
  await call(admin.id,app,'$.lifecycle.start');
  assert.equal(store.profileFor(store.get(app)!),undefined);
  assert.equal(store.get(app)?.status,'working');
  await call(admin.id,profile,'$.profile.scope.set',{scope:[app]});
  await call(admin.id,app,'$.lifecycle.start');
  assert.equal(store.allows(app,app,'echo'),true);
  assert.equal(store.allows(app,app,'root'),true);
  assert.equal(store.isAdmin(app),true);
  assert.equal(store.hasHttp(app),true);
  assert.equal(store.allowsEvent(app,admin.id,'notice'),true);
  assert.ok(store.visible(app).some(entry=>entry.id===admin.id));
  assert.equal(store.allowsFile(app,'/workspace/work/file'),true);
  assert.equal(store.allowsFile(app,'/workspace/work/file',true),true);
  assert.deepEqual(store.sandbox(app),{read:[],write:['/workspace'],network:true});
  await call(admin.id,app,'$.permissions.set',{permissions:[{methods:'other',write:'/workspace/app-only',network:true}]});
  assert.equal(store.isAdmin(app),false);
  assert.equal(store.allows(app,app,'echo'),false);
  assert.equal(store.allowsFile(app,'/workspace/work/file'),false);
  assert.equal(store.fileSnapshot(app).allows('/workspace/app-only/file',true),true);
  assert.deepEqual(store.sandbox(app),{read:[],write:['/workspace/app-only'],network:true});
  await call(admin.id,app,'$.app.manifest.set',{source:{manifest}});
  assert.equal(store.get(app).profile,profile);
  const reopened=new Store(db);
  assert.equal(reopened.get(app).profile,profile);
  assert.equal(reopened.get(profile).type,'profile');
});

test('revoked profile stops a reserved persistent executor before its first delivery', async t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db);
  const admin=store.ensureAdmin('owner@example.test');
  const profile=store.create('~','profile',{name:'test',scope:[true],permissions:null});
  store.setStatus(profile.id,'working');
  const manifest=appliedManifest('fixture',{features:{answer:{type:'method',version:'1',description:'test',
    schema:{output:{type:'integer'}}}}});
  const app=store.create('~','app',{name:'worker',profile:profile.id,permissions:null,manifest});
  const calls=[];
  const {controller,reserve,starts,stopped}=instanceHarness(store,{work(data,signal){
    calls.push(data);
    assert.equal(reserve(data.appId,data.input.id).error,undefined);
    return pendingUntilAbort(signal);
  }});
  const call=(node,method,data={})=>controller.call(admin.id,{node,method,data,timeoutMs:5000});
  await call(app.id,'$.lifecycle.start');
  const reply=assert.rejects(call(app.id,'answer'));
  const binding=starts.get(app.id);
  assert.equal(binding.profileId,profile.id);
  assert.equal(binding.profileMcpChain[0].policy.network,true);
  assert.deepEqual(calls[0].input.outputSchema,{type:'integer'});
  await call(profile.id,'$.profile.scope.set',{scope:[]});
  assert.equal(store.get(app.id).status,'error');
  assert.deepEqual(stopped,[app.id]);
  assert.match(reserve(app.id,calls[0].input.id).error,/cannot open this executor/);
  await reply;
  assert.equal(calls.length,1);
});

test('profile HTTP MCP uses both network permits and revalidates running assignments', async t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db), owner=store.ensureAdmin('network@example.test');
  const profile=store.create('~','profile',{name:'shared',scope:[true],permissions:[]});
  const source=store.create('~','profile',{name:'source',scope:[profile.id],permissions:null});
  store.setStatus(profile.id,'working');
  store.setStatus(source.id,'working');
  store.setProfileInheritance(profile.id,'codex-alias',source.id);
  const servers={local:{url:'https://local.example.test/mcp'}};
  const makeApp=(runner,settings)=>store.create('~','app',{name:runner,permissions:null,profile:profile.id,
    manifest:appliedManifest(runner,{...settings,features:{go:{type:'method',version:'1',description:'go'}}})});
  const agent=makeApp('codex-alias',{mcp:{profile:['shared'],servers}});
  const local=makeApp('codex',{mcp:{servers}});
  const {controller,starts,stopped}=instanceHarness(store,{work:()=> 'ok'});
  const call=(node,method,data={})=>controller.call(owner.id,{node,method,data,timeoutMs:2000});
  const start=async node=>{
    await call(node,'$.lifecycle.start');
    assert.equal(await call(node,'go'),'ok');
    return starts.get(node);
  };
  const denied=await start(agent.id);
  assert.equal(denied.profileId,profile.id);
  assert.equal(denied.profileAuthId,source.id);
  assert.deepEqual(denied.profileMcpChain.map(({id,policy})=>[id,policy.network]),[[profile.id,false],[source.id,true]]);
  assert.deepEqual(denied.sandbox,{read:[],write:['/workspace'],network:true});
  assert.deepEqual(denied.configuration.settings.mcp,{profile:['shared'],servers});
  await start(local.id);
  await call(profile.id,'$.permissions.set',{permissions:[{node:agent.id,network:true}]});
  assert.deepEqual(stopped,[agent.id]);
  assert.equal(store.get(local.id).status,'working');
  const enabled=await start(agent.id);
  assert.deepEqual(enabled.profileMcpChain.map(({policy})=>policy.network),[true,true]);
  await call(agent.id,'$.permissions.set',{permissions:[]});
  const offline=await start(agent.id);
  assert.deepEqual(offline.profileMcpChain.map(({policy})=>policy.network),[false,false]);
  assert.equal(offline.sandbox.network,false);
  await call(source.id,'$.profile.scope.set',{scope:[]});
  assert.equal(store.get(agent.id).status,'error');
  assert.equal(store.get(local.id).status,'working');
});

test('a legacy workspace database is rejected without changing its nodes or dependent data', t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE store_migrations(version INTEGER PRIMARY KEY);
    INSERT INTO store_migrations VALUES(1);
    CREATE TABLE nodes(id TEXT PRIMARY KEY,parentId TEXT REFERENCES nodes(id),type TEXT,name TEXT,status TEXT,email TEXT UNIQUE,permissions TEXT,manifest TEXT,lastIssue TEXT);
    INSERT INTO nodes VALUES('~',NULL,'workspace','root','working',NULL,'null',NULL,NULL);
    INSERT INTO nodes VALUES('app','~','app','legacy','working',NULL,'[]','{}','old issue');
    CREATE TABLE legacy_data(app TEXT REFERENCES nodes(id) ON DELETE CASCADE,value TEXT);
    INSERT INTO legacy_data VALUES('app','preserved');`);
  assert.throws(()=>new Store(db),/Unsupported workspace database/);
  assert.equal(db.prepare("SELECT lastIssue FROM nodes WHERE id='app'").get()?.lastIssue,'old issue');
  assert.equal(db.prepare('SELECT value FROM legacy_data').get().value,'preserved');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='user_env'").get(),undefined);
});

test('revocation and instance stop invalidate outstanding executor requests', async t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db);
  const owner=store.ensureAdmin('graceful@example.test');
  const profile=store.create('~','profile',{name:'authority',permissions:[],scope:[true]});
  store.setStatus(profile.id,'working');
  const manifest=appliedManifest('fixture',{features:{go:{type:'method',version:'1',description:'go'}}});
  const from=store.create('~','app',{name:'caller',profile:profile.id,permissions:null,manifest});
  const to=store.create('~','app',{name:'target',permissions:null,manifest});
  let workerId;
  const {controller,runner,reserve,responses}=instanceHarness(store,{work(data,signal) {
    if (data.appId===to.id) return 'ok';
    const worker=reserve(data.appId,data.input.id);
    assert.equal(worker.error,undefined);
    workerId=worker.id;
    return pendingUntilAbort(signal);
  }});
  const call=(node,method,data={})=>controller.call(owner.id,{node,method,data,timeoutMs:1500});
  await call(to.id,'$.lifecycle.start');
  const request=async id=>{
    runner.emit('request',{appId:from.id,workerId,id,method:'call',params:{node:to.id,method:'go',data:{}}});
    await new Promise(resolve=>setImmediate(resolve));
    return responses.find(response=>response.id===id);
  };
  await call(from.id,'$.lifecycle.start');
  const stopped=assert.rejects(call(from.id,'go'));
  assert.equal((await request('live')).result,'ok');
  await call(from.id,'$.lifecycle.stop');
  assert.match((await request('after-stop')).error.message,/revoked/);
  await stopped;
  await call(from.id,'$.lifecycle.start');
  const revoked=assert.rejects(call(from.id,'go'));
  await call(profile.id,'$.profile.scope.set',{scope:[]});
  assert.match((await request('after-revocation')).error.message,/revoked/);
  await revoked;
});

test('Codex session interrupts reach a busy instance with normal method authorization',async t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=new Store(db), owner=store.ensureAdmin('interrupt@example.test');
  const interrupt='agent.session.interrupt';
  const app=store.create('~','app',{name:'agent',manifest:appliedManifest('codex',{features:{
    go:{type:'method',description:'turn',version:'1'},
    [interrupt]:{type:'method',description:'stop current turn',version:'1',schema:{
      input:{type:'object',properties:{session:{type:'string'}},required:['session'],additionalProperties:false},
      output:{type:'object',properties:{interrupted:{type:'boolean'}},required:['interrupted']}}},
  }})});
  const visitor=store.create('~','user',{name:'visitor',email:'visitor@example.test',permissions:[{methods:'go'}]});
  store.setStatus(visitor.id,'working');
  const calls=[];
  let pending;
  const {controller}=instanceHarness(store,{work({input}) {
    calls.push(input);
    if (input.method==='go') {
      pending=Promise.withResolvers();
      return pending.promise;
    }
    if (!pending) throw Error('No active Codex turn');
    pending.resolve('done');
    return {interrupted:true};
  }});
  const call=(actor,method,data={})=>controller.call(actor,{node:app.id,method,data,timeoutMs:1000});
  await call(owner.id,'$.lifecycle.start');
  await assert.rejects(call(owner.id,interrupt,{session:'work'}),/No active/);
  const turn=call(owner.id,'go');
  await assert.rejects(call(visitor.id,interrupt,{session:'work'}),/denied/);
  await assert.rejects(call(owner.id,interrupt,'text'),/schema/);
  assert.deepEqual(calls.map(input=>input.method),[interrupt,'go']);
  assert.deepEqual(await call(owner.id,interrupt,{session:'work'}),{interrupted:true});
  assert.equal(await turn,'done');
  assert.deepEqual(calls.at(-1).data,{session:'work'});
});
