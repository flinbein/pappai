import {configuredApp} from './configured-app.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createService } from '../src/server.ts';
import { compilePolicySchema } from '../src/policy-schema.ts';

test('APP instances receive admitted calls and events after the runner is ready', async t => {
  const dir=mkdtempSync(join(tmpdir(),'pappai-app-instance-'));
  const install=join(dir,'instance-fixture');
  mkdirSync(install);
  const entrypoint=join(install,'adapter.cjs');
  writeFileSync(entrypoint,`
    const instances=new Map();
    process.on('message',message=>{
      if (message.type==='close') return process.disconnect();
      if (message.type!=='runnerCall') return;
      const {id,method,data}=message;
      const reply=result=>process.send({type:'runnerReply',payload:{id,result}});
      if (method==='@instance.configure') {
        return setTimeout(()=>{instances.set(data.appId,{events:[], options:data.configuration.options});reply({});},75);
      }
      if (method==='@instance.stop') { instances.delete(data.appId); return reply({}); }
      if (method==='@instance.state') return reply({active:0,slots:{busy:0,limit:8},queue:{pending:0,limit:100}});
      if (method==='@instance.event') { instances.get(data.appId).events.push(data.input); return reply({}); }
      if (method==='@instance.call') return reply({...instances.get(data.appId),caller:data.input.from});
    });
    process.send({type:'runnerReady',payload:{appInstances:true,appExecutorSnapshot:true,manifestDocumentation:'Use the inspect feature.',configurationOptions:{runnerTag:{type:'text',default:'registered'}},runConfigurationSchema:{
      type:'object',additionalProperties:false,required:['settings'],
      properties:{settings:{type:'object',properties:{features:{type:'object'}},additionalProperties:false}},
    }}});
  `);
  const db=new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost',runnerRoot:dir});
  t.after(async()=>{await service.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await service.initialized;
  const admin=service.store.ensureAdmin('root@example.test');
  const call=(node:string,method:string,data:unknown={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:3000});
  await call('~','$.runners.add',{name:'instance-fixture',entrypoint});
  for (let count=0;count<100 && !service.runner.configurations().some(entry=>entry.name==='instance-fixture');count++)
    await new Promise(resolve=>setTimeout(resolve,10));
  const {id}=await configuredApp(call,'~',{name:'Instance',permissions:null,source:{manifest:{
    instance:{settings:{features:{inspect:{type:'method',version:'1',description:'Inspect events'}}}},
  }}});
  const guide=await call(id,'$.app.manifest.getSettingsSchema',{runner:'instance-fixture'});
  assert.match(guide.doc,/Use the inspect feature/);
  assert.match(guide.doc,/runnerTag/);
  const validate=compilePolicySchema(guide.schema);
  assert.ok(validate({}),JSON.stringify(validate.errors));
  assert.equal(validate({settings:{}}),false);
  assert.deepEqual(await call(id,'$.app.executors.get'),{snapshot:null});
  await call(id,'$.app.runnerConfiguration.set',{configuration:'instance',runner:'instance-fixture'});
  const starting=call(id,'$.lifecycle.start');
  assert.notEqual(service.store.get(id)?.status,'working');
  await starting;
  assert.equal(service.store.get(id)?.status,'working');
  assert.deepEqual(await call(id,'$.app.executors.get'),{snapshot:{active:0,slots:{busy:0,limit:8},queue:{pending:0,limit:100}}});
  service.controller.emitSystem('~','external.update',{example:1},id);
  const inspected=await call(id,'inspect');
  assert.equal(inspected.caller,admin.id);
  assert.deepEqual(inspected.options,{runnerTag:'registered'});
  assert.ok(inspected.events.some(event=>event.event==='external.update' && event.data.example===1));
  await call(id,'$.lifecycle.stop');
  assert.equal(service.store.get(id)?.status,'stopped');
  assert.deepEqual(await call(id,'$.app.executors.get'),{snapshot:null});
});

test('a management-only runner can register and a legacy APP runner is rejected',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pappai-custom-runner-'));
  const install=join(dir,'tools');
  mkdirSync(install);
  const entrypoint=join(install,'adapter.cjs');
  writeFileSync(entrypoint,`
    process.send({type:'runnerReady',payload:{methods:{version:{description:'Runner version'}}}});
    process.on('message', msg=>{
      if(msg.type==='runnerCall') process.send({type:'runnerReply',payload:{id:msg.id,result:process.env.PAPPAI_RUNNER_NAME}});
      if(msg.type==='close') process.disconnect();
    });
  `);
  const db=new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost',runnerRoot:dir});
  t.after(async()=>{await service.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await service.initialized;
  const admin=service.store.ensureAdmin('registry@example.test');
  const call=(node,method,data={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:3000});
  await call('~','$.runners.add',{name:'tools',entrypoint});
  assert.equal(await call('~','runners.tools.version'),'tools');
  assert.equal(service.runner.configurations().some(entry=>entry.name==='tools'),false);
  const {id}=await configuredApp(call,'~',{name:'Example'});
  await assert.rejects(call(id,'$.app.manifest.getSettingsSchema',{runner:'tools'}),/Runner unavailable/);
  const legacy=join(install,'old.cjs');
  writeFileSync(legacy,`process.send({type:'runnerReady',payload:{runConfigurationSchema:{type:'object',additionalProperties:false}}});
    process.on('message',message=>{if(message.type==='close') process.disconnect();});`);
  await assert.rejects(call('~','$.runners.restart',{name:'tools',entrypoint:legacy}),/requires appInstances/);
  assert.equal(await call('~','runners.tools.version'),'tools');
  const replacement=join(install,'replacement.cjs');
  writeFileSync(replacement,"process.send({type:'runnerReady',payload:{}});process.on('message',m=>{if(m.type==='close')process.disconnect()});");
  await call('~','$.runners.restart',{name:'tools',entrypoint:replacement});
  assert.equal((await call('~','$.runners.list')).find(r=>r.name==='tools').previousEntrypoint,entrypoint);
  await call('~','$.runners.delete',{name:'tools'});
  assert.equal(existsSync(install),false);
});

test('registered profile host reads an input through the actual caller file view',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pappai-profile-input-'));
  mkdirSync(join(dir,'fixture'));
  const entrypoint=join(dir,'fixture','adapter.cjs');
  const file=join(dir,'synthetic.json');
  writeFileSync(file,'{"example":true}');
  writeFileSync(entrypoint,`
    process.on('message', msg=>{
      if (msg.type==='close') return process.disconnect();
      if (msg.type==='profileCall') process.send({type:'profileRead',payload:{id:msg.id,requestId:'read',path:msg.data.file}});
      if (msg.type==='profileFile') process.send({type:'profileReply',payload:{id:msg.id,
        ...(msg.error ? {error:msg.error} : {result:{bytes:Buffer.from(msg.content,'base64').length}})}});
    });
    process.send({type:'profileMethods',payload:{methods:['check']}});
    const profileDocuments={'':{description:'Runner profile',doc:'Runner overview',version:'1'},storage:{description:'Stored records',version:'1'}};
    const profileMethodDocs={check:{type:'method',version:'1',description:'Read the fixture',doc:'Provide a readable file.',schema:{input:{type:'object',properties:{file:{type:'string'}},required:['file'],additionalProperties:false},output:{type:'object',properties:{bytes:{type:'integer'}},required:['bytes'],additionalProperties:false}}}};
    process.send({type:'runnerReady',payload:{profileDocuments,profileMethodDocs,}});
  `);
  const db=new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost',runnerRoot:dir});
  t.after(async()=>{await service.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const {store,controller}=service;
  const admin=store.ensureAdmin('owner@example.test');
  const call=(actor,node,method,data={})=>controller.call(actor,{node,method,data,timeoutMs:2500});
  await call(admin.id,'~','$.runners.add',{name:'fixture',entrypoint});
  const {id}=await call(admin.id,'~','$.children.createProfile',{name:'profile'});
  assert.deepEqual(await call(admin.id,id,'fixture.check',{file}),{bytes:16});
  const summary=controller.help(admin.id,{node:id,doc:true});
  assert.equal(summary.fixture?.doc,'Runner overview');
  assert.deepEqual(summary.fixture?.provides,{documents:1,methods:1});
  assert.equal(summary['fixture.check'],undefined);
  const help=controller.help(admin.id,{node:id,features:'fixture.**',schema:true,doc:true});
  assert.equal(help['fixture.storage']?.type,'document');
  assert.equal(help['fixture.check']?.description,'Read the fixture');
  assert.equal(help['fixture.check']?.doc,'Provide a readable file.');
  assert.deepEqual(help['fixture.check']?.schema?.output?.required,['bytes']);
  const restricted=store.create('~','user',{name:'reader',email:'reader@example.test',permissions:[{node:id,methods:'fixture.check'}]});
  store.setStatus(restricted.id,'working');
  await assert.rejects(call(restricted.id,id,'fixture.check',{file}),/unavailable or access denied/);
});
