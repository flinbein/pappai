import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createService } from '../src/server.ts';
import { cliLaunchPlan } from '../src/runner-installation.ts';
import { configuredApp } from './configured-app.mjs';

test('a registered Codex alias inherits via PROFILE scope and stops the APP on revocation', async t => {
  const root=mkdtempSync(join(tmpdir(),'pappai-inheritance-'));
  const runner='codex-stable';
  const directory=join(root,runner);
  mkdirSync(directory);
  const entrypoint=join(directory,'runner.cjs');
  writeFileSync(entrypoint,`
    process.on('message',message=>{
      if(message.type==='close') process.disconnect();
      if(message.type==='runnerCall' && ['@instance.configure','@instance.stop'].includes(message.method))
        process.send({type:'runnerReply',payload:{id:message.id,result:{}}});
    });
    process.send({type:'runnerReady',payload:{kind:'codex',appInstances:true,runConfigurationSchema:{
      type:'object',additionalProperties:false,properties:{settings:{type:'object',additionalProperties:false}},required:['settings'],
    }}});
  `);
  const db=new DatabaseSync(':memory:');
  const {store,controller,close,initialized}=createService({db,origin:'http://localhost',runnerRoot:root});
  t.after(async()=>{await close();db.close();rmSync(root,{recursive:true,force:true});});
  await initialized;
  const admin=store.ensureAdmin('owner@example.test');
  const call=(node:string,method:string,data:unknown={})=>controller.call(admin.id,{node,method,data,timeoutMs:3000});
  await call('~','$.runners.add',{name:runner,entrypoint});
  const source=store.create('~','profile',{name:'Public'}).id;
  const child=store.create('~','profile',{name:'Personal'}).id;
  await call(source,'$.lifecycle.start');
  await call(child,'$.lifecycle.start');
  const inherit=runner+'.authorize.inherit';
  assert.equal(controller.help(admin.id,{node:child,features:inherit})[inherit].type,'method');
  await assert.rejects(call(child,inherit,{profile:source}),/unavailable/);
  await call(source,'$.profile.scope.set',{scope:[child]});
  await call(child,inherit,{profile:source});
  const {id}=await configuredApp(call,'~',{name:'Agent',profile:child,source:{manifest:{main:{settings:{}}}}});
  await call(id,'$.app.runnerConfiguration.set',{configuration:'main',runner});
  await call(child,'$.profile.scope.set',{scope:[id]});
  await call(id,'$.lifecycle.start');
  assert.deepEqual(await call(id,'$.lifecycle.get'),{status:'working'});
  await call(source,'$.profile.scope.set',{scope:[]});
  assert.deepEqual(await call(id,'$.lifecycle.get'),{status:'error'});
});

