import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {get} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {createService} from '../src/server.ts';

const stderr = '$.app.executors.stderr';
const snapshot = '$.app.executors.get';
async function until(check:()=>boolean, label:string) {
  const deadline=Date.now()+15000;
  while (!check()) {
    assert.ok(Date.now()<deadline,'Timed out waiting for '+label);
    await delay(10);
  }
}
test('live stderr preserves bytes, gates reads and follows pooled workers through exit and replacement',
  {timeout:60000,skip:process.platform!=='linux'}, async t=>{
    const dir=mkdtempSync(join(process.platform==='linux'?'/workspace':tmpdir(),'pappai-stderr-'));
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
      require('readline').createInterface({input:process.stdin}).once('line',line=>{
        const {id,data:{name}}=JSON.parse(line);
        process.stderr.write(name+' ready\\n');
        const timer=setInterval(()=>{
          if (!fs.existsSync(name+'.go')) return;
          clearInterval(timer);
          process.stderr.write(Buffer.concat([Buffer.from([0,255]),Buffer.from(process.env.MARK+name)]),()=>{
            process.stdout.write(JSON.stringify({id,result:name})+'\\n',()=>process.exit(0));
          });
        },10);
      });`;
    const node=store.create('~','app',{name:'stderr producers',permissions:null,manifest:{
      run:{type:'process',settings:{command:process.execPath,cwd:dir,args:['-e',worker],env:{MARK:{secret:'fixture-secret'}},
        features:{run:{type:'method',version:'1',description:'Write diagnostics.'}}}},executors:{mode:'oneShot',poolSize:2}
    }}).id;
    const call=(method:string,data:unknown={})=>controller.call(admin,{node,method,data});
    await call('$.lifecycle.start');
    assert.deepEqual((await call(snapshot)).ids,[]);
    const help=controller.help(admin,{node,features:[stderr,snapshot],schema:true});
    assert.equal(help[stderr].pipe,true);
    assert.deepEqual(help[snapshot].schema.output.properties.ids.items,{type:'string',minLength:1});
    await assert.rejects(call(stderr),/requires a stream/);
    assert.throws(()=>controller.streamFeature(admin,node,stderr,{},'terminal'),/mode/);
    assert.throws(()=>controller.streamFeature(admin,node,stderr,{executor:''},'pipe'),/input/);

    db.prepare('INSERT INTO passkeys VALUES(?,?,?,0)').run('stderr-key',observe,Buffer.alloc(1));
    const expiry=Date.now()+60000;
    db.prepare('INSERT INTO web_sessions VALUES(?,?,?,?)').run(createHash('sha256').update('reader').digest('hex'),'stderr-key',expiry,expiry);
    service.server.listen(0,'127.0.0.1'); await once(service.server,'listening');
    const {port}=service.server.address() as {port:number};
    async function connect(input:object={}, stdout='screen') {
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
      ws.send(JSON.stringify({cli:{mode:'pipe',stdout,node,method:stderr,input},cols:80,rows:24}));
      await until(()=>control.some(c=>c.started || c.error),'stderr stream startup');
      return {ws,control,end,output:()=>Buffer.concat(chunks)};
    }
    async function stdoutDownload(reader:Awaited<ReturnType<typeof connect>>) {
      await until(()=>reader.control.some(c=>c.stdoutUrl),'stdout download');
      const download=reader.control.find(c=>c.stdoutUrl).stdoutUrl;
      return new Promise<Buffer>((resolve,reject)=>{
        get({hostname:'127.0.0.1',port,path:download,headers:{host:'localhost',cookie:'pappai-local-session=reader'}},res=>{
          if (res.statusCode!==200) return reject(Error('Download status '+res.statusCode));
          const chunks:Buffer[]=[];
          res.on('data',chunk=>chunks.push(chunk));
          res.on('error',reject);
          res.on('end',()=>resolve(Buffer.concat(chunks)));
        }).on('error',reject);
      });
    }
    const denied=await connect();
    assert.match(denied.control.find(c=>c.error).error,/Permission denied/);
    const permit=(permissions:object[])=>controller.call(admin,{node:observe,method:'$.permissions.set',data:{permissions}});
    await permit([{node,methods:stderr}]);
    const missing=await connect({executor:'absent'});
    assert.match(missing.control.find(c=>c.error).error,/Executor unavailable/);
    const combined=await connect();
    const started=(name:string)=>until(()=>combined.output().includes(name+' ready\n'),name+' worker');
    const work=(name:string)=>call('run',{name});
    const release=(name:string)=>writeFileSync(join(dir,name+'.go'),'');
    const bytes=(name:string)=>Buffer.concat([Buffer.from([0,255]),Buffer.from('fixture-secret'+name)]);
    const first=work('A');
    await started('A');
    const [id]=(await call(snapshot)).ids;
    assert.equal(typeof id,'string');
    const single=await connect({executor:id},'download');
    const disconnected=await connect({executor:id});
    disconnected.ws.close(); await disconnected.end;
    assert.deepEqual((await call(snapshot)).ids,[id]);
    const second=work('B'); await started('B');
    assert.equal((await call(snapshot)).ids.length,2);
    release('B'); assert.equal(await second,'B');
    await until(()=>combined.output().includes(bytes('B')),'second worker diagnostics');
    release('A'); assert.equal(await first,'A');
    const raw=await stdoutDownload(single);
    await single.end;
    assert.equal(single.control.at(-1).exitCode,0);
    assert.deepEqual(raw,bytes('A'));
    assert.deepEqual(single.output(),Buffer.alloc(0));
    assert.deepEqual((await call(snapshot)).ids,[]);
    await call('$.app.restart');
    const third=work('C'); await started('C'); release('C'); await third;
    await until(()=>combined.output().includes(bytes('C')),'replacement worker diagnostics');
    assert.deepEqual(combined.output(),Buffer.concat([Buffer.from('A ready\nB ready\n'),bytes('B'),bytes('A'),Buffer.from('C ready\n'),bytes('C')]));
    const revoked=await connect();
    await permit([]); await Promise.all([revoked.end,combined.end]);
    await permit([{node,methods:stderr}]);
    const stopping=await connect({},'download');
    await call('$.lifecycle.stop');
    assert.deepEqual(await stdoutDownload(stopping),Buffer.alloc(0));
    await stopping.end;
    assert.equal(stopping.control.at(-1).exitCode,0);
    assert.deepEqual(stopping.output(),Buffer.alloc(0));
});
