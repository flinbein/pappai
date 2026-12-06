import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createService } from '../src/server.ts';

test('PROFILE MCP catalogs expose only names on the affected terminal and test inherits profile network policy',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pappai-profile-mcp-')), installation=join(dir,'fixture');
  mkdirSync(installation);
  const entrypoint=join(installation,'adapter.cjs');
  writeFileSync(entrypoint,`
    process.send({type:'runnerReady',payload:{kind:'codex',profileMcp:true,
      runConfigurationSchema:{type:'object',properties:{},additionalProperties:false},
      profileTerminalMethods:{terminal:{description:'Open terminal',schema:{input:{type:'object'}}}}}});
    process.send({type:'profileMethods',payload:{methods:['mcp.set','mcp.test']}});
    process.on('message',message=>{
      if (message.type==='close') return process.disconnect();
      if (message.type!=='profileCall') return;
      if (message.method==='mcp.set') process.send({type:'profileMcpCatalog',payload:{
        node:message.profileId,names:[message.data.name],ignored:message.data.env,
      }});
      process.send({type:'profileReply',payload:{id:message.id,result:message.method==='mcp.test' ? message.policy : {}}});
    });
  `);
  const db=new DatabaseSync(':memory:'), service=createService({db,origin:'http://localhost',runnerRoot:dir});
  t.after(async()=>{await service.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await service.initialized;
  const {store,controller}=service;
  const owner=store.ensureAdmin('owner@example.test').id;
  const call=(node:string,method:string,data:unknown={})=>controller.call(owner,{node,method,data});
  await call('~','$.runners.add',{name:'fixture',entrypoint});
  const first=(await call('~','$.children.createProfile',{name:'first'})).id;
  const second=(await call('~','$.children.createProfile',{name:'second'})).id;
  const get=(node:string)=>controller.help(owner,{node,features:'fixture.terminal',schema:true});
  await call(first,'fixture.mcp.set',{name:'probe',env:{PRIVATE:'do-not-publish'}});
  const schema=get(first)['fixture.terminal'].schema.input;
  assert.deepEqual(Object.keys(schema.properties.mcp.properties),['pappai','probe']);
  assert.doesNotMatch(JSON.stringify(get(first)),/do-not-publish/);
  assert.deepEqual(Object.keys(get(second)['fixture.terminal'].schema.input.properties.mcp.properties),['pappai']);
  await call(first,'$.permissions.set',{permissions:[{node:owner,network:false}]});
  const policy=await call(first,'fixture.mcp.test',{name:'probe'});
  assert.equal(policy.network,false);
});

test('own pappai HTTP MCP uses the bearer identity of a different account',{
  skip:!process.env.PAPPAI_TEST_RUNNER_MCP,
},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pappai-second-mcp-')), installation=join(dir,'fixture');
  mkdirSync(installation);
  const entrypoint=join(installation,'adapter.mjs');
  writeFileSync(entrypoint,`
    const { attachProfileMethods }=await import(process.env.PAPPAI_TEST_RUNNER_MCP);
    process.send({type:'runnerReady',payload:{kind:'codex',profileMcp:true,
      runConfigurationSchema:{type:'object',properties:{},additionalProperties:false}}});
    attachProfileMethods({profilesDir:process.env.PAPPAI_TEST_PROFILES_DIR});
    process.on('message',message=>{if(message.type==='close')process.disconnect();});
  `);
  const reservation=createServer().listen(0,'127.0.0.1');
  await once(reservation,'listening');
  const {port}=reservation.address() as {port:number};
  await new Promise<void>((resolve,reject)=>reservation.close(error=>error ? reject(error) : resolve()));
  const origin='https://127.0.0.1:'+port;
  const db=new DatabaseSync(':memory:'), service=createService({db,origin,runnerRoot:dir});
  t.after(async()=>{await service.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await service.initialized;
  service.server.listen(port,'127.0.0.1');
  await once(service.server,'listening');
  const {store,controller}=service;
  const owner=store.ensureAdmin('owner@example.test').id;
  const account=store.create('~','user',{name:'Second account',email:'other@example.test',permissions:[]}).id;
  store.setStatus(account,'working');
  const clientNode=store.create(account,'client',{name:'Test connector',permissions:null}).id;
  store.setStatus(clientNode,'working');
  const url='http://127.0.0.1:'+port+'/api/mcp';
  assert.equal((await fetch(url)).status,401);
  const token=randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO mcp_tokens VALUES(?,?,?,?,?)').run(
    createHash('sha256').update(token).digest('hex'),'access','fixture',clientNode,Date.now()+60_000);
  const headers={Authorization:'Bearer '+token};
  const call=(node:string,method:string,data:unknown={})=>controller.call(owner,{node,method,data});
  await call('~','$.runners.add',{name:'fixture',entrypoint});
  const profile=(await call('~','$.children.createProfile',{name:'Profile'})).id;
  await call(profile,'$.permissions.set',{permissions:[{node:owner,network:true}]});
  await call(profile,'fixture.mcp.set',{name:'own-pappai',url,http_headers:headers});
  assert.deepEqual(await call(profile,'fixture.mcp.test',{name:'own-pappai'}),{ok:true});
  assert.deepEqual(await call(profile,'fixture.mcp.list',{}),{'own-pappai':'ok'});
  const {openMcpBroker,openAppHttpProxy}=await import(new URL('./mcp-broker.mjs',process.env.PAPPAI_TEST_RUNNER_MCP).href);
  const socket='/run/pappai/private/check-'+randomUUID()+'.sock';
  const upstream=new Map([['own-pappai',{transport:'http',url,http_headers:headers}]]);
  const close=await openMcpBroker(socket,upstream,{network:true});
  const proxy=await openAppHttpProxy(socket,upstream);
  t.after(async()=>{await proxy.close();await close();});
  const client=new Client({name:'second-account-check',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(proxy.entries.get('own-pappai').url)));
  try {
    const result=await client.callTool({name:'pappai_me',arguments:{}});
    assert.equal(JSON.parse((result.content as Array<{text:string}>)[0].text).id,account);
    assert.notEqual(account,owner);
  } finally {await client.close();}
});
