import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileDelegations } from '../src/file-delegations.ts';
import { Controller } from '../src/controller.ts';
import { Store } from '../src/store.ts';
import { sandboxPrivateTmp } from '../src/sandbox.ts';
import { openMountSource } from '../src/file-view.ts';

const linux = {skip:process.platform !== 'linux'};
test('a Codex executor copies its pinned generated image with exclusive, permitted publication',linux,async t=>{
  const root='/run/pappai/private';
  mkdirSync(root,{recursive:true});
  const run=mkdtempSync(root+'/run-');
  const source=join(run,'generated_images');
  mkdirSync(source);
  const output=mkdtempSync('/workspace/pappai-image-test-');
  t.after(()=>{
    rmSync(run,{recursive:true,force:true});
    rmSync(output,{recursive:true,force:true});
  });
  let allowed=true;
  const files=new FileDelegations({fileSnapshot:()=>({sandbox:{read:[],write:[output],network:false},
    allows:path=>allowed && (path===output || path.startsWith(output+'/'))})});
  files.socketFor('worker','app');
  t.after(()=>files.close());
  const bytes=Buffer.from('binary\0image');
  writeFileSync(join(source,'result.png'),bytes);
  symlinkSync(join(source,'result.png'),join(source,'alias.png'));
  const destination=join(output,'copied.png');
  const copy=(params:object = {}, app = 'app')=>files.executorRequest('worker',app,'files.saveGeneratedImage',{
    sourceDirectory:source,savedPath:'/state/codex/generated_images/result.png',destination,...params,
  });
  await assert.rejects(copy({},'another-app'),/unavailable/);
  await assert.rejects(copy({sourceDirectory:output}),/Invalid generated image source/);
  await assert.rejects(copy({savedPath:'/state/codex/generated_images/alias.png'}),/ordinary file/);
  assert.deepEqual(await copy(),{path:destination});
  assert.deepEqual(readFileSync(destination),bytes);
  await assert.rejects(copy(),/already exists/);
  assert.deepEqual(readFileSync(destination),bytes);
  allowed=false;
  await assert.rejects(copy({destination:join(output,'denied.png')}),/not writable/);
});

