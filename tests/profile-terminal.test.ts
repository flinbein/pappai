import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {WebSocket} from 'ws';
import {createService} from '../src/server.ts';

test('named Codex terminal admission, origin, cwd and revocation', {timeout:45_000},async t=>{
  const linux=process.platform==='linux' && process.env.PAPPAI_TEST_BWRAP==='1';
  const parent=linux ? '/run/pappai/private' : tmpdir();
  mkdirSync(parent,{recursive:true,mode:0o700});
  const root=mkdtempSync(join(parent,'profile-terminal-')),directory=join(root,'named');
  mkdirSync(directory);
  const entry=join(directory,'runner.cjs');
  copyFileSync(new URL('./fixtures/profile-terminal-runner.cjs',import.meta.url),entry);
  copyFileSync(new URL('./fixtures/terminal-bootstrap.mjs',import.meta.url),join(directory,'terminal-bootstrap.mjs'));
  writeFileSync(join(directory,'codex'),'fixture',{mode:0o700});
  writeFileSync(join(directory,'codex-code-mode-host'),'fixture',{mode:0o700});
  const db=new DatabaseSync(':memory:'),origin='http://localhost',service=createService({db,origin,runnerRoot:root});
  t.after(async()=>{await service.close();db.close();rmSync(root,{recursive:true,force:true});});
  const {store,controller}=service;
  const admin=store.ensureAdmin('admin@example.test').id;
  const call=(node:string,method:string,data:unknown={})=>controller.call(admin,{node,method,data});
  await service.initialized;
  await call('~','$.runners.add',{name:'named',entrypoint:entry});
  const method='named.terminal',profile=store.create('~','profile',{name:'Shared'}).id;
  const grants=[{node:profile,methods:method}];
  const user=store.create('~','user',{name:'Member',email:'member@example.test',permissions:grants}).id;
  const client=store.create(admin,'client',{name:'Full grant',permissions:null}).id;
  const app=store.create('~','app',{name:'Runtime',permissions:null,manifest:{
    run:{type:'process',settings:{command:'/bin/true',cwd:'/tmp',features:{}}},executors:{mode:'oneShot'},
  }}).id;
  for (const id of [user,client,app]) store.setStatus(id,'working');
  const feature=(actor:string,origin?:Parameters<typeof controller.streamFeature>[6])=>
    controller.streamFeature(actor,profile,method,{},'terminal',undefined,origin);
  store.setStatus(profile,'stopped');
  assert.throws(()=>feature(admin,'browser'),/active USER session and PROFILE/);
  await call(profile,'$.lifecycle.start');
  assert.equal(feature(admin,'browser'),'codexAdmin');
  assert.throws(()=>feature(admin,'sandbox'),/unavailable from a sandbox/);
  assert.throws(()=>feature(admin,'oauth'),/active USER session/);
  assert.throws(()=>feature(admin),/active USER session/);
  assert.throws(()=>controller.streamFeature(admin,profile,method,{},'terminal',[{clientId:client,subjects:[]}],'administrator'),/active USER session/);
  assert.throws(()=>feature('~','administrator'),/active USER session/);
  assert.throws(()=>feature(app,'executor'),/active USER session/);
  assert.throws(()=>feature(user,'browser'),/scope/);
  await call(profile,'$.profile.scope.set',{scope:[user]});
  assert.equal(feature(user,'sandbox'),'codexUser');
  assert.throws(()=>controller.streamFeature(user,profile,method,{user:admin},'terminal',undefined,'browser'),/empty terminal input/);
  await assert.rejects(service.runner.prepareCli(admin,profile,method,{}),/USER launch context/);
  if (!linux) return;

  mkdirSync('/workspace',{recursive:true});
  const home=mkdtempSync('/workspace/profile-terminal-');
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  await service.enableAdminCli();
  service.server.listen(0,'127.0.0.1');await once(service.server,'listening');
  for (const id of [admin,user]) {
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,0)').run(id,id,Buffer.alloc(1));
    const expiry=Date.now()+120000;
    db.prepare('INSERT INTO web_sessions VALUES(?,?,?,?)').run(createHash('sha256').update(id).digest('hex'),id,expiry,expiry);
  }
  const start=async(id:string,nested=false,forced=false)=>{
    const {port}=service.server.address() as {port:number};
    const ws=new WebSocket('ws://127.0.0.1:'+port+'/api/ws/terminal?start=manual'+(forced?'&sandbox=1':''),
      {headers:{origin,host:'localhost',cookie:'pappai-local-session='+id}});
    let output='';
    const controls:any[]=[];
    ws.on('message',(raw,binary)=>{
      if (binary) {output+=raw.toString();ws.send(JSON.stringify({rendered:raw.length}));}
      else controls.push(JSON.parse(raw.toString()));
    });
    const done=once(ws,'close');
    await once(ws,'open');
    ws.send(JSON.stringify(nested ? {argv:['pappai','cli',profile,method]} : {cli:{node:profile,method}}));
    return {ws,controls,done,output:()=>output};
  };
  async function waitFor(check:()=>boolean,diagnostic=()=> '') {
    for (let i=0;i<180;i++){if(check()) return;await delay(25);}
    assert.fail('Timed out waiting for terminal fixture. '+diagnostic());
  }
  const ready=async(id:string,nested=false)=>{
    const session=await start(id,nested);
    await waitFor(()=>session.output().includes('}\r\n'),()=>JSON.stringify([session.controls,session.output()]));
    const state=JSON.parse(session.output().match(/READY (\{[^\r\n]+\})/)![1]);
    assert.equal(state.id,id);assert.equal(state.admin,id===admin ? id : null);
    assert.equal(state.privateTree,id===admin);assert.ok(state.modelSocket && state.binary);
    if (!nested) assert.equal(session.controls[0].sandboxed,id!==admin);
    return {...session,state};
  };
  const finish=async(session:Awaited<ReturnType<typeof ready>>)=>{
    session.ws.send(Buffer.from('\n'));await session.done;
  };
  for (const nested of [false,true]) {
    const a=await ready(admin,nested);assert.equal(a.state.cwd,'/workspace');await finish(a);
    const u=await ready(user,nested);assert.equal(u.state.cwd,'/tmp');await finish(u);
  }
  const forced=await start(admin,false,true);await forced.done;
  assert.match(forced.controls[0].error,/unavailable from a sandbox/);
  const exec=promisify(execFile);
  for (const id of [user,admin]) {
    const result=await exec('/bin/sh',['-c','printf "\\n" | pappai -u "$1" cli "$2" "$3"','terminal-test',id,profile,method]);
    assert.match(result.stdout,new RegExp('"id":"'+id+'"'));
  }
  await assert.rejects(exec('pappai',['cli',profile,method]),/active USER session/);
  await assert.rejects(exec('pappai',['-u',app,'cli',profile,method]),/active USER session/);
  await assert.rejects(exec('pappai',['-u',admin,'--with-rpc','run','pappai','cli',profile,method]),/unavailable from a sandbox/);
  await call(user,'$.user.env.set',{key:'HOME',value:home});
  const unavailable=await start(user);await unavailable.done;
  assert.match(unavailable.controls[0].error,/working directory is unavailable/);
  await call(user,'$.permissions.set',{permissions:[...grants,{write:home}]});
  const active=await ready(user,true);assert.equal(active.state.cwd,home);
  const privateHome=readdirSync('/run').filter(name=>name.startsWith('pappai-codex-home-'))
    .map(name=>join('/run',name)).find(path=>lstatSync(path).ino===active.state.state);
  assert.ok(privateHome);
  await call(profile,'$.profile.scope.set',{scope:[]});await active.done;
  await waitFor(()=>!existsSync(privateHome));
  const runtime=await ready(admin);
  await call(user,'$.permissions.set',{permissions:[...grants,{write:'/usr/local/bin/node'}]});await runtime.done;
  const writable=await start(admin);await writable.done;
  assert.match(writable.controls[0].error,/write the administrative terminal runtime/);
  await call(user,'$.permissions.set',{permissions:grants});
  const stopped=await ready(admin);
  await call(profile,'$.lifecycle.stop');await stopped.done;
  await call(profile,'$.lifecycle.start');
  const demoted=await ready(admin,true);
  await call(admin,'$.permissions.set',{permissions:grants});await demoted.done;
  await controller.call('~',{node:admin,method:'$.permissions.set',data:{permissions:null}});
  await call(profile,'$.profile.scope.set',{scope:[user]});
  const last=join(directory,'last-session');rmSync(last,{force:true});
  writeFileSync(join(directory,'pause'),'');
  const pending=await start(user);
  await waitFor(()=>existsSync(last));
  const gateway='/run/pappai/private/terminals/'+readFileSync(last,'utf8');
  await call(user,'$.permissions.set',{permissions:[]});await pending.done;
  await waitFor(()=>!existsSync(gateway));
  assert.ok(!pending.controls.some(frame=>frame.started));
});
