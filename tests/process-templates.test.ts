import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { ProcessRunner } from '../src/runner.ts';
import { generateProcessTemplate as generate, processTemplateForm as form } from '../src/process-templates.ts';

test('event handler validates its trigger, preserves other configurations and restores secret references',()=>{
  const draft=form('eventHandler',undefined).formData;
  draft.command={command:'node',args:['script.js']};
  draft.events='telegram.message.received';
  draft.node='TELEGRAM';
  draft.env={TOKEN:{secret:'telegram.token'}};
  assert.throws(()=>generate('eventHandler',{...draft,concurrency:0}),/concurrency/);
  const manifest=generate('eventHandler',draft);
  const {settings,options}=manifest.eventHandler;
  assert.deepEqual(settings.queue,{slots:1});
  assert.equal(options['telegram.token'].secret,true);
  assert.equal(settings.triggers[0].events,'telegram.message.received');
  assert.equal(settings.triggers[0].node,'TELEGRAM');
  assert.deepEqual(settings.triggers[0].run.env.TOKEN,{from:'options',select:'/telegram.token'});
  const other={settings:{events:{}}};
  manifest.other=other;
  const reopened=form('eventHandler',manifest);
  assert.deepEqual(reopened.formData.env,draft.env);
  assert.deepEqual(generate('eventHandler',reopened.formData,{manifest}).other,other);
  const blind=form('eventHandler',manifest,{readDenied:true});
  assert.equal(blind.formData.command.command,'');
  assert.ok(blind.elements.some(e=>e.level==='warning'));
  assert.equal(generate('eventHandler',draft,{manifest,readDenied:true}).other,undefined);
  const fromFile=form('eventHandler',undefined,{fileSource:true});
  assert.equal(fromFile.formData.events,'');
  assert.ok(fromFile.elements.some(e=>e.level==='warning'));
});

test('method names survive conversion, reserved env and repeated names report the offending field',()=>{
  const data=form('commandMethods',undefined).formData;
  const row=data.methods[0];
  row.command={command:'/bin/cat',args:[]};
  row.terminal=true;
  assert.throws(()=>generate('commandMethods',{methods:[row,row]}),/\/methods\/1\/name/);
  assert.throws(()=>generate('commandMethods',{methods:[{...row,env:{PAPPAI_CALLER:'x'}}]}),/\/methods\/0\/env\/PAPPAI_CALLER/);
  assert.throws(()=>generate('commandMethods',{methods:[{...row,terminal:false,pipe:false}]}));
  const manifest=generate('commandMethods',data);
  const {features,triggers}=manifest.commandMethods.settings;
  const feature=features.run;
  assert.deepEqual(feature.schema.input,{type:'object',maxProperties:0});
  assert.deepEqual(triggers[0].run.env.PAPPAI_CALLER,{from:'parameters',select:'/caller'});
  assert.equal(triggers[0].response,'stdio');
  assert.deepEqual(form('commandMethods',manifest).formData,data);
});

test('persistent process autorun starts the worker without adding an event rule',()=>{
  const data=form('persistentProcess',undefined).formData;
  data.command.command='/bin/cat';
  const subscriptions={incoming:{node:'~',events:'some.event'}};
  const existing={persistentProcess:{settings:{persistent:{main:{command:'/bin/cat',subscriptions}}}}};
  const manifest=generate('persistentProcess',{...data,autorun:true},{manifest:existing});
  assert.deepEqual(manifest.persistentProcess.settings.persistent.main.subscriptions,subscriptions);
  assert.equal(manifest.persistentProcess.settings.triggers,undefined);
  assert.equal(form('persistentProcess',manifest).formData.autorun,true);
  assert.equal(generate('persistentProcess',{...data,autorun:false},{manifest}).persistentProcess.settings.persistent.main.autorun,false);
});

test('one-shot event command reads one complete record through EOF and may write ordinary stdout',{timeout:8000},async t=>{
  const runner=new ProcessRunner();
  t.after(()=>runner.close());
  const exit=once(runner,'exit');
  const code="let input='';process.stdin.on('data',b=>input+=b);process.stdin.on('end',()=>{const r=JSON.parse(input);console.log('done');if(r.from!=='src'||r.event!=='changed'||r.data!==17||r.subscription!=='rule')process.exitCode=1})";
  runner.dispatch({id:'event',appId:'app',from:'src',event:'changed',subscription:'rule',data:17,mode:'oneShot',sandbox:{read:[],write:[],network:false},
    settings:{eventInput:true,command:process.execPath,args:['-e',code],cwd:'/tmp'}});
  assert.deepEqual((await exit)[0],{id:'event',appId:'app'});
});
