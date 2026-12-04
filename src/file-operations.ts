import {randomUUID} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {join, posix} from 'node:path';
import {createInterface} from 'node:readline';
import {Transform, type Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {initTempRoot, spawnAppCommand} from './sandbox.ts';
import type {Store} from './store.ts';

type Choice='skip'|'replace'|'keepBoth'|'merge';
type Kind='mkdir'|'rename'|'delete'|'copy'|'move'|'upload';
type Item={source?:string;target?:string;size?:number};
type State='running'|'conflict'|'done'|'cancelled'|'error';
type Conflict={path:string;choices:Choice[]};
export type FileOperationView={
  id:string; state:State; completed:number; skipped:number; total:number;
  current?:string; conflict?:Conflict; error?:string;
};
export type FileOperationContext={actor:string;session:string;authorized:()=>boolean};
type Job={
  operation:Kind; items:Item[]; context:FileOperationContext; view:FileOperationView;
  signal:AbortController; pending?: (choice?:Choice)=>void; defaultChoice?:Choice;
  uploads:Set<number>; receiving:Set<number>; scratch?:string; executing?:boolean;
  stage?:Promise<string>; settled:Promise<void>; deadline:number;
};

const kinds=['mkdir','rename','delete','copy','move','upload'] as const;
const choices=['skip','replace','keepBoth','merge'] as const;
const maxItems=256;
const maxUploadBytes=1024*1024*1024;
const idleMs=120000;
const retentionMs=300000;
const protectedPath=/^\/(?:dev|proc|run|sys|var\/lib\/pappai)(?:\/|$)/;
const uploadRoute=/^\/api\/file-operations\/([a-f0-9-]{36})\/uploads\/(\d{1,4})$/;

function directoryPath(value:unknown) {
  if (typeof value!=='string' || value.length>4096 || !posix.isAbsolute(value) ||
      value.includes('//') || value.includes('\0') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(value) || protectedPath.test(value))
    throw Error('Invalid server file path');
  return value.replace(/\/$/,'') || '/';
}

function name(value:unknown) {
  if (typeof value!=='string' || !value || value==='.' || value==='..' || /[\0/]/.test(value) || Buffer.byteLength(value)>255)
    throw Error('Enter a valid file name');
  return value;
}

function mutablePath(value:unknown) {
  const path=directoryPath(value);
  if (path==='/' || path==='/tmp') throw Error('This directory cannot be changed');
  return path;
}

function spec(params:Record<string,unknown>): {operation:Kind;items:Item[]} {
  const {operation}=params;
  if (typeof operation!=='string' || !kinds.includes(operation as Kind)) throw Error('Unknown file operation');
  const kind=operation as Kind;
  if (kind==='mkdir') return {operation:kind,items:[{target:mutablePath(posix.join(directoryPath(params.directory),name(params.name)))}]};
  if (kind==='upload') {
    if (!Array.isArray(params.uploads) || !params.uploads.length || params.uploads.length>maxItems) throw Error('Choose upload files');
    let size=0;
    const directory=directoryPath(params.directory);
    const items=params.uploads.map(upload=>{
      if (!upload || !Number.isSafeInteger(upload.size) || upload.size<0) throw Error('Invalid upload size');
      size+=upload.size;
      if (size>maxUploadBytes) throw Error('Upload exceeds 1 GiB');
      return {target:mutablePath(posix.join(directory,name(upload.name))),size:upload.size as number};
    });
    return {operation:kind,items};
  }
  if (!Array.isArray(params.paths) || !params.paths.length || params.paths.length>maxItems) throw Error('Choose source files');
  const paths=[...new Set(params.paths.map(mutablePath))];
  if (paths.some(path=>posix.dirname(path)!==posix.dirname(paths[0]))) throw Error('Choose items from one directory');
  if (kind==='delete') return {operation:kind,items:paths.map(source=>({source}))};
  if (kind==='rename') {
    if (paths.length!==1) throw Error('Choose one item to rename');
    const source=paths[0], target=mutablePath(posix.join(posix.dirname(source),name(params.name)));
    if (source===target) throw Error('Enter a different name');
    return {operation:kind,items:[{source,target}]};
  }
  const directory=directoryPath(params.directory);
  return {operation:kind,items:paths.map(source=>({source,target:mutablePath(posix.join(directory,posix.basename(source)))}))};
}

function isActive(state:State) {
  return state==='running' || state==='conflict';
}

export function createFileOperations(store:Pick<Store,'fileSnapshot'>) {
  const jobs=new Map<string,Job>();
  const release=setInterval(()=>{
    const now=Date.now();
    for (const [id,job] of jobs) {
      if (job.deadline>now) continue;
      if (isActive(job.view.state)) cancel(job);
      else {
        jobs.delete(id);
        if (job.scratch) void rm(job.scratch,{recursive:true,force:true}).catch(()=>{});
      }
    }
  },15000);
  release.unref();
  let closed=false;
  const worker=()=>readFile(new URL('./file-operations-worker.py',import.meta.url),'utf8');

  function snapshot(context:FileOperationContext) {
    if (!context.authorized()) throw Error('Session expired');
    return store.fileSnapshot(context.actor,undefined,undefined,true);
  }

  function cancel(job:Job) {
    if (!isActive(job.view.state) || job.signal.signal.aborted) return;
    job.signal.abort();
    job.pending?.();
    job.view.state=job.executing ? 'running' : 'cancelled';
    delete job.view.conflict;
    job.deadline=Date.now()+retentionMs;
    if (job.operation==='upload' && !job.receiving.size && job.uploads.size<job.items.length && job.scratch) {
      const scratch=job.scratch;
      job.scratch=undefined;
      job.settled=rm(scratch,{recursive:true,force:true}).catch(()=>{});
    }
  }

  function get(context:FileOperationContext,id:unknown) {
    const job=jobs.get(String(id));
    if (!job || job.context.actor!==context.actor || job.context.session!==context.session || !context.authorized())
      throw Error('File operation not found');
    if (isActive(job.view.state)) job.deadline=Date.now()+idleMs;
    return job;
  }

  async function run(job:Job, sandbox: NonNullable<ReturnType<Store['fileSnapshot']>['sandbox']>) {
    const script=await worker();
    if (job.signal.signal.aborted) return;
    const process=spawnAppCommand({
      appId:job.context.actor,sandbox:{...sandbox,network:false},
      settings:{command:'/usr/bin/python3',cwd:'/',args:['-I','-B','-c',script]},
    });
    const finish=new Promise<void>((resolve,reject)=>{
      process.once('error',reject);
      process.once('close',code=>code===0 || job.signal.signal.aborted ? resolve() : reject(Error('Unable to run file operation')));
    });
    // The stream loop joins this promise, including when a spawn error closes stdio early.
    finish.catch(()=>{});
    process.stderr?.resume();
    (process.stdio[4] as Readable | undefined)?.resume();
    const lines=createInterface({input:process.stdout!});
    const input=process.stdin!;
    input.on('error',()=>{});
    let forced:ReturnType<typeof setTimeout>|undefined;
    const terminate=()=>{
      input.end();
      forced=setTimeout(()=>process.kill(),3000);
      forced.unref();
    };
    job.signal.signal.addEventListener('abort',terminate,{once:true});
    const send=(value:object)=>{if (!input.writableEnded) input.write(JSON.stringify(value)+'\n');};
    send({operation:job.operation,items:job.items});
    try {
      for await (const line of lines) {
        const event=JSON.parse(line);
        if (typeof event.completed==='boolean') {
          if (event.completed) job.view.completed++;
          else job.view.skipped++;
          continue;
        }
        if (job.signal.signal.aborted) continue;
        if (typeof event.current==='string') {
          job.view.current=event.current;
          send({ok:true});
        } else if (typeof event.allow==='string') {
          let allowed=false;
          try {allowed=!protectedPath.test(event.allow) && snapshot(job.context).allows(event.allow,event.write===true);}
          catch { /* Expired identities cannot authorize worker I/O. */ }
          send({allowed});
        } else if (event.conflict) {
          const conflict=event.conflict as Conflict;
          const choice=job.defaultChoice && conflict.choices.includes(job.defaultChoice) ? job.defaultChoice :
            await new Promise<Choice|undefined>(resolve=>{
            job.pending=resolve;
            job.view.state='conflict';
            job.view.conflict=conflict;
          });
          job.pending=undefined;
          if (!choice) continue;
          send({choice});
        } else if (Number.isInteger(event.upload)) {
          const source=createReadStream(join(job.scratch!,String(event.upload)));
          send({ready:true});
          try {
            for await (const chunk of source) {
              job.signal.signal.throwIfAborted();
              await new Promise<void>((resolve,reject)=>input.write(chunk,error=>error ? reject(error) : resolve()));
            }
          } finally {source.destroy();}
        } else if (event.done===true) job.view.state='done';
        else if (event.error) {
          job.view.error=String(event.error).slice(0,512);
          job.view.state='error';
        }
      }
      await finish;
      if (job.signal.signal.aborted) return;
      if (isActive(job.view.state)) throw Error('The file operation ended before reporting its result');
    } finally {
      lines.close();
      input.end();
      job.signal.signal.removeEventListener('abort',terminate);
      if (forced) clearTimeout(forced);
      if (process.exitCode===null && !process.killed) process.kill();
      await finish.catch(()=>{});
    }
  }

  async function execute(job:Job,sandbox: NonNullable<ReturnType<Store['fileSnapshot']>['sandbox']>) {
    job.executing=true;
    try { await run(job,sandbox); }
    catch (error) {
      if (!job.signal.signal.aborted) {
        job.view.state='error';
        job.view.error=error instanceof Error ? error.message : 'File operation failed';
      }
    } finally {
      job.executing=false;
      if (job.signal.signal.aborted) job.view.state='cancelled';
      job.deadline=Date.now()+retentionMs;
      delete job.view.current;
      delete job.view.conflict;
      if (job.scratch) await rm(job.scratch,{recursive:true,force:true}).catch(()=>{});
    }
  }

  function rpc(context:FileOperationContext,method:string,params:Record<string,unknown>): FileOperationView {
    if (method==='files.start') {
      if (process.platform!=='linux' || closed) throw Error('File operations are unavailable');
      if ([...jobs.values()].some(job=>job.context.actor===context.actor && isActive(job.view.state)))
        throw Error('A file operation is already in progress');
      if (jobs.size>=256) throw Error('Too many recent file operations');
      const {operation,items}=spec(params);
      const {sandbox,allows}=snapshot(context);
      if (!sandbox) throw Error('File operations require a USER sandbox');
      for (const {source,target} of items) {
        const writeSource=operation!=='copy';
        if ((source && (!allows(source,writeSource) || (writeSource && !allows(posix.dirname(source),true)))) ||
            (target && (!allows(target,true) || !allows(posix.dirname(target),true)))) throw Error('File access denied');
      }
      const id=randomUUID();
      const job:Job={operation,items,context,view:{id,state:'running',completed:0,skipped:0,total:items.length},
        signal:new AbortController(),uploads:new Set(),receiving:new Set(),settled:Promise.resolve(),deadline:Date.now()+idleMs};
      jobs.set(id,job);
      if (operation!=='upload') job.settled=execute(job,sandbox);
      return {...job.view};
    }
    const job=get(context,params.id);
    if (method==='files.cancel') {
      cancel(job);
    } else if (method==='files.resolve') {
      const choice=params.choice as Choice;
      const {conflict}=job.view;
      if (job.view.state!=='conflict' || !conflict || !choices.includes(choice) || !conflict.choices.includes(choice))
        throw Error('This conflict resolution is unavailable');
      if (params.applyToRemaining===true) job.defaultChoice=choice;
      job.view.state='running';
      delete job.view.conflict;
      job.pending?.(choice);
    } else if (method!=='files.status') throw Error('Unknown file operation');
    return {...job.view};
  }

  async function http(path:string,req:IncomingMessage,res:ServerResponse,origin:string,getContext:()=>FileOperationContext|null) {
    const match=uploadRoute.exec(path);
    if (!match) return false;
    if (req.method!=='PUT') {res.writeHead(405,{'Allow':'PUT'}).end();return true;}
    if (req.headers.origin!==origin) {res.writeHead(403).end();return true;}
    const context=getContext();
    if (!context) {res.writeHead(401).end();return true;}
    let job:Job;
    try {job=get(context,match[1]);}
    catch {res.writeHead(404).end(); return true;}
    const index=Number(match[2]), item=job.items[index];
    if (job.operation!=='upload' || job.view.state!=='running' || item?.size===undefined ||
        job.uploads.has(index) || job.receiving.has(index) || index!==job.uploads.size) {
      res.writeHead(409).end();return true;
    }
    if (req.headers['content-length']!==undefined && Number(req.headers['content-length'])!==item.size) {
      res.writeHead(400).end();return true;
    }
    job.receiving.add(index);
    try {
      const {sandbox,allows}=snapshot(context);
      if (!sandbox || !item.target || !allows(item.target,true)) throw Error('File access denied');
      job.stage ??=mkdtemp(join(initTempRoot(),'files-upload-'));
      job.scratch=await job.stage;
      let received=0;
      const size=item.size;
      const count=new Transform({transform(chunk,_,callback){
        received+=chunk.length;
        job.deadline=Date.now()+idleMs;
        if (received>size) callback(Error('Upload exceeds declared size'));
        else callback(null,chunk);
      }});
      await pipeline(req,count,createWriteStream(join(job.scratch,String(index)),{flags:'wx',mode:0o600}),{signal:job.signal.signal});
      if (received!==size) throw Error('Incomplete upload');
      job.uploads.add(index);
      if (job.uploads.size===job.items.length) job.settled=execute(job,sandbox);
      res.writeHead(204).end();
    } catch (error) {
      if (!job.signal.signal.aborted) {
        job.view.state='error';
        job.view.error=error instanceof Error ? error.message : 'Upload failed';
        job.deadline=Date.now()+retentionMs;
      }
      if (!res.destroyed) res.writeHead(400).end();
    } finally {
      job.receiving.delete(index);
      if (!isActive(job.view.state) && job.scratch) await rm(job.scratch,{recursive:true,force:true}).catch(()=>{});
    }
    return true;
  }

  return {rpc,http,async close(){
    closed=true;
    clearInterval(release);
    const pending=[...jobs.values()];
    for (const job of pending) cancel(job);
    await Promise.all(pending.map(async job=>{
      await job.settled;
      if (job.scratch) await rm(job.scratch,{recursive:true,force:true}).catch(()=>{});
    }));
    jobs.clear();
  }};
}
