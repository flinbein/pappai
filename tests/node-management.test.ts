import {createService} from '../src/server.ts';
import {DatabaseSync} from 'node:sqlite';
import {EventEmitter} from 'node:events';
import {Controller} from '../src/controller.ts';
import {Store} from '../src/store.ts';
import type {Assignment} from '../src/runner.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

async function fixture(t:any) {
  const db=new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost'});
  t.after(async()=>{ await service.close(); db.close(); });
  await service.initialized;
  const {store,controller}=service;
  const owner=store.ensureAdmin('owner@example.test');
  const call=(node:string,method:string,data:object={})=>controller.call(owner.id,{node,method,data});
  return {store,controller,owner,call};
}

test('node changes retain identity and route move events using the old and new branches',async t=>{
  const {store,controller,owner,call}=await fixture(t);
  const old=store.create('~','team',{name:'Old'});
  const next=store.create('~','team',{name:'New'});
  const source=store.create(old.id,'team',{name:'Branch'});
  const profile=store.create(source.id,'profile',{name:'Profile'});
  const events:any[]=[];
  controller.connectUser(owner.id,(item,selects)=>{
    if (item.from===profile.id) events.push([item.event,(selects??store.selects.bind(store))(owner.id,item.from,old.id+'/**'),item.data]);
    return true;
  });
  assert.deepEqual(await call(profile.id,'$.node.rename',{name:'Renamed'}),{});
  assert.equal(store.get(profile.id)?.name,'Renamed');
  assert.deepEqual(await call('~','$.children.move',{source:source.id,target:next.id}),{});
  assert.equal(store.get(source.id)?.parentId,next.id);
  assert.deepEqual(events.filter(([name])=>name?.startsWith('$.node.')).map(([name,inOld,data])=>[name,inOld,data.reason]),[
    ['$.node.nameChanged',true,undefined],['$.node.deleted',true,'moved'],['$.node.created',false,'moved'],
  ]);
  assert.equal(events.find(([name])=>name==='$.node.created')?.[2].parentId,source.id);
});

test('team deletion blocks nonempty deletion, preserves outside members, and revokes child clients',async t=>{
  const {store,call}=await fixture(t);
  const team=store.create('~','team',{name:'Delete'});
  const user=store.create(team.id,'user',{name:'person@example.test',email:'person@example.test'});
  const client=store.create(user.id,'client',{name:'Client'});
  const outside=store.create('~','profile',{name:'Outside'});
  await call(team.id,'$.team.members.add',{memberId:outside.id});
  await assert.rejects(call(team.id,'$.node.delete',{empty:true}),/not empty/i);
  await assert.rejects(call('~','$.node.delete'),/workspace/i);
  assert.deepEqual(await call(team.id,'$.node.delete'),{warnings:[]});
  for (const id of [team.id,user.id,client.id]) assert.equal(store.get(id),undefined);
  assert.ok(store.get(outside.id));
  assert.deepEqual(await call(outside.id,'$.memberships.list'),[]);
});

test('new teams grant child management and creation rejects inconsistent user identity',async t=>{
  const {store,call}=await fixture(t);
  const {id}=await call('~','$.children.createTeam',{name:'Tools'});
  assert.deepEqual(store.get(id)?.permissions,[{node:'./**',methods:true,events:true,delivery:true,discover:true,network:true,http:true,checkPermissions:true},{node:'.',methods:'$.children.**'}]);
  await assert.rejects(call(id,'$.children.createUser',{name:'Other',email:'alice@example.test'}),/name.*email/i);
  const {id:user}=await call(id,'$.children.createUser',{name:'alice@example.test',email:'alice@example.test'});
  await assert.rejects(call(user,'$.node.rename',{name:'Other'}),/USER/);
});


test('an unconfirmed stop preserves the branch unless explicitly forced',async t=>{
  const db=new DatabaseSync(':memory:');
  const store=new Store(db);
  const owner=store.ensureAdmin('owner@example.test');
  const team=store.create('~','team',{name:'Temporary'});
  const app=store.create(team.id,'app',{name:'Worker',manifest:{
    run:{type:'fixture',settings:{features:{run:{type:'method',version:'1',description:'Run'}}}},
    executors:{mode:'persistent'},
  }});
  const jobs=new Map<string,Assignment>();
  const runner=Object.assign(new EventEmitter(),{
    dispatch(job:Assignment) { jobs.set(job.id!,job); },
    stop(id:string) { const job=jobs.get(id)!; this.emit('exit',{id,appId:job.appId,stopFailed:true}); },
    deliver(){}, rejectReply(){}, respond(){}, notify(){},
  });
  const cleanups:unknown[]=[];
  const controller=new Controller(store,runner,{async cleanupNodes(apps,profiles,defer){
    cleanups.push({apps,profiles,defer}); return ['fixture'];
  }});
  t.after(()=>{controller.shutdown();db.close();});
  store.setStatus(app.id,'working');
  const active=controller.call(owner.id,{node:app.id,method:'run'});
  const workRejected=assert.rejects(active);
  const remove=(data:object)=>controller.call(owner.id,{node:team.id,method:'$.node.delete',data});
  await assert.rejects(remove({}),{appIds:[app.id]});
  await workRejected;
  assert.ok(store.get(team.id));
  assert.equal(store.get(app.id)?.status,'error');
  assert.deepEqual(await remove({force:true}),{warnings:[
    {code:'STOP_UNCONFIRMED',appIds:[app.id]},{code:'CLEANUP_PENDING',runner:'fixture'},
  ]});
  assert.equal(store.get(team.id),undefined);
  assert.deepEqual(cleanups,[{apps:[],profiles:[],defer:true}]);
});

test('deleting a profile clears both bindings and only stops APPs that depend on it',async t=>{
  const {store,call}=await fixture(t);
  const profile=store.create('~','profile',{name:'Profile',scope:[true]});
  store.setStatus(profile.id,'working');
  const app=(type:string)=>store.create('~','app',{name:type,profile:profile.id,
    manifest:{run:{type,settings:{command:'test',cwd:process.cwd(),features:{}}},executors:{mode:'persistent'}}});
  const optional=app('process'),required=app('fixture');
  for (const n of [optional,required]) store.setStatus(n.id,'working');
  await call(profile.id,'$.node.delete');
  assert.equal(store.get(optional.id)?.status,'working');
  assert.equal(store.get(required.id)?.status,'stopped');
  assert.equal(store.get(optional.id)?.profile,null);
  assert.equal(store.get(required.id)?.profile,null);
});