function stream(socketPath: string, key: string, method: string, data?: Buffer) {
  return new Promise<{status: number; body:Buffer}>((resolve, reject) => {
    const req = request({socketPath, path:'/' + key, method, agent:false}, res => {
      const chunks:Buffer[] = [];
      res.on('data', part => chunks.push(part));
      res.on('end', () => resolve({status:res.statusCode!, body:Buffer.concat(chunks)}));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(data);
  });
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-delegation-test-'));
  const allowed = new Set<string>(['caller','target']);
  const service = new FileDelegations({
    fileSnapshot: actor => ({sandbox:null,
      allows: path => allowed.has(actor) && (path === dir || path.startsWith(dir + '/'))}),
  });
  const socket = service.socketFor('worker')!;
  t.after(() => {
    service.executorExit('worker');
    service.executorExit('other');
    rmSync(dir,{recursive:true,force:true});
  });
  const start = grants => {
    service.callOpened('active','caller','target',grants);
    service.callAssigned('active','worker');
  };
  const rpc = (method, params) => service.executorRequest('worker','target',method,{callId:'active',...params});
  const open = async (path,mode) => (await rpc('files.open',{path,mode})).handle;
  return {dir,service,allowed,socket,start,open,rpc};
}

test('file grants enforce namespace, current caller rights, modes and exclusive creation',linux,async t => {
  const {dir,service,allowed,socket,start,open} = fixture(t);
  const file = join(dir,'result');
  const nested = join(dir,'nested');
  mkdirSync(nested);
  assert.throws(() => start({read:['../relative']}), /path/);
  start({write:[file], create:[nested + '/']});
  await assert.rejects(open(file,'read'), /denied/);
  await assert.rejects(open(nested + '-prefix/escape','create'), /denied/);
  const name = join(nested,'new');
  const results = await Promise.allSettled([open(name,'create'),open(name,'create')]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled','rejected']);
  assert.match(results[1].reason.message,/EEXIST/);
  assert.equal(service.unfinished('active'), true);
  assert.equal((await stream(service.socketFor('other')!,results[0].value,'PUT')).status,403);
  assert.equal((await stream(socket,results[0].value,'PUT',Buffer.from('ok'))).status,200);
  assert.equal(service.unfinished('active'), false);
  assert.equal(readFileSync(name,'utf8'),'ok');
  writeFileSync(file,'abcdef');
  const handle = await open(file,'write');
  assert.equal(readFileSync(file,'utf8'),'abcdef');
  const result = await stream(socket,handle,'PUT',Buffer.from('OK'));
  assert.deepEqual(JSON.parse(result.body.toString()),{bytesWritten:2});
  assert.equal(readFileSync(file,'utf8'),'OKcdef');
  allowed.delete('caller');
  await assert.rejects(open(file,'write'),/denied/);
});

test('file copy reads and replaces one file, rejects symlinks and revokes handles',linux,async t => {
  const {dir,service,socket,start,open,rpc} = fixture(t);
  const src = join(dir,'source'), dst = join(dir,'dest');
  const bytes = Buffer.from([0,255,1,254]);
  writeFileSync(src,bytes);
  writeFileSync(dst,'preexisting longer output');
  start({read:[dir + '/'],write:[dst],create:[dir + '/']});
  assert.deepEqual(await rpc('files.copy',{from:{caller:src},to:{self:dst}}),{bytesCopied:bytes.length});
  assert.deepEqual(readFileSync(dst),bytes);
  const newFile = join(dir, 'new');
  await rpc('files.copy',{from:{self:src},to:{caller:newFile}});
  await assert.rejects(rpc('files.copy',{from:{self:src},to:{caller:newFile}}),/EEXIST/);
  assert.deepEqual((await stream(socket,await open(newFile,'read'),'GET')).body, bytes);
  await assert.rejects(rpc('files.copy',{from:{self:dst},to:{caller:dst}}),/Same/);
  assert.deepEqual(readFileSync(dst),bytes);
  symlinkSync(src, join(dir,'link'));
  symlinkSync(dir, join(dir,'linkdir'));
  await assert.rejects(open(join(dir,'link'),'read'), /ordinary/);
  await assert.rejects(open(join(dir,'linkdir','source'),'read'), /ENOTDIR|ELOOP/);
  const key = await open(src,'read');
  await assert.rejects(service.executorRequest('other','target','files.open',
    {callId:'active',path:src,mode:'read'}), /denied/);
  service.callClosed('active');
  assert.equal((await stream(socket,key,'GET')).status,403);
  await assert.rejects(open(src,'read'), /denied/);
});

test('revocation closes an active upload and an incomplete HTTP body cannot complete it',linux,async t => {
  const {dir,service,socket,start,open} = fixture(t);
  const file = join(dir,'upload');
  start({create:[file]});
  const key = await open(file,'create');
  const req = request({socketPath:socket, path:'/' + key, method:'PUT', agent:false,
    headers:{'Content-Length':'100'}});
  const closed = new Promise<void>(resolve => req.once('close',resolve));
  req.on('error',()=>{});
  req.write('prefix');
  // Probe the bound handle until the first chunk has actually reached disk.
  for (let i = 0; i < 100 && !readFileSync(file).length; i++)
    await new Promise(resolve => setTimeout(resolve,5));
  assert.equal(readFileSync(file,'utf8'),'prefix');
  assert.equal(service.unfinished('active'),true);
  service.callClosed('active');
  await closed;
  assert.equal(readFileSync(file,'utf8'),'prefix');
  assert.equal((await stream(socket,key,'PUT')).status,403);
});

test('an existing executor keeps its own tmp and cannot acquire newly granted mount paths',linux,async t => {
  const root=mkdtempSync('/var/tmp/pappai-generation-');
  const actor='actor-'+root.split('-').at(-1);
  const privateDir=sandboxPrivateTmp(actor);
  const extra=join(root,'later');
  writeFileSync(extra,'later grant');
  writeFileSync(join(privateDir,'old-tmp'),'private bytes');
  let limited=true;
  const service=new FileDelegations({
    fileSnapshot:()=>limited
      ? {sandbox:{read:[],write:[],network:false},allows:path=>path==='/tmp' || path.startsWith('/tmp/')}
      : {sandbox:null,allows:()=>true},
  });
  t.after(()=>{
    for (const id of ['sender','receiver']) service.executorExit(id);
    rmSync(root,{recursive:true,force:true}); rmSync(privateDir,{recursive:true,force:true});
  });
  service.socketFor('sender',actor);
  const receiver=service.socketFor('receiver','callee')!;
  limited=false;
  service.callOpened('c',actor,'callee',{read:[extra,'/tmp/old-tmp']},'sender');
  service.callAssigned('c','receiver');
  const open=path=>service.executorRequest('receiver','callee','files.open',{callId:'c',path,mode:'read'});
  await assert.rejects(open(extra),/denied/);
  const {handle}=await open('/tmp/old-tmp');
  assert.equal((await stream(receiver,handle,'GET')).body.toString(),'private bytes');
});

test('successful reply, cancellation, timeout and executor loss revoke the assigned handles',linux,async t => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const admin = store.ensureAdmin('file-grants@example.test');
  const settings={features:{read:{type:'method',version:'1',description:'Read'}}};
  const app = store.create('~','app',{name:'worker',permissions:[],manifest:{
    configuration:'worker',template:{settings},run:{type:'process',settings},executors:{mode:'oneShot'},
  }});
  const jobs = [];
  const runner=new EventEmitter();
  const files=new FileDelegations(store);
  let instanceId:string;
  const controller=new Controller(store,runner,{
    instanceConfiguration:()=>({settings,options:{}}),
    async instanceRequest(_runner,operation,data,signal){
      if (operation==='configure') instanceId=data.instanceId;
      if (operation!=='call') return {};
      const completion=Promise.withResolvers<string>();
      const id=randomUUID();
      jobs.push({id,callId:data.input.id,...completion});
      signal?.addEventListener('abort',()=>completion.reject(signal.reason),{once:true});
      return completion.promise;
    },
    executorStart:job=>{files.socketFor(job.id,job.appId);},
    executorExit:id=>files.executorExit(id),
    callOpened:files.callOpened.bind(files),
    callAssigned:files.callAssigned.bind(files),
    callClosed:files.callClosed.bind(files),
  });
  const dir=mkdtempSync(join(tmpdir(),'pappai-finish-'));
  const path=join(dir,'test');
  writeFileSync(path,'data');
  t.after(()=>{controller.shutdown(); files.close(); rmSync(dir,{recursive:true,force:true}); db.close();});
  await controller.call(admin.id,{node:app.id,method:'$.lifecycle.start'});
  for (const outcome of ['result','cancel','timeout','exit']) {
    const signal=new AbortController();
    const pending=controller.call(admin.id,{node:app.id,method:'read',read:[path],
      timeoutMs:outcome==='timeout'?60:1000},signal.signal);
    const job=jobs.at(-1);
    runner.emit('instanceExecutor','process',{appId:app.id,instanceId,id:job.id,cwd:'/'},
      (_result,error)=>assert.equal(error,undefined,error));
    const endpoint=files.socketFor(job.id)!;
    const params={callId:job.callId,path,mode:'read'};
    await assert.rejects(files.executorRequest(job.id,app.id,'files.open',params),/denied/);
    runner.emit('instanceCallAssign','process',{appId:app.id,instanceId,workerId:job.id,callId:job.callId},
      (_result,error)=>assert.equal(error,undefined,error));
    const {handle}=await files.executorRequest(job.id,app.id,'files.open',params);
    if (outcome==='result') {
      job.resolve('done');
      assert.equal(await pending,'done');
    } else {
      if (outcome==='cancel') signal.abort();
      if (outcome==='exit') {
        runner.emit('exit',{id:job.id,appId:app.id});
        job.reject(Error('Executor exited'));
      }
      await assert.rejects(pending,/abort|cancel|timed out|exit/i);
    }
    await assert.rejects(files.executorRequest(job.id,app.id,'files.open',params),/denied/);
    if (outcome!=='exit') {
      assert.equal((await stream(endpoint,handle,'GET')).status,403);
      runner.emit('exit',{id:job.id,appId:app.id});
    }
  }
});

test('revoking the caller generation prevents new delegated opens while an already opened file remains usable',linux,async t=>{
  const {dir,service,socket}=fixture(t);
  const path=join(dir,'retiring');
  writeFileSync(path,'before');
  service.socketFor('sending-worker','caller');
  t.after(()=>service.executorExit('sending-worker'));
  service.callOpened('c','caller','target',{read:[path]},'sending-worker');
  service.callAssigned('c','worker');
  const open=()=>service.executorRequest('worker','target','files.open',{callId:'c',path,mode:'read'});
  const {handle}=await open();
  service.revokeView('sending-worker');
  await assert.rejects(open(),/denied/);
  assert.equal((await stream(socket,handle,'GET')).body.toString(),'before');
});

test('delegated opens and profile inputs intersect the caller mount, inline rules and current subject permissions',linux,async t=>{
  const db=new DatabaseSync(':memory:');
  const store=new Store(db);
  const actor=store.ensureAdmin('files@example.test').id;
  const service=new FileDelegations(store);
  const dir=mkdtempSync('/var/tmp/pappai-subject-files-');
  const path=join(dir,'input'),other=join(dir,'other');
  writeFileSync(path,'authorized');
  writeFileSync(other,'unavailable');
  t.after(()=>{ service.close(); db.close(); rmSync(dir,{recursive:true,force:true}); });
  const subject=store.create('~','team',{name:'reader',permissions:[{read:dir}]}).id;
  const context=store.restrict(actor,undefined,[subject],[{read:path}]);
  const mounted=store.fileSnapshot(actor);
  service.callOpened('c',actor,'target',{read:[dir+'/']},undefined,mounted,context);
  service.callAssigned('c','worker');
  const socket=service.socketFor('worker')!;
  const open=(file:string)=>service.executorRequest('worker','target','files.open',{callId:'c',path:file,mode:'read'});
  const {handle}=await open(path);
  assert.equal((await stream(socket,handle,'GET')).body.toString(),'authorized');
  assert.equal(service.readProfileFile(actor,path,undefined,mounted,context).toString(),'authorized');
  await assert.rejects(open(other),/denied/);
  assert.throws(()=>service.readProfileFile(actor,path,undefined,{...mounted,allows:()=>false},context),/denied/);
  store.manage(actor,subject,'$.permissions.set',{permissions:[]});
  await assert.rejects(open(path),/denied/);
  assert.throws(()=>service.readProfileFile(actor,path,undefined,mounted,context),/denied/);
});

test('delegated reads and creates stay within the directory bound to a terminal',linux,async t=>{
  const base=mkdtempSync('/var/tmp/pappai-pinned-file-'), dir=join(base,'work');
  mkdirSync(dir);
  const path=join(dir,'input'), result=join(dir,'result');
  writeFileSync(path,'original');
  const fd=openMountSource(dir);
  const mounted={sandbox:{read:[],write:[dir],network:false},allows:()=>true,mountSources:new Map([[dir,fd]])};
  const files=new FileDelegations({fileSnapshot:()=>mounted});
  t.after(()=>{ files.close(); closeSync(fd); rmSync(base,{recursive:true,force:true}); });
  files.callOpened('pinned','user','app',{create:[result]},undefined,mounted);
  files.callAssigned('pinned','receiver');
  assert.equal(files.readProfileFile('user',path,undefined,mounted).toString(),'original');
  renameSync(dir,join(base,'moved'));
  mkdirSync(dir);
  writeFileSync(path,'replacement');
  assert.throws(()=>files.readProfileFile('user',path,undefined,mounted));
  await assert.rejects(files.executorRequest('receiver','app','files.open',{callId:'pinned',path:result,mode:'create'}));
  assert.equal(existsSync(result),false);
  assert.equal(existsSync(join(base,'moved','result')),false);
});
