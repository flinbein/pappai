import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeBytes } from './method-stream.ts';

const limit=1024*1024+2048;
const target='/run/pappai/process.sock';

export class ProcessChannel {
  #directory=mkdtempSync(join(tmpdir(),'pappai-rpc-'));
  #path=join(this.#directory,'rpc.sock');
  #server?:Server;
  #socket?:Socket;
  #ready:Promise<Socket>;
  #failReady!:(error:Error)=>void;
  #listening;
  #pending=new Map<string,(error:Error|undefined,value?:unknown)=>void>();
  #requests=new Set<string>();

  #request:(message:{id:string;method:string;params:unknown})=>void;

  constructor(request:(message:{id:string;method:string;params:unknown})=>void) {
    this.#request=request;
    this.#ready=new Promise((resolve,reject)=>{
      this.#failReady=reject;
      this.#server=createServer(socket=>{
        if (this.#socket) { socket.destroy(); return; }
        this.#socket=socket;
        this.#receive(socket);
        resolve(socket);
      });
    });
    this.#ready.catch(()=>{});
    this.#listening=once(this.#server!,'listening');
    this.#listening.catch(()=>{});
    this.#server!.listen(this.#path);
  }

  async mount() {
    await this.#listening;
    return {source:this.#path,target,readonly:true};
  }

  get environment() {
    return {PAPPAI_PROCESS_SOCKET:target};
  }

  get connected() {
    return this.#socket!==undefined && !this.#socket.destroyed;
  }

  async #connection(signal?:AbortSignal) {
    let abort:(()=>void)|undefined;
    let socket:Socket;
    try {
      signal?.throwIfAborted();
      socket=signal ? await Promise.race([this.#ready,new Promise<never>((_,reject)=>{
        abort=()=>reject(signal.reason);
        signal.addEventListener('abort',abort,{once:true});
      })]) : await this.#ready;
    } finally { if (abort) signal?.removeEventListener('abort',abort); }
    signal?.throwIfAborted();
    return socket;
  }

  async waitForConnection(signal:AbortSignal) {
    const socket=await this.#connection(signal);
    if (socket.destroyed) throw Error('Process RPC connection closed');
  }

  async send(record:object,signal?:AbortSignal) {
    const socket=await this.#connection(signal);
    const bytes=Buffer.from(JSON.stringify(record)+'\n');
    if (socket.writableLength>limit || bytes.length>limit) throw Error('Process RPC channel is full');
    await writeBytes(socket,bytes);
  }

  expect(id:string):Promise<unknown> {
    if (this.#pending.has(id) || this.#pending.size>=100) throw Error('Process RPC call limit reached');
    return new Promise((resolve,reject)=>{
      this.#pending.set(id,(error,value)=>{ if (error) reject(error); else resolve(value); });
    });
  }

  cancel(id:string,error:Error) {
    this.complete(id,undefined,error);
  }

  complete(id:string,value?:unknown,error?:Error) {
    const finish=this.#pending.get(id);
    this.#pending.delete(id);
    finish?.(error,value);
  }

  respond(id:string,response:object) {
    if (this.#requests.delete(id)) void this.send({id,...response}).catch(()=>{});
  }

  close() {
    const issue=Error('Process RPC channel closed');
    this.#failReady(issue);
    this.#socket?.destroy();
    this.#server?.close();
    for (const id of this.#pending.keys()) this.cancel(id,issue);
    rmSync(this.#directory,{recursive:true,force:true});
  }

  #receive(socket:Socket) {
    let tail:Buffer=Buffer.alloc(0);
    socket.on('error',()=>{});
    socket.once('close',()=>{
      for (const id of this.#pending.keys()) this.cancel(id,Error('Process RPC connection closed'));
    });
    socket.on('data',(part:Buffer)=>{
      const bytes=tail.length ? Buffer.concat([tail,part]) : part;
      let start=0;
      try {
        for (let end=bytes.indexOf(10);end!==-1;end=bytes.indexOf(10,start)) {
          if (end-start>limit) throw Error('Process RPC frame is too large');
          const value=JSON.parse(bytes.toString('utf8',start,end));
          start=end+1;
          if (!value || typeof value.id!=='string' || !value.id || value.id.length>4096)
            throw Error('Invalid process RPC message');
          if (typeof value.method==='string' && !Object.hasOwn(value,'result') && !Object.hasOwn(value,'error')) {
            if (this.#requests.size>=32 || this.#requests.has(value.id)) throw Error('Too many process RPC requests');
            this.#requests.add(value.id);
            this.#request(value);
            continue;
          }
          if (Object.hasOwn(value,'result')===Object.hasOwn(value,'error')) throw Error('Invalid process RPC response');
          const finish=this.#pending.get(value.id);
          if (!finish) continue;
          this.#pending.delete(value.id);
          finish(value.error!==undefined ? Error(String(value.error?.message ?? value.error)) : undefined,value.result);
        }
        tail=bytes.subarray(start);
        if (tail.length>limit) throw Error('Process RPC frame is too large');
      } catch { socket.destroy(); }
    });
  }
}
