import {configuredApp} from './configured-app.mjs';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {request} from 'node:http';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createService } from '../src/server.ts';

const script=`
import json, os, socket
sock=socket.socket(socket.AF_UNIX)
sock.connect(os.environ["PAPPAI_PROCESS_SOCKET"])
events=[]
updates=set()
for line in sock.makefile():
    msg=json.loads(line)
    if "result" in msg and msg["id"] in updates:
        updates.remove(msg["id"])
        sock.sendall((json.dumps({"id":msg["id"], "result":True})+"\\n").encode())
        continue
    if "event" in msg:
        events.append(msg)
        continue
    if msg["method"] == "watch":
        updates.add(msg["id"])
        request={"id":msg["id"], "method":"process.subscriptions.set", "params":{"subscriptions":{"changed":{"node":"~", "events":"external.update"}}}}
        sock.sendall((json.dumps(request)+"\\n").encode())
        continue
    result=events if msg["method"] == "inspect" else msg["data"]
    sock.sendall((json.dumps({"id":msg["id"], "result":result})+"\\n").encode())
`;

test('sandboxed persistent and temporary handlers receive work over their own RPC sockets',
  {skip:!process.env.PAPPAI_TEST_BWRAP},async t=>{
    const db=new DatabaseSync(':memory:');
    const service=createService({db,origin:'http://localhost'});
    t.after(async()=>{ await service.close(); db.close(); });
    await service.initialized;
    const admin=service.store.ensureAdmin('process@example.test');
    const call=(node:string,method:string,data:unknown={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:5000});
    const launch={command:'/usr/bin/python3',args:['-c',script]};
    const {id}=await configuredApp(call,'~',{name:'Process',permissions:null,source:{manifest:{
      process:{settings:{
        cwd:'/',
        features:{
          inspect:{type:'method',version:'1',description:'Read the received events'},
          echo:{type:'method',version:'1',description:'Echo the method input'},
          watch:{type:'method',version:'1',description:'Replace subscriptions'},
        },
        persistent:{reader:{...launch,autorun:true,methods:['inspect','watch'],subscriptions:{
          external:{node:'~',events:'external.update'}, everything:{events:'external.**'},
        }}},
        triggers:[{method:'echo',run:{...launch,maxLifetimeMs:3000},input:{rpc:true},response:'rpc'}],
      }},
    }}});
    await call(id,'$.app.runnerConfiguration.set',{configuration:'process',runner:'process'});
    await call(id,'$.lifecycle.start');
    assert.deepEqual(await call(id,'inspect'),[]);
    service.controller.emitSystem('~','external.update',{example:1},id);
    const events=await call(id,'inspect');
    assert.deepEqual(events.map(({event,subscriptionIds}:any)=>({event,subscriptionIds})),
      [{event:'external.update',subscriptionIds:['external','everything']}]);
    assert.equal(await call(id,'watch'),true);
    service.controller.emitSystem('~','external.update',{example:2},id);
    const updated=await call(id,'inspect');
    assert.deepEqual(updated.at(-1).subscriptionIds,['changed']);
    assert.deepEqual(await call(id,'echo',{value:'result'}),{value:'result'});
    await call(id,'$.lifecycle.stop');
  });

test('a process instance publishes new temporary methods while a route move waits for restart',
  {skip:!process.env.PAPPAI_TEST_BWRAP},async t=>{
    const db=new DatabaseSync(':memory:');
    const service=createService({db,origin:'http://localhost'});
    t.after(async()=>{ await service.close(); db.close(); });
    await service.initialized;
    const admin=service.store.ensureAdmin('update@example.test');
    const call=(node:string,method:string,data:unknown={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:5000});
    const method={type:'method',version:'1',description:'Method'};
    const echo=(name:string,text:string)=>({method:name,run:{command:'/bin/echo',args:[text]},response:{stdout:'text'}});
    const first={cwd:'/',features:{inspect:method},
      persistent:{reader:{command:'/usr/bin/python3',args:['-c',script],methods:['inspect']}}};
    const modified={cwd:'/',features:{inspect:method,report:method},triggers:[echo('report','new'),echo('inspect','moved')]};
    const asSource=(settings:object)=>({manifest:{process:{settings}}});
    const {id}=await configuredApp(call,'~',{name:'Switch',permissions:null,source:asSource(first)});
    await call(id,'$.app.runnerConfiguration.set',{configuration:'process',runner:'process'});
    await call(id,'$.lifecycle.start');
    assert.deepEqual(await call(id,'inspect'),[]);
    await call(id,'$.app.manifest.set',{source:asSource(modified)});
    for (let count=0;count<80 && !service.controller.help(admin.id,{node:id}).report;count++)
      await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(await call(id,'report'),'new\n');
    assert.deepEqual(await call(id,'inspect'),[]);
    assert.equal((await call(id,'$.app.get')).manifestChanged,true);
    await call(id,'$.app.restart');
    assert.equal(await call(id,'inspect'),'moved\n');
    assert.equal((await call(id,'$.app.get')).manifestChanged,false);
  });

