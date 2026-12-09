import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { Store } from '../src/store.ts';
import { Controller } from '../src/controller.ts';

const feature = {type:'method',version:'1',description:'Trim text.',schema:{input:{type:'string'},output:{type:'string'}}};
function applied(entry=feature) {
  const settings={features:{extract:entry}};
  return {configuration:'worker',template:{settings},run:{type:'process',settings},executors:{mode:'oneShot'}};
}
function setup(t,request) {
  const db=new DatabaseSync(':memory:');
  const store=new Store(db);
  const admin=store.ensureAdmin('admin@example.test');
  const runner=Object.assign(new EventEmitter(),{respond(){}});
  const app=store.create('~','app',{name:'Extract',permissions:null,manifest:applied()});
  const controller=new Controller(store,runner,{
    instanceConfiguration:()=>({settings:app.manifest.template.settings,options:{}}),
    instanceRequest:async (_runner,method,data,signal)=>request(method,data,signal),
  });
  const call=(method:string,data:unknown={})=>controller.call(admin.id,{node:app.id,method,data,timeoutMs:1000});
  t.after(()=>{controller.shutdown();db.close();});
  return {app,call,controller,runner};
}

test('stop closes the INSTANCE and invalidates outstanding work',async t=>{
  const actions:string[]=[];
  const {call}=setup(t,(method,_data,signal)=>{
    actions.push(method);
    if (method==='call') return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('APP stopped')),{once:true}));
    return {};
  });
  await call('$.lifecycle.start');
  const pending=assert.rejects(call('extract','one'),/stopped/);
  await call('$.lifecycle.stop');
  await pending;
  assert.equal((await call('$.lifecycle.get')).status,'stopped');
  assert.deepEqual(await call('$.app.executors.get'),{snapshot:null});
  assert.deepEqual(actions,['configure','event','call','stop']);
});

test('outstanding calls use their captured output schema after the catalog changes',async t=>{
  const awaiting:((value:unknown)=>void)[]=[];
  const {call,app,controller}=setup(t,(method)=>method==='call' ? new Promise(resolve=>awaiting.push(resolve)) : {});
  await call('$.lifecycle.start');
  const first=call('extract','original');
  controller.applyManifest(app.id,applied({...feature,version:'2',schema:{...feature.schema,output:{type:'integer'}}}));
  const second=call('extract','new');
  awaiting[0]('old result');
  awaiting[1](2);
  assert.equal(await first,'old result');
  assert.equal(await second,2);
});

test('an unconfirmed INSTANCE stop requires an explicit forced start',async t=>{
  let failStop=true;
  const {call}=setup(t,(method)=>{
    if (method==='stop' && failStop) throw Error('Stop unconfirmed');
    return {};
  });
  await call('$.lifecycle.start');
  await assert.rejects(call('$.lifecycle.stop'),/Stop unconfirmed/);
  assert.equal((await call('$.lifecycle.get')).status,'error');
  await assert.rejects(call('$.lifecycle.start'),/forceStart/);
  failStop=false;
  await call('$.app.forceStart');
  assert.equal((await call('$.lifecycle.get')).status,'working');
});

for (const stage of ['configure','resume']) test('stop wins while INSTANCE '+stage+' is pending',async t=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let entered!:()=>void;
  const waiting=new Promise<void>(resolve=>{entered=resolve;});
  const actions:string[]=[];
  const {call}=setup(t,async method=>{
    actions.push(method);
    if (method===stage) {entered();await gate;}
    return method==='configure' ? {resume:true} : {};
  });
  const started=call('$.lifecycle.start');
  const cancelled=assert.rejects(started);
  await waiting;
  const stopped=call('$.lifecycle.stop');
  release();
  await stopped;
  await cancelled;
  assert.equal((await call('$.lifecycle.get')).status,'stopped');
  assert.equal(actions.filter(method=>method==='stop').length,1);
});

test('explicit stop wins while restart waits to switch runners',async t=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let entered!:()=>void;
  const waiting=new Promise<void>(resolve=>{entered=resolve;});
  const actions:string[]=[];
  const {call,controller}=setup(t,async method=>{
    actions.push(method);
    if (method==='stop') {entered();await gate;}
    return {};
  });
  const manifest=applied();
  manifest.run.type='replacement';
  controller.hooks.desiredInstance=()=>({manifest,configuration:{settings:manifest.template.settings,options:{}}});
  await call('$.lifecycle.start');
  const restart=assert.rejects(call('$.app.restart'),/stopp|interrupt/i);
  await waiting;
  const stopped=call('$.lifecycle.stop');
  release();
  await stopped;
  await restart;
  assert.equal((await call('$.lifecycle.get')).status,'stopped');
  assert.equal(actions.filter(method=>method==='configure').length,1);
});

test('a working APP without snapshot capability returns no data without runner IPC',async t=>{
  const actions:string[]=[];
  const {call,controller}=setup(t,(method)=>{actions.push(method);return {};});
  controller.hooks.hasExecutorSnapshot=()=>false;
  await call('$.lifecycle.start');
  assert.equal((await call('$.lifecycle.get')).status,'working');
  assert.deepEqual(await call('$.app.executors.get'),{snapshot:null});
  assert.deepEqual(actions,['configure','event']);
});
