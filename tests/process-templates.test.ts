import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { ProcessRunner } from '../src/runner.ts';
import { generateProcessTemplate as generate, processTemplateForm as form } from '../src/process-templates.ts';
import { compileSubscriptions } from '../src/subscriptions.ts';

test('event handler mode validates active fields, preserves unrelated variants and restores secret references',()=>{
  const draft=form('eventHandler',undefined).formData;
  draft.command={command:'node',args:['script.js']};
  draft.env={TOKEN:{secret:'telegram.token'}};
  assert.throws(()=>generate('eventHandler',{...draft,concurrency:0}),/concurrency/);
  const manifest=generate('eventHandler',{...draft,mode:'persistent',concurrency:'stale'});
  assert.deepEqual(manifest.run.eventHandler.executors,{mode:'persistent'});
  assert.equal(manifest.options['telegram.token'].secret,true);
  assert.deepEqual(manifest.run.eventHandler.settings.rpc.env.TOKEN,{from:'options',select:'/telegram.token'});
  const other={settings:{events:{}},executors:{mode:'oneShot'}};
  manifest.run.other=other;
  const reopened=form('eventHandler',manifest);
  assert.deepEqual(reopened.formData.env,draft.env);
  assert.deepEqual(generate('eventHandler',reopened.formData,{manifest}).run.other,other);
  const blind=form('eventHandler',manifest,{readDenied:true});
  assert.equal(blind.formData.command.command,'');
  assert.ok(blind.elements.some(e=>e.level==='warning'));
  assert.equal(generate('eventHandler',draft,{manifest,readDenied:true}).run.other,undefined);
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
  const feature=manifest.run.commandMethods.settings.features.run;
  assert.deepEqual(feature.schema.input,{type:'object',maxProperties:0});
  assert.deepEqual(feature.command.env.PAPPAI_CALLER,{from:'parameters',select:'/caller'});
  assert.deepEqual(form('commandMethods',manifest).formData,data);
});

test('persistent process autorun adds a single local rule and preserves other subscriptions',()=>{
  const data=form('persistentProcess',undefined).formData;
  data.command.command='/bin/cat';
  const existing={run:{},subscriptions:[{node:'~',events:'some.event'}]};
  const manifest=generate('persistentProcess',{...data,autorun:true},{manifest:existing});
  const rules=compileSubscriptions(manifest.subscriptions);
  assert.equal(rules.length,2);
  assert.equal(rules[1].node,'.');
  for (const name of ['$.node.init','$.lifecycle.statusChanged','$.app.restarted','$.app.executors.failed']) assert.ok(rules[1].matches(name,{}));
  assert.equal(form('persistentProcess',manifest).formData.autorun,true);
  assert.deepEqual(generate('persistentProcess',{...data,autorun:false},{manifest}).subscriptions,existing.subscriptions);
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
