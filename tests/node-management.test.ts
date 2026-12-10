import {createService} from '../src/server.ts';
import {DatabaseSync} from 'node:sqlite';
import {EventEmitter} from 'node:events';
import {Controller} from '../src/controller.ts';
import {Store} from '../src/store.ts';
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
  const outside=store.create('~','profile',{name:'Outside',permissions:null});
  const {id:outbound}=await call(team.id,'$.children.createMembership',{target:outside.id});
  const other=store.create('~','team',{name:'Other'});
  const {id:inbound}=await call(other.id,'$.children.createMembership',{target:user.id});
  await call(outbound,'$.lifecycle.start');
  assert.equal((await call(outside.id,'$.memberships.list'))[0]?.id,outbound);
  await assert.rejects(call(team.id,'$.node.delete',{empty:true}),/not empty/i);
  await assert.rejects(call('~','$.node.delete'),/workspace/i);
  assert.deepEqual(await call(team.id,'$.node.delete'),{warnings:[]});
  for (const id of [team.id,user.id,client.id,outbound,inbound]) assert.equal(store.get(id),undefined);
  assert.ok(store.get(outside.id));
  assert.ok(store.get(other.id));
  assert.deepEqual(await call(outside.id,'$.memberships.list'),[]);
});

test('new teams grant child management and accept display names and optional shared email for users',async t=>{
  const {store,call}=await fixture(t);
  const {id}=await call('~','$.children.createTeam',{name:'Tools'});
  assert.deepEqual(store.get(id)?.permissions,[{node:'./**',methods:true,events:true,discover:true,network:true,http:true,checkPermissions:true},{node:'.',methods:'$.children.**'}]);
  const {id:user}=await call(id,'$.children.createUser',{name:'Alice',email:'alice@example.test'});
  const {id:second}=await call(id,'$.children.createUser',{name:'Second account',email:'alice@example.test'});
  const {id:noEmail}=await call(id,'$.children.createUser',{name:'No address'});
  assert.equal(store.get(user)?.name,'Alice');
  assert.equal(store.get(second)?.email,store.get(user)?.email);
  assert.equal(store.get(noEmail)?.email,null);
  await assert.rejects(call(user,'$.node.rename',{name:'Other'}),/USER/);
});

