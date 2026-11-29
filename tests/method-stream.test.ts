import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createService} from '../src/server.ts';

const exec=promisify(execFile);
test('stream dispatcher enforces mode and input, command and assigned executor preserve binary channels', {timeout:45000}, async t=>{
  const db=new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost'});
  t.after(async()=>{await service.close();db.close();});
  await service.initialized;
  const {store,controller}=service;
  const user=store.ensureAdmin('admin@fixture.test').id;
  const feature={type:'method',description:'Fixture method',version:'1'};
  const schema={input:{type:'object',required:['label'],properties:{label:{type:'string'}}}};
  const worker=`
    const {execFileSync}=require('child_process');
    const cli=(...args)=>execFileSync('pappai',args,{encoding:'utf8'});
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line);
      if (method==='early') {cli('response',id,'return','{"early":true}');return;}
      if (method==='channels') {
        const send=(action,input)=>execFileSync('pappai',['response',id,action],{input});
        const bytes=send('stdin');
        send('stdout',bytes);send('stderr',Buffer.from('diagnostic'));send('stdout',Buffer.from('tail'));
        cli('response',id,'exit','4');return;
      }
      if (method==='queued') {
        const info=JSON.parse(cli('response',id,'term'));
        if(info.stdin) throw Error('Expected pipe');
        cli('response',id,'exec','sh','-c','cat; printf diag >&2');
      }
    });`;
  const app=store.create('~','app',{name:'Stream fixture',permissions:[],manifest:{
    run:{type:'process',settings:{command:'/usr/local/bin/node',args:['-e',worker],cwd:'/tmp',features:{
      rpc:feature,channels:{...feature,pipe:true},early:{...feature,pipe:true},queued:{...feature,pipe:true},
      binary:{...feature,schema,terminal:true,pipe:true,command:{command:'sh',args:['-c','cat; printf "%s" "$LABEL" >&2'],
        env:{LABEL:{select:'/input/label',from:'parameters'}}}},
    }}},executors:{mode:'persistent'}}}).id;
  store.setStatus(app,'working');
  assert.equal(controller.help(user,{node:app,features:'binary'}).binary.pipe,true);
  assert.throws(()=>controller.streamFeature(user,app,'rpc',{},'pipe'),/does not support/);
  assert.throws(()=>controller.streamFeature(user,app,'binary',{},'terminal'),/schema/);
  await assert.rejects(controller.call(user,{node:app,method:'queued'}),/requires a stream/);
  if (process.env.PAPPAI_TEST_BWRAP!=='1') return;
  await service.enableAdminCli();
  const [a,b]=await Promise.all(['one','two'].map(label=>exec('sh',['-c',
    'head -c 262144 /dev/zero | pappai cli --pipe "$1" binary "$2"', 'sh',app,JSON.stringify({label})],{encoding:'buffer'})));
  for (const [response,label] of [[a,'one'],[b,'two']] as const) {
    assert.deepEqual(response.stdout,Buffer.alloc(262144));
    assert.equal(response.stderr.toString(),label);
  }
  assert.deepEqual(JSON.parse((await exec('pappai',['cli','--pipe',app,'early'])).stdout),{early:true});
  const delegated=await exec('sh',['-c','printf "a\\000b" | pappai cli --pipe "$1" queued','sh',app],{encoding:'buffer'});
  assert.deepEqual(delegated.stdout,Buffer.from([97,0,98]));
  assert.equal(delegated.stderr.toString(),'diag');
  await assert.rejects(exec('sh',['-c','printf abc | pappai cli --pipe "$1" channels','sh',app]),
    (error:any)=>{assert.equal(error.code,4);assert.equal(error.stdout,'abctail');assert.equal(error.stderr,'diagnostic');return true;});
});
import {createServer} from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {WebSocket,WebSocketServer} from 'ws';
import {MethodStream,packet,writeBytes} from '../src/method-stream.ts';
import {streamHttp} from '../src/stream-http.ts';

test('WebSocket-owned HTTP channels transfer raw bytes once and reject a foreign session', {timeout:10000}, async t=>{
  const origin=new URL('http://localhost');
  const http=streamHttp(req=>req.headers.cookie==='fixture=a' ? 'owner' : null,origin);
  const stream=new MethodStream('pipe',80,24,()=>{});
  const server=createServer((req,res)=>{void http.handle(req.url!,req,res);});
  const sockets=new WebSocketServer({server});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  t.after(()=>{sockets.close();server.closeAllConnections();server.close();});
  sockets.on('connection',(ws,req)=>{
    void http.relay(req,ws,stream,'file','download');
    stream.accept('test');stream.ready();
    void (async()=>{
      for await(const bytes of stream.input) await writeBytes(stream.output,packet(1,bytes));
      stream.finish(0);
    })();
  });
  const ws=new WebSocket(base.replace('http:','ws:'),{headers:{cookie:'fixture=a'}});
  const source=Buffer.alloc(250000,0xaf);
  let upload:Promise<void>|undefined,download:Promise<void>|undefined,exit;
  const closed=once(ws,'close');
  ws.on('message',raw=>{
    const message=JSON.parse(raw.toString());
    if (message.stdinUrl) upload=(async()=>{
      const params={method:'POST',headers:{origin:origin.origin,'content-type':'application/octet-stream',cookie:'fixture=b'},body:source};
      assert.equal((await fetch(base+message.stdinUrl,params)).status,404);
      params.headers.cookie='fixture=a';
      assert.equal((await fetch(base+message.stdinUrl,params)).status,204);
    })();
    if (message.stdoutUrl) download=(async()=>{
      const result=await fetch(base+message.stdoutUrl,{headers:{cookie:'fixture=a'}});
      assert.equal(result.status,200);
      assert.deepEqual(Buffer.from(await result.arrayBuffer()),source);
    })();
    if (message.exitCode!==undefined) exit=message.exitCode;
  });
  assert.equal((await closed)[0],1000); await Promise.all([upload,download]);
  assert.equal(exit,0);assert.ok(upload && download);
});