test('PROFILE CLI discovery, method permits and interactive credential import', {timeout:30_000}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'pappai-profile-cli-'));
  const directory=join(root,'fixture');
  mkdirSync(directory);
  const entrypoint=join(directory,'runner.cjs');
  const helper=join(directory,'authorize.sh');
  writeFileSync(helper,[
    'set -eu',
    'test -t 0 && test ! -e /opt/pappai/src && test ! -e /run/pappai/private',
    'printf synthetic > "$PAPPAI_CLI_TMP/auth.json"',
    'pappai call "$1" fixture.setup "{\\"authFile\\":\\"$PAPPAI_CLI_TMP/auth.json\\"}"',
  ].join('\n'));
  const schema={type:'object',additionalProperties:false};
  const declaration={description:'Authorize fixture',version:'2',doc:'Interactive setup.',schema:{input:schema}};
  writeFileSync(entrypoint,`
    process.on('message',msg=>{
      const send=(type,fields)=>process.send({type,payload:{id:msg.id,...fields}});
      if(msg.type==='close') process.disconnect();
      if(msg.type==='runnerCall' && msg.method==='@cli.prepare')
        send('runnerReply',{result:{files:[require('node:path').join(__dirname,'authorize.sh')],argv:['/bin/sh','/run/pappai/cli/0',msg.data.node]}});
      if(msg.type==='profileCall') send('profileRead',{requestId:'read',path:msg.data.authFile});
      if(msg.type==='profileFile') send('profileReply',msg.error ? {error:msg.error} : {result:{configured:Buffer.from(msg.content,'base64').toString()==='synthetic'}});
    });
    process.send({type:'profileMethods',payload:{methods:['setup']}});
    process.send({type:'runnerReady',payload:{profileCli:{authorize:${JSON.stringify(declaration)}}}});
  `);
  const db=new DatabaseSync(':memory:');
  const origin='http://localhost';
  const service=createService({db,origin,runnerRoot:root});
  t.after(async()=>{await service.close();db.close();rmSync(root,{recursive:true,force:true});});
  await service.initialized;
  const {store,runner,controller}=service;
  const admin=store.ensureAdmin('owner@example.test');
  const profile=store.create('~','profile',{name:'CLI test'}).id;
  await controller.call(admin.id,{node:'~',method:'$.runners.add',data:{name:'fixture',entrypoint}});
  const cli='fixture.authorize';
  const help=controller.help(admin.id,{node:profile,features:cli,doc:true,schema:true});
  assert.deepEqual(help[cli],{type:'method',terminal:true,...declaration});
  await assert.rejects(controller.call(admin.id,{node:profile,method:cli,data:{}}),/requires a stream/);
  const user=store.create('~','user',{name:'Operator',email:'operator@example.test',permissions:[{node:profile,methods:'fixture.setup'}]}).id;
  store.setStatus(user,'working');
  await assert.rejects(runner.prepareCli(user,profile,cli,{}),/Permission denied/);
  await controller.call(admin.id,{node:user,method:'$.permissions.set',data:{permissions:[
    {node:profile,methods:{[cli]:schema,'fixture.setup':'*'}},
  ]}});
  const plan=await runner.prepareCli(user,profile,cli,{});
  assert.deepEqual(plan.files,[helper]);
  await assert.rejects(runner.prepareCli(user,profile,cli,{env:{KEY:'x'}}),/Permission denied/);
  await assert.rejects(runner.prepareCli(admin.id,profile,cli,{env:{KEY:'x'}}),/schema/);
  assert.throws(()=>cliLaunchPlan(root,'fixture',{files:[root],argv:['/bin/sh']}),/file in the named/);
  if (process.env.PAPPAI_TEST_BWRAP==='1') {
    await service.enableAdminCli();
    const exec=promisify(execFile);
    const cliResult=async (...args:string[])=>JSON.parse((await exec('pappai',args)).stdout);
    assert.deepEqual(await cliResult('me'),{id:'~',parentId:null,type:'workspace',name:'workspace'});
    assert.deepEqual(await cliResult('-u',user,'me'),{id:user,parentId:'~',type:'user',name:'Operator'});
    const team=store.create('~','team',{name:'Support',permissions:[
      {node:profile,discover:true,methods:[cli,'fixture.setup']},
    ]}).id;
    assert.equal((await cliResult('--as',team,'me')).type,'team');
    const restricted=await cliResult('--restrict',team,'discover');
    assert.deepEqual(restricted.map((entry:{id:string})=>entry.id),['~',profile]);
    assert.deepEqual(await cliResult('--permissions','[]','-r',team,'discover'),[]);
    assert.deepEqual(await cliResult('--restrict-to',team,'help','~'),{});
    await assert.rejects(cliResult('-r',team,'call',user,'$.node.get'),/Permission denied/);
    const check=JSON.stringify({subject:team,action:{type:'call',node:profile,method:'fixture.setup',data:{}}});
    assert.deepEqual(await cliResult('checkPermissions',check),{allowed:true});
    await assert.rejects(cliResult('-u',user,'checkPermissions',check),/Permission denied/);
    const restrictedChild=await exec('pappai',['-r',team,'--with-rpc','run','pappai','discover'],{cwd:'/tmp'});
    assert.deepEqual(JSON.parse(restrictedChild.stdout),restricted);
    await assert.rejects(exec('pappai',['--with-rpc','run','pappai','-u',user,'me'],{cwd:'/tmp'}),/administrator socket/);
    await assert.rejects(exec('pappai',['run','pappai','me'],{cwd:'/tmp'}),/RPC is unavailable/);
    await assert.rejects(exec('/bin/sh',['-c',
      'printf "a\\000b" | pappai run /bin/sh -c \'cat; printf "%s" "$1" >&2; exit 17\' example --with-rpc'],
      {cwd:'/tmp',encoding:'buffer'}), (error:Error & {code:number;stdout:Buffer;stderr:Buffer})=>{
        assert.equal(error.code,17);
        assert.deepEqual(error.stdout,Buffer.from([97,0,98]));
        assert.equal(error.stderr.toString(),'--with-rpc');
        return true;
      });
    const largePipe=await exec('/bin/sh',['-c','head -c 524288 /dev/zero | pappai run cat | wc -c'],{cwd:'/tmp'});
    assert.equal(Number(largePipe.stdout),524288);
    const embeddedManifest={main:{settings:{cwd:'/',features:{
      probe:{type:'method',description:'Check the scheduler launch identity.',version:'1'},
    },triggers:[{method:'probe',run:{command:'/usr/local/bin/node',args:['-e',`
        const {execFileSync}=require('node:child_process');
        const {subject}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
        const args=['-r',subject,'--with-rpc','run','pappai','me'];
        process.stdout.write(execFileSync('pappai',args,{encoding:'utf8'}));
      `]},input:{stdin:{from:'parameters',select:'/input'}},response:{stdout:'json'}}]}}};
    const adminCall=(node:string,method:string,data:unknown={})=>controller.call(admin.id,{node,method,data});
    const {id:embedded}=await configuredApp(adminCall,'~',{name:'Sandboxed scheduler',
      permissions:[{node:team,checkPermissions:true}],source:{manifest:embeddedManifest}});
    await controller.call(admin.id,{node:embedded,method:'$.lifecycle.start'});
    const identity=await controller.call(admin.id,{node:embedded,method:'probe',data:{subject:team},timeoutMs:10000});
    assert.equal(identity.id,embedded);
    assert.ok((await cliResult('discover')).some((entry:any)=>entry.id===profile));
    assert.ok((await cliResult('help','~'))['$.runners']);
    assert.deepEqual(await cliResult('call',user,'$.node.get'),await controller.call(admin.id,{node:user,method:'$.node.get'}));
    await assert.rejects(cliResult('-u',user,'call','~','$.runners.list'),/Permission denied/);
    await assert.rejects(cliResult('-u',profile,'me'),/active|Permission denied/);
    const {id:testApp}=await configuredApp(adminCall,'~',{name:'Impersonation fixture',
      source:{manifest:{main:{settings:{cwd:'/'}}}}});
    await assert.rejects(cliResult('-u',testApp,'me'),/active|Permission denied/);
    await adminCall(testApp,'$.lifecycle.start');
    assert.equal((await cliResult('-u',testApp,'me')).id,testApp);
    assert.match((await exec('pappai',['cli',profile,cli])).stdout,/"configured":\s*true/);
    const adminDirectory=lstatSync('/run/pappai-admin');
    assert.ok(adminDirectory.isDirectory());
    assert.equal(adminDirectory.uid,0);
    assert.equal(adminDirectory.mode & 0o777,0o700);
    // Isolated fixture session. Exercise the same WebSocket and broker as both UI launch paths.
    db.prepare('INSERT INTO passkeys VALUES(?,?,?,0)').run('test-key',user,Buffer.alloc(1));
    const expiry=Date.now()+60_000;
    db.prepare('INSERT INTO web_sessions VALUES(?,?,?,?)').run(createHash('sha256').update('fixture').digest('hex'),'test-key',expiry,expiry);
    service.server.listen(0,'127.0.0.1');
    await once(service.server,'listening');
    const {port}=service.server.address() as {port:number};
    for (const launch of [{cli:{node:profile,method:cli,input:{}}},{argv:['pappai','cli',profile,cli,'{}']},{argv:['pappai','me']}]) {
      const ws=new WebSocket('ws://127.0.0.1:'+port+'/api/ws/terminal?start=manual',
        {headers:{origin,host:'localhost',cookie:'pappai-local-session=fixture'}});
      let output='',exitCode;
      ws.on('message',(raw,binary)=>{
        if(binary) { output+=raw.toString(); ws.send(JSON.stringify({rendered:raw.length})); }
        else { const frame=JSON.parse(raw.toString()); if(frame.error) output+=frame.error; exitCode=frame.exitCode; }
      });
      const end=once(ws,'close');
      await once(ws,'open');
      ws.send(JSON.stringify({...launch,cols:80,rows:24}));
      assert.equal((await end)[0],1000,output);
      assert.equal(exitCode,0,output);
      if (launch.argv?.[1]==='me') assert.deepEqual(JSON.parse(output),await cliResult('-u',user,'me'));
      else assert.match(output,/"configured":\s*true/);
    }
  }
  await controller.call(admin.id,{node:'~',method:'$.runners.disable',data:{name:'fixture'}});
  assert.equal(controller.help(admin.id,{node:profile,features:cli})[cli],undefined);
  await assert.rejects(runner.prepareCli(admin.id,profile,cli,{}),/unavailable/);
});
