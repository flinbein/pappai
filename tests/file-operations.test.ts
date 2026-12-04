import assert from 'node:assert/strict';
import {lstat, mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile} from 'node:fs/promises';
import {posix} from 'node:path';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {createFileOperations} from '../src/file-operations.ts';
import {listUserFiles} from '../src/file-browser.ts';
import {sandboxPrivateTmp} from '../src/sandbox.ts';
import type {Store} from '../src/store.ts';

const enabled=process.platform==='linux' && process.env.PAPPAI_TEST_BWRAP==='1';

test('file operations wait for a conflict decision and preserve skipped move sources', {skip:!enabled}, async t=>{
  const actor=randomUUID();
  const root=await mkdtemp(posix.join(sandboxPrivateTmp(actor),'file-operations-'));
  const directory='/tmp/'+posix.basename(root);
  const sandbox={read:[],write:[],network:false};
  const store={fileSnapshot:()=>({sandbox,allows:(path:string)=>path.startsWith('/tmp/')})} as unknown as Store;
  const operations=createFileOperations(store);
  t.after(async()=>{await operations.close(); await rm(root,{force:true,recursive:true});});
  const context={actor,session:'session-one',authorized:()=>true};
  async function wait(id:string,state:string) {
    for(let i=0;i<100;i++){
      const current=operations.rpc(context,'files.status',{id});
      if(current.state===state || ['error','done','cancelled'].includes(current.state)) return current;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.fail('Timed out waiting for '+state);
  }
  await mkdir(root+'/out');
  await writeFile(root+'/x','source');
  await writeFile(root+'/out/x','destination');
  await writeFile(root+'/run me','#!/bin/sh\n', {mode:0o755});
  const listing=await listUserFiles(store,actor,{path:directory});
  assert.equal(listing.entries.find(entry=>entry.name==='run me')?.executable,true);
  assert.equal(listing.entries.find(entry=>entry.name==='x')?.executable,undefined);
  const start=operations.rpc(context,'files.start',{operation:'move',paths:[directory+'/x'],directory:directory+'/out'});
  const conflicted=await wait(start.id,'conflict');
  assert.equal(conflicted.state,'conflict',conflicted.error);
  assert.deepEqual(conflicted.conflict?.choices,['skip','replace','keepBoth']);
  assert.throws(()=>operations.rpc({...context,session:'other'},'files.status',{id:start.id}),/not found/i);
  operations.rpc(context,'files.resolve',{id:start.id,choice:'skip',applyToRemaining:false});
  const done=await wait(start.id,'done');
  assert.equal(done.state,'done',done.error);
  assert.equal(done.skipped,1);
  assert.equal(await readFile(root+'/out/x','utf8'),'destination');

  await symlink('../x',root+'/out/copy-link');
  const copyingLink=operations.rpc(context,'files.start',{operation:'copy',paths:[directory+'/out/copy-link'],directory});
  assert.equal((await wait(copyingLink.id,'done')).state,'done');
  assert.equal(await readlink(root+'/copy-link'),'../x');
  assert.equal(await readlink(root+'/out/copy-link'),'../x');

  await mkdir(root+'/discard');
  await symlink('../x',root+'/discard/link');
  const deletingLink=operations.rpc(context,'files.start',{operation:'delete',paths:[directory+'/discard']});
  assert.equal((await wait(deletingLink.id,'done')).state,'done');
  await assert.rejects(lstat(root+'/discard'),{code:'ENOENT'});
  assert.equal(await readFile(root+'/x','utf8'),'source');

  await mkdir(root+'/before');
  await writeFile(root+'/before/data','kept');
  await symlink('data',root+'/before/link');
  const before=await lstat(root+'/before');
  const renaming=operations.rpc(context,'files.start',{operation:'rename',paths:[directory+'/before'],name:'after'});
  const renamed=await wait(renaming.id,'done');
  assert.equal(renamed.state,'done',renamed.error);
  assert.equal((await lstat(root+'/after')).ino,before.ino);
  assert.equal(await readlink(root+'/after/link'),'data');
  assert.equal(await readFile(root+'/after/link','utf8'),'kept');
  await assert.rejects(lstat(root+'/before'),{code:'ENOENT'});

  await writeFile(root+'/target','preserve');
  const conflictingRename=operations.rpc(context,'files.start',{operation:'rename',paths:[directory+'/after'],name:'target'});
  assert.deepEqual((await wait(conflictingRename.id,'conflict')).conflict?.choices,['skip','keepBoth']);
  operations.rpc(context,'files.resolve',{id:conflictingRename.id,choice:'keepBoth'});
  assert.equal((await wait(conflictingRename.id,'done')).state,'done');
  assert.equal((await lstat(root+'/target (2)')).ino,before.ino);
  assert.equal(await readFile(root+'/target','utf8'),'preserve');
  assert.equal(await readFile(root+'/x','utf8'),'source');

  await symlink('out',root+'/link');
  const denied=operations.rpc(context,'files.start',{operation:'delete',paths:[directory+'/link/x']});
  assert.equal((await wait(denied.id,'error')).state,'error');
  assert.equal(await readFile(root+'/out/x','utf8'),'destination');

  const progress=operations.rpc(context,'files.start',{operation:'copy',paths:[directory+'/run me',directory+'/x'],directory:directory+'/out'});
  const paused=await wait(progress.id,'conflict');
  assert.equal(paused.completed,1);
  operations.rpc(context,'files.cancel',{id:progress.id});
  const cancelled=await wait(progress.id,'cancelled');
  assert.equal(cancelled.state,'cancelled',cancelled.error);
  assert.equal(cancelled.completed,1);
  assert.equal(await readFile(root+'/out/run me','utf8'),'#!/bin/sh\n');
  assert.equal(await readFile(root+'/out/x','utf8'),'destination');

  await mkdir(root+'/sub');
  await writeFile(root+'/sub/nested','nested');
  await mkdir(root+'/out/sub');
  await writeFile(root+'/out/sub/previous','previous');
  const merging=operations.rpc(context,'files.start',{operation:'move',paths:[directory+'/sub'],directory:directory+'/out'});
  assert.deepEqual((await wait(merging.id,'conflict')).conflict?.choices,['skip','merge','keepBoth']);
  operations.rpc(context,'files.resolve',{id:merging.id,choice:'merge'});
  const merged=await wait(merging.id,'done');
  assert.equal(merged.state,'done',merged.error);
  assert.equal(await readFile(root+'/out/sub/nested','utf8'),'nested');
  assert.equal(await readFile(root+'/out/sub/previous','utf8'),'previous');
  await assert.rejects(readFile(root+'/sub/nested'),{code:'ENOENT'});

  const server=createServer((req,res)=>{void operations.http(req.url!,req,res,'https://panel.example',()=>context);});
  await new Promise<void>(resolve=>{server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const bytes=Buffer.from([0,154,10,200,7]);
  const uploading=operations.rpc(context,'files.start',{operation:'upload',directory:directory+'/out',
    uploads:[{name:'x',size:bytes.length},{name:'z',size:0}]});
  for(const [index,body] of [bytes,Buffer.alloc(0)].entries()){
    const response=await fetch(origin+'/api/file-operations/'+uploading.id+'/uploads/'+index,
      {method:'PUT',headers:{origin:'https://panel.example'},body});
    assert.equal(response.status,204);
  }
  assert.equal((await wait(uploading.id,'conflict')).state,'conflict');
  operations.rpc(context,'files.resolve',{id:uploading.id,choice:'keepBoth'});
  const uploaded=await wait(uploading.id,'done');
  assert.equal(uploaded.state,'done',uploaded.error);
  assert.deepEqual(await readFile(root+'/out/x (2)'),bytes);
  assert.equal(await readFile(root+'/out/x','utf8'),'destination');
  assert.equal((await readFile(root+'/out/z')).length,0);
});
