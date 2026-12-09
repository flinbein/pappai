import {configuredApp} from './configured-app.mjs';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:net';
import {createService} from '../src/server.ts';

test('authorize a local MCP client and enforce changes to its grant',async t=>{
  const portServer=createServer();
  await new Promise<void>(ok=>portServer.listen(0,'127.0.0.1',ok));
  const port=portServer.address().port;
  await new Promise(ok=>portServer.close(ok));
  const origin='http://localhost:'+port;
  const db=new DatabaseSync(':memory:'), service=createService({db,origin});
  await service.initialized;
  await new Promise<void>(ok=>service.server.listen(port,'127.0.0.1',ok));
  t.after(async()=>{await service.close();db.close();});
  const user=service.store.ensureAdmin('local@example.test'), expires=Date.now()+60000;
  db.prepare('INSERT INTO passkeys VALUES(?,?,?,?)').run('mcp-test',user.id,Buffer.alloc(1),0);
  db.prepare('INSERT INTO web_sessions VALUES(?,?,?,?)').run(createHash('sha256').update('local-login').digest('hex'),'mcp-test',expires,expires);
  const cookie='pappai-local-session=local-login';
  const get=(path,init={})=>fetch(new URL(path,origin),{redirect:'manual',...init});
  const resource=origin+'/api/mcp';
  const challenge=await get(resource,{headers:{cookie}});
  assert.equal(challenge.status,401);
  const meta=await (await get('/.well-known/oauth-protected-resource/api/mcp')).json();
  assert.equal(meta.resource,resource);
  const issuer=await (await get('/.well-known/oauth-authorization-server')).json();
  const redirect_uri='http://127.0.0.1:49124/callback';
  const registration=await get(issuer.registration_endpoint,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({client_name:'Test agent',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none'})});
  assert.equal(registration.status,201,await registration.clone().text());
  const {client_id}=await registration.json();
  const verifier=randomBytes(40).toString('base64url');
  const authorization=await get('/authorize?'+new URLSearchParams({client_id,redirect_uri,response_type:'code',state:'local-state',
    resource,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}));
  const location=authorization.headers.get('location');
  assert.equal(new URL(location,origin).pathname,'/connect/mcp');
  const consent='/api/mcp/consent'+new URL(location,origin).search;
  assert.equal(authorization.status,303,await authorization.text());
  assert.equal((await get(consent)).status,401);
  assert.equal((await get(consent,{headers:{cookie}})).status,200);
  const confirm=()=>get(consent,{method:'POST',headers:{cookie,origin},body:new URLSearchParams({decision:'allow',name:'Laptop',permissions:'null'})});
  const allowed=await confirm();
  assert.equal(allowed.status,200,await allowed.clone().text());
  const callback=new URL((await allowed.json()).redirect);
  assert.equal(callback.searchParams.get('state'),'local-state');
  assert.equal((await confirm()).status,410);
  const code=callback.searchParams.get('code');
  const exchange=(fields)=>get('/token',{method:'POST',body:new URLSearchParams({client_id,resource,...fields})});
  const payload={grant_type:'authorization_code',redirect_uri,code,code_verifier:verifier};
  assert.equal((await exchange({...payload,code_verifier:'wrong'})).status,400);
  const tokens=await exchange(payload);
  assert.equal(tokens.status,200,await tokens.clone().text());
  const {access_token,refresh_token}=await tokens.json();
  assert.equal((await exchange(payload)).status,400);
  const sdk=new Client({name:'Local connector',version:'1'});
  await sdk.connect(new StreamableHTTPClientTransport(new URL(resource),{requestInit:{headers:{authorization:'Bearer '+access_token}}}));
  try {
    const {tools}=await sdk.listTools();
    assert.ok(tools.some(t=>t.name==='pappai_stream_open'));
    assert.ok(!tools.some(t=>t.name==='pappai_publish'));
    const me=await sdk.callTool({name:'pappai_me',arguments:{}});
    assert.equal(JSON.parse(me.content[0].text).id,user.id);
  } finally {await sdk.close();}
  const node=db.prepare("SELECT id FROM nodes WHERE type='client'").get().id;
  const tool=async(name,args={},bearer=access_token,signal=undefined)=>{
    const res=await get(resource,{method:'POST',signal,headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+bearer},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    return res.status===200 ? (await res.json()).result : res.status;
  };
  assert.equal(JSON.parse((await tool('pappai_me')).content[0].text).id,user.id);
  const admin=(method,data={})=>service.controller.browserCall(user.id,{node,method,data},AbortSignal.timeout(1000));
  const invoke=(target,method,data={})=>service.controller.call(user.id,{node:target,method,data});
  await t.test('process call errors report the worker record ID',async t=>{
    const {id:app}=await configuredApp(invoke,'~',{name:'MCP call test',permissions:[],source:{manifest:{
      main:{settings:{cwd:'/tmp',features:{invoke:{type:'method',version:'1',description:'Return a test result.'}},
        triggers:[{method:'invoke',run:{command:'node'},response:{stdout:'json'}}]}},
    }}});
    const runner=service.controller.runner;
    const ids=new Map<string,string>();
    const failure={ok:false,error:'Application declined',details:{reason:'fixture'},callId:'app-provided value'};
    const request=t.mock.method(runner,'instanceRequest',async(_name,operation,request,signal)=>{
      assert.equal(request.appId,app);
      if (operation!=='call') return {};
      const {id,data}=request.input;
      assert.ok(id);
      ids.set(String(data),id);
      if (data==='timeout') return new Promise((_resolve,reject)=>
        signal.addEventListener('abort',()=>reject(Error('Runner operation cancelled')),{once:true}));
      if (data==='worker error') throw Error('Executor failed');
      return data==='application error' ? failure : {ok:true};
    });
    await invoke(app,'$.lifecycle.start');
    const call=(data:string)=>tool('pappai_call',{node:app,method:'invoke',data,timeoutMs:100});
    const success=await call('success');
    const application=await call('application error');
    const executor=await call('worker error');
    const timeout=await call('timeout');
    const invalid=await tool('pappai_call',{node:app,method:'missing'});

    assert.deepEqual(JSON.parse(success.content[0].text),{ok:true});
    assert.equal(success.structuredContent,undefined);
    assert.equal(application.isError,true);
    assert.deepEqual(JSON.parse(application.content[0].text),failure);
    assert.deepEqual(application.structuredContent,{...failure,callId:ids.get('application error')});
    assert.equal(executor.isError,true);
    assert.equal(executor.content[0].text,'Executor failed');
    assert.deepEqual(executor.structuredContent,{callId:ids.get('worker error'),message:'Executor failed'});
    assert.equal(timeout.isError,true);
    assert.equal(timeout.content[0].text,'Runner operation cancelled');
    assert.deepEqual(timeout.structuredContent,{callId:ids.get('timeout'),message:'Runner operation cancelled'});
    assert.equal(invalid.isError,true);
    assert.equal(invalid.structuredContent,undefined);
    assert.equal(request.mock.calls.filter(({arguments:args})=>args[1]==='call').length,4);
    assert.equal(new Set(ids.values()).size,4);
    assert.deepEqual(await invoke(app,'invoke','application error'),failure);
    await invoke(app,'$.lifecycle.stop');
  });
  if(process.env.PAPPAI_TEST_BWRAP==='1') {
    const descriptor={type:'method',version:'1',description:'Echo'};
    const {id:app}=await configuredApp(invoke,'~',{name:'MCP stream test',permissions:[],source:{manifest:{
      main:{settings:{cwd:'/tmp',features:{echo:{...descriptor,pipe:true},tty:{...descriptor,terminal:true}},
        triggers:[
          {method:'echo',run:{command:'sh',args:['-c','cat; printf diagnostic >&2; exit 3']},response:'stdio'},
          {method:'tty',run:{command:'sh',args:['-c','stty size; exit 7']},response:'stdio'},
        ]}},
    }}});
    await invoke(app,'$.lifecycle.start');
    const operation=async(name,args)=>{
      const response=await tool('pappai_stream_'+name,args);
      assert.ok(!response.isError,response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    for(const mode of ['pipe','terminal']){
      const {id}=await operation('open',{node:app,method:mode==='pipe'?'echo':'tty',mode,cols:70,rows:20});
      const bytes=Buffer.from([0,255,27]);
      if(mode==='pipe'){
        const abort=new AbortController();
        const reading=tool('pappai_stream_read',{id},access_token,abort.signal);
        await new Promise(ok=>setTimeout(ok,100));abort.abort();
        await assert.rejects(reading);
        await operation('write',{id,data:bytes.toString('base64')});
        await operation('close_input',{id});
      }
      const stdout=[],stderr=[];
      for(;;){
        const frame=await operation('read',{id});
        if('exitCode' in frame){assert.equal(frame.exitCode,mode==='pipe'?3:7);break;}
        (frame.channel==='stdout'?stdout:stderr).push(Buffer.from(frame.data,'base64'));
      }
      if(mode==='pipe'){assert.deepEqual(Buffer.concat(stdout),bytes);assert.equal(Buffer.concat(stderr).toString(),'diagnostic');}
      else assert.match(Buffer.concat(stdout).toString(),/20 70/);
    }
  }
  assert.equal((await tool('pappai_publish',{event:'test'})).isError,true);
  assert.throws(()=>service.controller.publish(user.id,{event:'test'}),/no declared application events/);
  const app=service.store.create('~','app',{name:'Diagnostic source',manifest:{}}).id;
  service.store.setStatus(app,'working');
  const open=()=>tool('pappai_stream_open',{node:app,method:'$.app.stderr',input:{},mode:'pipe'});
  const {id:stream}=JSON.parse((await open()).content[0].text);
  const second=service.store.create(user.id,'client',{name:'Other installation'}).id;
  service.store.setStatus(second,'working');
  const otherSecret=randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO mcp_tokens VALUES(?,?,?,?,?)').run(createHash('sha256').update(otherSecret).digest('hex'),'access',client_id,second,expires);
  assert.equal((await tool('pappai_stream_read',{id:stream},otherSecret)).isError,true);
  const pendingRead=tool('pappai_stream_read',{id:stream});
  const team=service.store.create('~','team',{name:'Membership source'}).id;
  const {id:link}=await service.controller.call(user.id,{node:team,method:'$.children.createMembership',data:{target:user.id}});
  await service.controller.call(user.id,{node:link,method:'$.lifecycle.start',data:{}});
  assert.ok(service.store.permissionSubjects(team).includes(node));
  await assert.rejects(service.controller.call(user.id,{node:team,method:'$.children.createMembership',data:{target:node}}));
  const escalation=await tool('pappai_call',{node,method:'$.permissions.set',data:{permissions:null}});
  assert.equal(escalation.isError,true);
  await admin('$.permissions.set',{permissions:[{node:'.',discover:true}]});
  const ended=await pendingRead;
  assert.ok(ended.isError || JSON.parse(ended.content[0].text).exitCode!==0);
  assert.equal((await open()).isError,true);
  const found=JSON.parse((await tool('pappai_discover')).content[0].text);
  assert.ok(JSON.stringify(found).includes(node));
  assert.equal((await tool('pappai_call',{node:'~',method:'$.runners.list',data:{}})).isError,true);
  await admin('$.lifecycle.stop');
  assert.equal(await tool('pappai_me'),401);
  await admin('$.lifecycle.start');
  assert.ok((await tool('pappai_me')).content);
  const rotation=await exchange({grant_type:'refresh_token',refresh_token});
  assert.equal(rotation.status,200);
  const next=await rotation.json();
  assert.equal((await exchange({grant_type:'refresh_token',refresh_token})).status,400);
  assert.equal((await exchange({grant_type:'refresh_token',refresh_token:next.refresh_token})).status,400);
  assert.equal(await tool('pappai_me',{},next.access_token),401);
  await service.controller.browserCall(user.id,{node:user.id,method:'$.user.removeClient',data:{id:node}},AbortSignal.timeout(1000));
  assert.equal(await tool('pappai_me'),401);
});