test('membership cycles delegate through nested teams, and direct links report their own lifecycle',async t=>{
  const {store,controller,owner,call}=await fixture(t);
  const target=store.create('~','profile',{name:'Resource'});
  const team=(parent:string,name:string)=>store.create(parent,'team',{name,permissions:null});
  const team1=team('~','TEAM_1'),team2=team(team1.id,'TEAM_2');
  const team3=team('~','TEAM_3'),team4=team(team3.id,'TEAM_4');
  const home=store.create('~','team',{name:'TEAM_5',permissions:[{membership:true}]});
  const user=store.create(home.id,'user',{name:'Visitor',permissions:[{
    membership:true,node:team4.id+'/*',
  }]});
  await call(user.id,'$.lifecycle.start');
  const link=async(parent:string,target:string)=>{
    const {id}=await call(parent,'$.children.createMembership',{target});
    await call(id,'$.permissions.set',{permissions:null});
    return id;
  };
  const link1=await link(team2.id,team3.id),link2=await link(team3.id,team4.id);
  const link3=await link(team4.id,user.id),link4=await link(team4.id,team2.id);
  await call(team3.id,'$.permissions.set',{permissions:[{membership:true}]});
  await call(team4.id,'$.permissions.set',{permissions:[{membership:true}]});
  assert.equal(store.selects(team4.id,user.id,link3+'/&'),true);
  assert.equal(store.selects(team2.id,user.id,link1+'/&/**/*/&'),true);
  assert.equal(store.selects(team2.id,home.id,link1+'/&/**/*/&/..'),true);
  assert.equal(store.selects(team4.id,home.id,'@/..',undefined,user.id),true);
  assert.equal(store.selects(team4.id,user.id,['!'+link3+'/&',true]),false);
  assert.equal(store.selects(team4.id,user.id,user.id+'/&'),false);
  assert.deepEqual(await call(user.id,'$.memberships.list'),[]);
  assert.deepEqual(await call(link3,'$.membership.get'),{targetId:user.id});

  const events:{from:string; event:string; data:unknown}[]=[];
  controller.connectUser(owner.id,item=>{ events.push(item); return true; });
  for (const id of [link1,link2,link3,link4]) await call(id,'$.lifecycle.start');
  const direct=()=>call(user.id,'$.memberships.list');
  assert.deepEqual(await direct(),[{id:link3,parentId:team4.id,type:'membership',name:'Visitor',status:'working'}]);
  const userEvents=(event:string)=>events.filter(item=>item.from===user.id && item.event===event).map(item=>item.data);
  assert.deepEqual(userEvents('$.memberships.changed'),[{membershipId:link3,action:'added'}]);
  const read=()=>controller.call(user.id,{node:target.id,method:'$.node.get'});
  assert.equal((await read()).id,target.id);
  assert.equal(store.isAdmin(user.id),false);

  events.length=0;
  await call(home.id,'$.permissions.set',{permissions:[{membership:true,deny:true},{membership:true}]});
  assert.deepEqual(await direct(),[]);
  assert.deepEqual(userEvents('$.memberships.changed'),[{membershipId:link3,action:'removed'}]);
  assert.equal(store.get(link3)?.status,'working');
  await call(home.id,'$.permissions.set',{permissions:[{membership:true}]});
  assert.equal((await direct())[0]?.id,link3);

  events.length=0;
  await call(team2.id,'$.permissions.set',{permissions:[{membership:true}]});
  await assert.rejects(read(),/permission denied/i);
  assert.ok(userEvents('$.effectivePermissions.invalidated').length);
  assert.equal((await direct())[0]?.id,link3);
  assert.deepEqual(userEvents('$.memberships.changed'),[]);

  events.length=0;
  await call('~','$.children.move',{source:link3,target:team2.id});
  assert.equal(store.get(link3)?.parentId,team2.id);
  assert.deepEqual(await direct(),[]);
  assert.ok(userEvents('$.effectivePermissions.invalidated').length);
  assert.deepEqual(userEvents('$.memberships.changed'),[]);
});

test('an unconfirmed stop preserves the branch unless explicitly forced',async t=>{
  const db=new DatabaseSync(':memory:');
  const store=new Store(db);
  const owner=store.ensureAdmin('owner@example.test');
  const team=store.create('~','team',{name:'Temporary'});
  const settings={features:{run:{type:'method',version:'1',description:'Run'}}};
  const app=store.create(team.id,'app',{name:'Worker',manifest:{
    configuration:'main',template:{settings},run:{type:'fixture',settings},executors:{mode:'oneShot'},
  }});
  const cleanups:unknown[]=[];
  const controller=new Controller(store,new EventEmitter(),{
    instanceConfiguration:()=>({settings,options:{}}),
    async instanceRequest(_runner,operation,_data,signal){
      if (operation==='stop') throw Error('Fixture could not confirm instance stop');
      if (operation==='call') return new Promise((_resolve,reject)=>{
        signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true});
      });
      return {};
    },
    async cleanupNodes(apps,profiles,defer){
      cleanups.push({apps,profiles,defer}); return ['fixture'];
    },
  });
  t.after(()=>{controller.shutdown();db.close();});
  const call=(node:string,method:string,data:object={})=>controller.call(owner.id,{node,method,data});
  await call(app.id,'$.lifecycle.start');
  const workRejected=assert.rejects(call(app.id,'run'));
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
  const db=new DatabaseSync(':memory:'),store=new Store(db);
  const owner=store.ensureAdmin('owner@example.test');
  const stopped=[];
  const controller=new Controller(store,new EventEmitter(),{
    instanceConfiguration:()=>({settings:{},options:{}}),
    async instanceRequest(_runner,operation,data){
      if (operation==='stop') stopped.push(data.appId);
      return {};
    },
  });
  t.after(()=>{controller.shutdown();db.close();});
  const call=(node:string,method:string,data:object={})=>controller.call(owner.id,{node,method,data});
  const profile=store.create('~','profile',{name:'Profile',scope:[true]});
  store.setStatus(profile.id,'working');
  const app=(type:string)=>store.create('~','app',{name:type,profile:profile.id,manifest:{
    configuration:'main',template:{settings:{}},run:{type,settings:{features:{}}},executors:{mode:'oneShot'},
  }});
  const optional=app('process'),required=app('fixture');
  for (const n of [optional,required]) await call(n.id,'$.lifecycle.start');
  await call(profile.id,'$.node.delete');
  assert.equal(store.get(optional.id)?.status,'working');
  assert.equal(store.get(required.id)?.status,'stopped');
  assert.equal(store.get(optional.id)?.profile,null);
  assert.equal(store.get(required.id)?.profile,null);
  assert.deepEqual(stopped,[required.id]);
});

