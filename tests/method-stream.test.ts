import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createService} from '../src/server.ts';
import {configuredApp} from './configured-app.mjs';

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
    const socket=require('node:net').createConnection(process.env.PAPPAI_PROCESS_SOCKET);
    require('readline').createInterface({input:socket}).on('line',line=>{
      const {id,method}=JSON.parse(line);
      if (method==='early') {cli('response',id,'return','{"early":true}');return;}
      if (method==='nested') {
        cli('response',id,'--permissions','[]','--with-rpc','exec','pappai','discover');
        return;
      }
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
  const call=(node:string,method:string,data:any={})=>controller.call(user,{node,method,data});
  const {id:app}=await configuredApp(call,'~',{name:'Stream fixture',permissions:[],source:{manifest:{worker:{settings:{
    cwd:'/tmp',features:{
      rpc:feature,nested:{...feature,pipe:true},channels:{...feature,pipe:true},early:{...feature,pipe:true},queued:{...feature,pipe:true},
      broken:{...feature,pipe:true},hold:{...feature,pipe:true},geometry:{...feature,terminal:true},
      binary:{...feature,schema,terminal:true,pipe:true},
    },
    persistent:{main:{command:'/usr/local/bin/node',args:['-e',worker],methods:['rpc','nested','channels','early','queued']}},
    triggers:[
      {method:'broken',run:{command:{select:'/input/token',from:'parameters'}},response:'stdio'},
      {method:'hold',run:{command:'sh',args:['-c','echo ready; exec sleep 30']},response:'stdio'},
      {method:'geometry',run:{command:'sh',args:['-c','read value; stty size; exit 9']},response:'stdio'},
      {method:'binary',run:{command:'sh',args:['-c','cat; printf "%s" "$LABEL" >&2'],
        env:{LABEL:{select:'/input/label',from:'parameters'}}},response:'stdio'},
    ],
  }}}}});
  await call(app,'$.lifecycle.start');
  assert.equal(controller.help(user,{node:app,features:'binary'}).binary.pipe,true);
  assert.throws(()=>controller.streamFeature(user,app,'rpc',{},'pipe'),/does not support/);
  assert.throws(()=>controller.streamFeature(user,app,'binary',{},'terminal'),/schema/);
  await assert.rejects(controller.call(user,{node:app,method:'queued'}),/requires a stream/);
  if (process.env.PAPPAI_TEST_BWRAP!=='1') return;
  await service.enableAdminCli();
  const {id:generated}=await call('~','$.children.createApp',{name:'Generated commands'});
  const template={runner:'process',template:'commandMethods'};
  const {formData}=await call(generated,'$.app.manifest.template.createForm',template);
  Object.assign(formData.methods[0],{terminal:true,pipe:true,cwd:'/tmp',command:{command:'sh',args:['-c','printf %s "$PAPPAI_CALLER"']}});
  const manifest=await call(generated,'$.app.manifest.template.generate',{...template,formData});
  await call(generated,'$.app.manifest.set',{source:{manifest}});
  await call(generated,'$.lifecycle.start');
  for (const mode of ['--pipe','--terminal']) {
    const result=await exec('pappai',['-u',user,'cli',mode,generated,'run','{}']);
    assert.equal(result.stdout,user);
  }
  const [a,b]=await Promise.all(['one','two'].map(label=>exec('sh',['-c',
    'head -c 262144 /dev/zero | pappai cli --pipe "$1" binary "$2"', 'sh',app,JSON.stringify({label})],{encoding:'buffer'})));
  for (const [response,label] of [[a,'one'],[b,'two']] as const) {
    assert.deepEqual(response.stdout,Buffer.alloc(262144));
    assert.equal(response.stderr.toString(),label);
  }
  const bounds=['Outer','Inner'].map(name=>store.create('~','team',{name,permissions:null}).id);
  for (const changed of bounds) {
    const command=spawn('pappai',['-u',user,'-r',bounds[0],'--with-rpc','run','pappai','-r',bounds[1],'cli','--pipe',app,'hold','{}'],
      {stdio:['pipe','pipe','pipe']});
    const closed=new Promise<void>(resolve=>command.once('close',()=>resolve()));
    try {
      await new Promise<void>((resolve,reject)=>{
        let output='';
        command.stdout.on('data',bytes=>{output+=bytes;if(output.includes('ready'))resolve();});
        command.once('close',()=>reject(Error('Nested CLI closed before command started')));
        command.once('error',reject);
      });
      await call(changed,'$.permissions.set',{permissions:[]});
      await closed;
    } finally {
      command.kill();
      await call(changed,'$.permissions.set',{permissions:null});
    }
  }
  const secret='fixture-private-executable';
  await assert.rejects(exec('pappai',['cli','--pipe',app,'broken',JSON.stringify({token:secret})]),(error:any)=>{
    assert.match(error.stderr,/APP stream command failed/);assert.equal(error.stderr.includes(secret),false);return true;
  });
  const agentCode=`
    const socket=require('node:net').createConnection(process.env.PAPPAI_PROCESS_SOCKET);
    const lines=require('node:readline').createInterface({input:socket})[Symbol.asyncIterator]();
    const send=msg=>new Promise((resolve,reject)=>socket.write(JSON.stringify(msg)+'\\n',error=>error?reject(error):resolve()));
    (async()=>{
      const job=JSON.parse((await lines.next()).value);
      let seq=0;
      const rpc=async(method,params)=>{
        await send({id:'request'+(++seq),method,params});
        const msg=JSON.parse((await lines.next()).value);
        if(msg.error)throw Error(msg.error.message);
        return msg.result;
      };
      try {
        const {id}=await rpc('stream.open',{node:job.data.node,method:'geometry',mode:'terminal'});
        await rpc('stream.resize',{id,cols:99,rows:31});
        await rpc('stream.write',{id,data:Buffer.from('check\\n').toString('base64')});
        let output='';
        while(true) {
          const frame=await rpc('stream.read',{id});
          if ('exitCode' in frame) {await send({id:job.id,result:{output,exit:frame.exitCode}});break;}
          output+=Buffer.from(frame.data,'base64').toString();
        }
      } catch(e) {await send({id:job.id,error:e.message});}
      socket.end();
    })();`;
  const {id:agent}=await configuredApp(call,'~',{name:'Stream caller',permissions:[{node:app,methods:'geometry'}],source:{manifest:{worker:{settings:{
    cwd:'/tmp',features:{test:feature},triggers:[{method:'test',run:{command:'/usr/local/bin/node',args:['-e',agentCode]},
      input:{rpc:true},response:'rpc'}],
  }}}}});
  await call(agent,'$.lifecycle.start');
  const geometry=await controller.call(user,{node:agent,method:'test',data:{node:app},timeoutMs:10000});
  assert.match(geometry.output,/31 99/);
  assert.equal(geometry.exit,9);
  assert.deepEqual(JSON.parse((await exec('pappai',['cli','--pipe',app,'early'])).stdout),{early:true});
  assert.deepEqual(JSON.parse((await exec('pappai',['cli','--pipe',app,'nested'])).stdout),[]);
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
import {encodeTerminalSize,MethodStream,packet,writeBytes} from '../src/method-stream.ts';
import {streamHttp} from '../src/stream-http.ts';

test('terminal resize frames carry pixel geometry and preserve text-only clients', () => {
  assert.deepEqual([...encodeTerminalSize(80,24)], [0,24,0,80]);
  assert.deepEqual([...encodeTerminalSize(80,24,800,480)], [0,24,0,80,3,32,1,224]);
  assert.throws(() => encodeTerminalSize(80,24,800,0), /dimensions/);
  assert.throws(() => encodeTerminalSize(80,24,65536,480), /dimensions/);
});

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

for (const scenario of ['empty','partial','cancel-download','disconnect'] as const) {
  test('download lifecycle '+scenario,{timeout:10000}, async t=>{
    const origin=new URL('http://localhost');
    const http=streamHttp(()=> 'owner',origin);
    const stream=new MethodStream('pipe',100,40,()=>{});
    const server=createServer((req,res)=>{void http.handle(req.url!,req,res);});
    const wss=new WebSocketServer({server});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
    t.after(()=>{wss.close();server.closeAllConnections();server.close();});
    wss.on('connection',(ws,req)=>{
      void http.relay(req,ws,stream,'keyboard','download').catch(()=>{});
      stream.accept('test');
      if (scenario==='empty') stream.finish(0);
      else void writeBytes(stream.output,packet(1,Buffer.alloc(1024)));
    });
    const ws=new WebSocket(base.replace('http:','ws:'));
    const closed=once(ws,'close');
    let transferred:Promise<void>|undefined;
    ws.on('message',raw=>{
      const info=JSON.parse(raw.toString());
      if (info.stdoutUrl) transferred=(async()=>{
        const response=await fetch(base+info.stdoutUrl);
        if (scenario==='empty') {assert.equal((await response.arrayBuffer()).byteLength,0);return;}
        const reader=response.body!.getReader();
        const chunk=await reader.read();
        assert.equal(chunk.value!.length,1024);
        if (scenario==='partial') {
          stream.finish(7);
          await assert.rejects(reader.read());
        } else if (scenario==='disconnect') {
          ws.terminate();
          await assert.rejects(reader.read());
          assert.equal(stream.life.signal.aborted,true);
        } else {
          await reader.cancel();
          await writeBytes(stream.output,packet(1,Buffer.alloc(65536)));
          stream.finish(0);
        }
      })();
    });
    await closed;assert.ok(transferred);await transferred;
  });
}
