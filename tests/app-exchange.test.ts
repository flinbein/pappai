import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Controller } from '../src/controller.ts';
import { Store } from '../src/store.ts';

function setup(t,request=()=>({})) {
  const db=new DatabaseSync(':memory:');
  const store=new Store(db);
  const admin=store.ensureAdmin('process-test@example.test').id;
  const runner=Object.assign(new EventEmitter(),{respond(){}});
  const ctrl=new Controller(store,runner,{
    instanceConfiguration:(id)=>({settings:store.get(id).manifest.template.settings,options:{}}),
    instanceRequest:async (_runner,method,data,signal)=>request(method,data,signal),
  });
  const app=(name,features={},permissions=null)=>{
    const settings={features};
    const manifest={configuration:'worker',template:{settings},run:{type:'process',settings},executors:{mode:'oneShot'}};
    return store.create('~','app',{name,manifest,permissions}).id;
  };
  const call=(node,method,data={},options={})=>ctrl.call(admin,{node,method,data,timeoutMs:1000,...options});
  t.after(()=>{ctrl.shutdown();db.close();});
  return {admin,store,runner,ctrl,app,call};
}

test('a PROFILE method permission check and dispatch use the same default input',async t=>{
  const {admin,store,ctrl}=setup(t);
  const profile=store.create('~','profile',{name:'runner profile',permissions:[]}).id;
  ctrl.hooks.profileCall=async (_actor,_profile,_method,data)=>data;
  const action={type:'call',node:profile,method:'example.setup',data:null};
  const options={permissions:[{node:profile,methods:{'example.setup':{type:'object'}}}]};
  assert.deepEqual(ctrl.checkPermissions(admin,{action,...options}),{allowed:true});
  assert.deepEqual(await ctrl.call(admin,{...action,...options}),{});
  const onlyNull={permissions:[{node:profile,methods:{'example.setup':{type:'null'}}}]};
  assert.deepEqual(ctrl.checkPermissions(admin,{action,...onlyNull}),{allowed:false});
  await assert.rejects(ctrl.call(admin,{...action,...onlyNull}),/permission/i);
});

test('checking an event without data preserves the payload filter on delivery to an INSTANCE',async t=>{
  const events=[];
  const {ctrl,app,call}=setup(t,(method,data)=>{if(method==='event') events.push(data);return {};});
  const source=app('source',{work:{type:'event',description:'Work available.',version:'1'}});
  const recipient=app('receiver',{},[{node:source,events:{work:{type:'integer'}}}]);
  await Promise.all([source,recipient].map(id=>call(id,'$.lifecycle.start')));
  const action={type:'event',node:source,event:'work'};
  assert.deepEqual(ctrl.checkPermissions(recipient,{mode:'withoutData',action}),{decision:'dependsOnData'});
  ctrl.publish(source,{event:'work',data:'ignored'});
  ctrl.publish(source,{event:'work',data:1});
  assert.deepEqual(events.filter(x=>x.appId===recipient&&x.input.event==='work').map(x=>x.input.data),[1]);
});

test('revoking an admitted call permission cancels its request on the current INSTANCE',async t=>{
  const sent=[];
  const {app,call,store}=setup(t,(method,data,signal)=>{
    sent.push({method,data});
    if (method==='call') return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('Call cancelled')),{once:true}));
    return {};
  });
  const node=app('receiver',{go:{type:'method',description:'Go.',version:'1'}});
  const subject=store.create('~','team',{name:'subject',permissions:[{node,methods:'go'}]}).id;
  await call(node,'$.lifecycle.start');
  const pending=assert.rejects(call(node,'go',{}, {restrictPermissions:[subject]}),/cancelled/i);
  await call(subject,'$.permissions.set',{permissions:[]});
  await pending;
  assert.equal(sent.find(x=>x.method==='cancel').data.id,sent.find(x=>x.method==='call').data.input.id);
});