test('pappai response completes regular and streamed methods with prepared stdin',
  {skip:!process.env.PAPPAI_TEST_BWRAP},async t=>{
    const db=new DatabaseSync(':memory:');
    const service=createService({db,origin:'http://localhost'});
    t.after(async()=>{ await service.close(); db.close(); });
    await service.initialized;
    await service.enableAdminCli();
    const admin=service.store.ensureAdmin('responses@example.test');
    const call=(node:string,method:string,data:unknown={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:5000});
    const rpc=(method:string,body:string)=>({method,run:{command:'/bin/sh',args:['-c',body,'sh',{from:'parameters',select:'/id'}]},
      input:{stdin:'"prepared"'},response:'rpc'});
    const {id}=await configuredApp(call,'~',{name:'Responses',permissions:null,source:{manifest:{
      process:{settings:{cwd:'/',features:{
        inspect:{type:'method',version:'1',description:'Read the prepared input'},
        relay:{type:'method',version:'1',description:'Print a reply',pipe:true},
      },triggers:[
        rpc('inspect','pappai response "$1" return "$(cat)"'),
        rpc('relay','cat | pappai response "$1" stdout; pappai response "$1" exit 0'),
      ]}},
    }}});
    await call(id,'$.lifecycle.start');
    assert.equal(await call(id,'inspect'),'prepared');
    const result=await promisify(execFile)('pappai',['-u',admin.id,'cli','--pipe',id,'relay','{}']);
    assert.equal(result.stdout,'"prepared"');
  });

test('only an explicitly woken HTTP owner opens the APP socket',
  {skip:!process.env.PAPPAI_TEST_BWRAP},async t=>{
    const previous=process.env.PAPPAI_APP_HOST_TEMPLATE;
    process.env.PAPPAI_APP_HOST_TEMPLATE='{name}.apps.test';
    const db=new DatabaseSync(':memory:');
    const service=createService({db,origin:'http://localhost'});
    t.after(async()=>{
      if (previous===undefined) delete process.env.PAPPAI_APP_HOST_TEMPLATE;
      else process.env.PAPPAI_APP_HOST_TEMPLATE=previous;
      await service.close();
      db.close();
    });
    await service.initialized;
    const listening=once(service.server,'listening');
    service.server.listen(0,'127.0.0.1');
    await listening;
    const admin=service.store.ensureAdmin('http-owner@example.test');
    const call=(node:string,method:string,data:unknown={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:5000});
    const {id}=await configuredApp(call,'~',{name:'HTTP owner',httpName:'owner',permissions:null,source:{manifest:{
      process:{settings:{cwd:'/',persistent:{http:{
        http:true,command:'/usr/bin/python3',subscriptions:{wake:{node:'~',events:'wake'}},
        args:['-c',`
import http.server, os, socketserver, threading
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ready")
server=socketserver.UnixStreamServer(os.environ["PAPPAI_HTTP_SOCKET"], Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
`+script],
      }}}},
    }}});
    await call(id,'$.lifecycle.start');
    const get=()=>new Promise<number>((resolve,reject)=>{
      const {port}=service.server.address() as {port:number};
      request({port,hostname:'127.0.0.1',headers:{host:'owner.apps.test'}},response=>{
        response.resume();
        response.on('end',()=>resolve(response.statusCode!));
      }).on('error',reject).end();
    });
    assert.equal(await get(),503);
    assert.equal((await call(id,'$.app.executors.get')).snapshot.active,0);
    service.controller.emitSystem('~','wake',{},id);
    for (let count=0;count<80;count++) {
      if (await get()===200) break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.equal(await get(),200);
    await call(id,'$.lifecycle.stop');
    assert.equal(await get(),503);
  });
