import {configuredApp} from './configured-app.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {createService} from '../src/server.ts';

const stderr = '$.app.stderr';
const snapshot = '$.app.executors.get';
async function until(check:()=>boolean, label:string) {
  const deadline=Date.now()+15000;
  while (!check()) {
    assert.ok(Date.now()<deadline,'Timed out waiting for '+label);
    await delay(10);
  }
}
test('APP diagnostics combine executor stderr and launch errors, gated by APP and permissions',
  {timeout:60000,skip:process.env.PAPPAI_TEST_BWRAP!=='1'}, async t=>{
    const dir=mkdtempSync(join('/workspace','pappai-stderr-'));
    const db=new DatabaseSync(':memory:');
    const origin='http://localhost';
    const service=createService({db,origin});
    const sockets:WebSocket[]=[];
    t.after(async()=>{
      for(const ws of sockets) ws.terminate();
      await service.close(); db.close(); rmSync(dir,{recursive:true,force:true});
    });
    await service.initialized;
    const {controller,store}=service;
    const admin=store.ensureAdmin('owner@example.test').id;
    const observe=store.create('~','user',{name:'Reader',email:'reader@example.test',permissions:[]}).id;
    store.setStatus(observe,'working');
    const worker=`
      const fs=require('fs');
      const {name}=JSON.parse(fs.readFileSync(0,'utf8'));
      process.stderr.write(name+' ready\\n');
      const timer=setInterval(()=>{
        if (!fs.existsSync(name+'.go')) return;
        clearInterval(timer);
        process.stderr.write(Buffer.concat([Buffer.from([0,255]),Buffer.from(process.env.MARK+name)]),()=>{
          process.stdout.write(JSON.stringify(name),()=>process.exit(0));
        });
      },10);
    `;
    const invoke=(node:string,method:string,data:unknown={})=>controller.call(admin,{node,method,data});
    const source={manifest:{main:{settings:{cwd:dir,queue:{slots:2},features:{
      run:{type:'method',version:'1',description:'Write diagnostics.'},
      fail:{type:'method',version:'1',description:'Exercise an invalid launch.'},
      tty:{type:'method',version:'1',description:'Write terminal output.',terminal:true},
      badPipe:{type:'method',version:'1',description:'Fail to start a pipe.',pipe:true},
    },triggers:[
      {method:'run',run:{command:process.execPath,args:['-e',worker],env:{MARK:'fixture-'}},
        input:{stdin:{from:'parameters',select:'/input'}},response:{stdout:'json'}},
      {method:'fail',run:{command:{from:'parameters',select:'/input/command'}},response:{stdout:'json'}},
      {method:'tty',run:{command:'/bin/sh',args:['-c','test -t 2 || exit 12; echo terminal-stdout; echo terminal-stderr >&2']},response:'stdio'},
      {method:'badPipe',run:{command:'/bin/missing-pappai-fixture-executable'},response:'stdio'},
    ]}}}};
    const {id:node}=await configuredApp(invoke,'~',{name:'stderr producers',permissions:null,source});
    const {id:other}=await configuredApp(invoke,'~',{name:'other producers',permissions:null,source});
    const call=(method:string,data:unknown={})=>invoke(node,method,data);
    assert.deepEqual(await call(snapshot),{snapshot:null});
    await call('$.lifecycle.start');
    await invoke(other,'$.lifecycle.start');
    assert.deepEqual((await call(snapshot)).snapshot.slots,{busy:0,limit:2});
    const help=controller.help(admin,{node,features:[stderr,snapshot],schema:true});
    assert.equal(help[stderr].pipe,true);
    await assert.rejects(call(stderr),/requires a stream/);
    assert.throws(()=>controller.streamFeature(admin,node,stderr,{},'terminal'),/mode/);
    assert.throws(()=>controller.streamFeature(admin,node,stderr,{executor:''},'pipe'),/input/);

    db.prepare('INSERT INTO passkeys VALUES(?,?,?,0)').run('stderr-key',observe,Buffer.alloc(1));
    const expiry=Date.now()+60000;
    db.prepare('INSERT INTO web_sessions VALUES(?,?,?,?)').run(createHash('sha256').update('reader').digest('hex'),'stderr-key',expiry,expiry);
    service.server.listen(0,'127.0.0.1'); await once(service.server,'listening');
    const {port}=service.server.address() as {port:number};
    async function connect(input:object={},method=stderr,mode='pipe') {
      const ws=new WebSocket('ws://127.0.0.1:'+port+'/api/ws/terminal?start=manual',
        {headers:{origin,host:'localhost',cookie:'pappai-local-session=reader'}});
      sockets.push(ws);
      const control:any[]=[];
      const chunks:Buffer[]=[];
      ws.on('message',(raw,binary)=>{
        if(binary) {
          const data=Buffer.from(raw as Buffer);
          chunks.push(data); ws.send(JSON.stringify({rendered:data.length}));
        } else control.push(JSON.parse(raw.toString()));
      });
      const end=once(ws,'close');
      await once(ws,'open');
      ws.send(JSON.stringify({cli:{mode,node,method,input},cols:80,rows:24}));
      await until(()=>control.some(c=>c.started || c.error),'stderr stream startup');
      return {ws,control,end,output:()=>Buffer.concat(chunks)};
    }
    const denied=await connect();
    assert.match(denied.control.find(c=>c.error).error,/Permission denied/);
    const permit=(permissions:object[])=>controller.call(admin,{node:observe,method:'$.permissions.set',data:{permissions}});
    await permit([{node,methods:[stderr,'tty','badPipe']}]);
    const missing=await connect({executor:'absent'});
    assert.match(missing.control.find(c=>c.error).error,/input/);
    const combined=await connect();
    const started=(name:string)=>until(()=>combined.output().includes(name+' ready\n'),name+' worker');
    const work=(name:string)=>call('run',{name});
    const release=(name:string)=>writeFileSync(join(dir,name+'.go'),'');
    const bytes=(name:string)=>Buffer.concat([Buffer.from([0,255]),Buffer.from('fixture-'+name)]);
    const first=work('A');
    await started('A');
    const disconnected=await connect();
    disconnected.ws.close(); await disconnected.end;
    assert.equal((await call(snapshot)).snapshot.active,1);
    const second=work('B'); await started('B');
    assert.deepEqual((await call(snapshot)).snapshot.slots,{busy:2,limit:2});
    release('B'); assert.equal(await second,'B');
    await until(()=>combined.output().includes(bytes('B')),'second worker diagnostics');
    release('A'); assert.equal(await first,'A');
    await until(()=>combined.output().includes(bytes('A')),'first worker diagnostics');
    assert.equal((await call(snapshot)).snapshot.active,0);
    await call('$.app.restart');
    const third=work('C'); await started('C'); release('C'); await third;
    await until(()=>combined.output().includes(bytes('C')),'replacement worker diagnostics');
    assert.deepEqual(combined.output(),Buffer.concat([Buffer.from('A ready\nB ready\n'),bytes('B'),bytes('A'),Buffer.from('C ready\n'),bytes('C')]));
    const terminal=await connect({},'tty','terminal');
    await terminal.end;
    await until(()=>combined.output().includes('terminal-stderr'),'terminal executor stderr');
    assert.equal(combined.output().includes('terminal-stdout'),false);
    const badPipe=await connect({},'badPipe');
    await badPipe.end;
    await until(()=>combined.output().includes('Process launch failed'),'OS executor launch diagnostic');
    assert.equal(combined.output().includes('missing-pappai-fixture-executable'),false);
    release('other');
    assert.equal(await invoke(other,'run',{name:'other'}),'other');
    await assert.rejects(call('fail',{command:''}),/Invalid command/);
    await until(()=>combined.output().includes('Process launch: Invalid command'),'APP launch error');
    assert.ok(!combined.output().includes('other'));
    const revoked=await connect();
    await permit([]); await Promise.all([revoked.end,combined.end]);
    await call('$.lifecycle.stop');
    assert.deepEqual(await call(snapshot),{snapshot:null});
});