test('node icons are canonical single emoji and changes are authorized, durable and observable', async t=>{
  const {store,controller,owner,call}=await fixture(t);
  const target=store.create('~','team',{name:'Tools'});
  const viewer=store.create('~','user',{name:'Viewer',permissions:[{node:target.id,discover:true}]});
  store.setStatus(viewer.id,'working');
  const current=()=>controller.discover(owner.id,{}).find(node=>node.id===target.id);
  const events:unknown[]=[];
  controller.connectUser(owner.id,item=>{
    if (item.from===target.id && item.event==='$.node.iconChanged') events.push(item.data);
    return true;
  });
  assert.equal(current()?.icon,undefined);
  assert.equal((await call(target.id,'$.node.get')).icon,undefined);
  const help=controller.help(owner.id,{node:target.id,features:['$.node.setIcon','$.node.iconChanged']});
  assert.equal(help['$.node.setIcon']?.type,'method');
  assert.equal(help['$.node.iconChanged']?.type,'event');
  await assert.rejects(controller.call(viewer.id,{node:target.id,method:'$.node.setIcon',data:{icon:'🧪'}}),/Permission denied/);
  assert.equal(current()?.icon,undefined);
  for (const [input,icon] of [
    ['👨‍👩‍👧‍👦','👨‍👩‍👧‍👦'],['👩🏽‍💻','👩🏽‍💻'],['🇨🇾','🇨🇾'],['1️⃣','1️⃣'],
    ['❤','❤️'],['❤️','❤️'],['  🏳️‍🌈  ','🏳️‍🌈'],
  ]) {
    assert.deepEqual(await call(target.id,'$.node.setIcon',{icon:input}),{icon});
    assert.equal(current()?.icon,icon);
    assert.equal(controller.discover(viewer.id,{}).find(node=>node.id===target.id)?.icon,icon);
    assert.equal((await call(target.id,'$.node.get')).icon,icon);
    assert.equal(new Store(store.db).get(target.id)?.icon,icon);
  }
  for (const icon of ['', ' ', 'á', '🧪🧪', '🏽', '🇦', '🧪‍🧪', '❤︎', '🧪\n🧪', '🧪\0']) {
    await assert.rejects(call(target.id,'$.node.setIcon',{icon}),/single Unicode emoji/);
  }
  assert.equal(current()?.icon,'🏳️‍🌈');
  assert.deepEqual(await call(target.id,'$.node.setIcon',{icon:null}),{icon:null});
  assert.deepEqual(await call(target.id,'$.node.setIcon',{icon:null}),{icon:null});
  assert.equal(current()?.icon,undefined);
  assert.equal((await call(target.id,'$.node.get')).icon,undefined);
  assert.deepEqual(events,['👨‍👩‍👧‍👦','👩🏽‍💻','🇨🇾','1️⃣','❤️','🏳️‍🌈',null].map(icon=>({icon})));
});
