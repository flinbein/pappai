import {configuredApp} from './configured-app.mjs';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {createService} from '../src/server.ts';
import {Controller} from '../src/controller.ts';
import {mcpTools} from '../src/http-mcp-tools.ts';

test('local MCP inherits socket permissions, mounted files and connection-owned streams',
  {skip:process.env.PAPPAI_TEST_BWRAP!=='1', timeout:30000},async t=>{
  const readers=t.mock.method(Controller.prototype,'watchStderr');
  const db=new DatabaseSync(':memory:'),service=createService({db,origin:'http://localhost'});
  const clients:Client[]=[];
  t.after(async()=>{await Promise.all(clients.map(client=>client.close()));await service.close();db.close();});
  await service.initialized;
  await service.enableAdminCli();
  const {store,controller}=service;
  const user=store.ensureAdmin('mcp@fixture.test').id;
  const receiver=`
    const socket=require('node:net').createConnection(process.env.PAPPAI_PROCESS_SOCKET);
    const lines=require('node:readline').createInterface({input:socket})[Symbol.asyncIterator]();
    const send=msg=>socket.write(JSON.stringify(msg)+'\\n');
    (async()=>{
      const job=JSON.parse((await lines.next()).value);
      send({id:'copy',method:'files.copy',params:{callId:job.id,from:{caller:'/tmp/mcp-source'},to:{self:'/tmp/mcp-result'}}});
      const reply=JSON.parse((await lines.next()).value);
      const response=reply.error
        ? {id:job.id,error:{message:reply.error.message+' (record id '+job.id+')'}}
        : {id:job.id,result:require('node:fs').readFileSync('/tmp/mcp-result','utf8')};
      socket.end(JSON.stringify(response)+'\\n',()=>process.exit(0));
    })();`;
  const invoke=(node:string,method:string,data:unknown={})=>controller.call(user,{node,method,data});
  const {id:app}=await configuredApp(invoke,'~',{name:'MCP receiver',permissions:[],source:{manifest:{
    main:{settings:{cwd:'/tmp',features:{read:{type:'method',version:'1',description:'Read the delegated test file.'}},
      triggers:[{method:'read',run:{command:'node',args:['-e',receiver]},input:{rpc:true},response:'rpc'}]}},
  }}});
  await invoke(app,'$.lifecycle.start');
  async function connect(args:string[]) {
    const client=new Client({name:'Local test',version:'1'});clients.push(client);
    await client.connect(new StdioClientTransport({command:'/usr/local/bin/pappai',args,stderr:'pipe'}));
    return client;
  }
  async function call(client:Client,name:string,args:Record<string,unknown>={}) {
    const result=await client.callTool({name:'pappai_'+name,arguments:args});
    const text=(result.content as {text:string}[])[0].text;
    if (result.isError) throw Error(text);
    return JSON.parse(text);
  }
  const workspace=await connect(['mcp']);
  assert.equal((await call(workspace,'me')).id,'~');
  const first=await connect(['mcp','-u',user]), second=await connect(['-u',user,'mcp']);
  assert.equal((await call(first,'me')).id,user);
  const catalog=await first.listTools();
  assert.deepEqual(catalog.tools.map(t=>[t.name,t.description,t.inputSchema]),
    mcpTools.map(t=>[t.name,t.description,t.inputSchema]));
  await assert.rejects(call(first,'me',{asNode:user}),/Invalid tool arguments/);
  const bounds=store.create('~','team',{name:'MCP bound',permissions:null}).id;
  const granted=JSON.stringify([{node:app,methods:['read','$.app.stderr']}]);
  const nested=await connect(['-u',user,'-r',bounds,'--with-rpc','run','sh','-ec',
    'printf private > /tmp/mcp-source; exec pappai mcp --permissions "$1"', 'sh',granted]);
  assert.equal((await call(nested,'me')).id,user);
  await assert.rejects(call(nested,'call',{node:'~',method:'$.runners.list'}),/Permission denied/);
  assert.equal(await call(nested,'call',{node:app,method:'read',read:['/tmp/mcp-source']}),'private');
  const denied=await nested.callTool({name:'pappai_call',arguments:{node:app,method:'read'}});
  const deniedText=(denied.content as {text:string}[])[0].text;
  assert.equal(denied.isError,true);
  assert.match(deniedText,/denied/i);
  const receivedId=/\(record id ([^)]+)\)$/.exec(deniedText)?.[1];
  assert.ok(receivedId);
  assert.deepEqual(denied.structuredContent,{callId:receivedId,message:deniedText});
  const streams=(client:Client)=>call(client,'stream_open',{node:app,method:'$.app.stderr',mode:'pipe'});
  const handle=await streams(first);
  await assert.rejects(call(second,'stream_read',handle),/Unknown stream/);
  const blocked=assert.rejects(call(first,'stream_read',handle));
  await assert.rejects(call(first,'stream_read',handle),/Read already pending/);
  const cancelled=once(readers.mock.calls[0].arguments[0],'cancel');
  await first.close();
  await Promise.all([blocked,cancelled]);
  const restricted=await streams(nested);
  const reading=assert.rejects(call(nested,'stream_read',restricted),/abort|cancel|closed|premature|permission|authorization/i);
  await assert.rejects(call(nested,'stream_read',restricted),/Read already pending/);
  await controller.call(user,{node:bounds,method:'$.permissions.set',data:{permissions:[]}});
  await reading;
  await assert.rejects(streams(nested),/Permission denied/);
  const exec=promisify(execFile);
  await assert.rejects(exec('pappai',['-u',user,'--with-rpc','run','pappai','mcp','-u',user]),
    (error:any)=>/Changing identity/.test(error.stderr));
  await assert.rejects(exec('pappai',['mcp'],{env:{PAPPAI_RPC_SOCKET:'/run/absent-mcp-test.sock'}}),
    (error:any)=>error.stdout==='' && /unavailable/.test(error.stderr));
});
