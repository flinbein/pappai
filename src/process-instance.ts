import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { patternResolver } from './manifest-pattern.ts';
import { processHotConfiguration,validateProcessRoutes } from './process-configuration.ts';
import type { Assignment, InputRecord, ProcessSettings, Sandbox } from './runner.ts';
import { spawnAppCommand,verifyMountsCode } from './sandbox.ts';
import { compileSubscriptions } from './subscriptions.ts';
import { encodeTerminalSize,frames,packet,writeBytes } from './method-stream.ts';
import { ProcessChannel } from './process-channel.ts';
import { compileSchema } from './manifest.ts';

type Filter = {events:unknown;node?:unknown};
type Launch = {command:unknown;cwd?:string;args?:unknown[];env?:Record<string,unknown>;maxLifetimeMs?:number;
  subscriptions?:Record<string,Filter>};
type Persistent = Launch & {autorun?:boolean;http?:true;methods?:string[]};
type Rule = {method?:string;events?:unknown;node?:unknown;run:Launch;priority?:number;
  input?:{stdin?:unknown;rpc?:boolean};response?:{stdout:'json'|'text'}|'rpc'|'stdio'};
export type ProcessConfiguration = {settings:{cwd?:string;queue?:{slots?:number};triggers?:Rule[];persistent?:Record<string,Persistent>};
  options:Record<string,string>;directory?:string};
type Input = InputRecord & {id:string;version?:string;nodeMatches?:boolean[];subscriptionMatches?:string[]};
type InputFeature = {version?:string;pipe?:boolean;terminal?:boolean;schema?:{input?:unknown}};
type Subscriptions = {name:string;selector?:string;matches:(name:string,data:unknown)=>boolean}[];
type Running = {id:string;child:ChildProcess;channel?:ProcessChannel;release:()=>void};
type ExecutorSubscriptions={channel:ProcessChannel;source:Record<string,Filter>;filters:Subscriptions;
  persistent:boolean;change?:{id:string;reply:(response:{error?:unknown;result?:unknown})=>void}};
type Named = {id:string;config:Persistent;subscriptions:Subscriptions;executorId?:string;starting?:Promise<Running>;running?:Running;done?:Promise<void>};
type Work = {key:string;input:Input;rule:Rule;deadline:number;resolve:(value:unknown)=>void;reject:(error:Error)=>void};
type Active = Work & {executorId:string;child:ChildProcess;done:Promise<void>};
type Starting = {executorId:string;cancelled?:Error;done:Promise<void>;reject:Work['reject']};
type OutputFrame = {kind:1|2;data:string};
type Pipe = {child?:ChildProcess;ready?:boolean;announced?:boolean;framed?:boolean;frames:OutputFrame[];bytes:number;code?:number;
  error?:string;wake?:()=>void;drain?:()=>void;terminal?:{rows:number;cols:number}};
type Lease = Pick<Assignment,'runtimeMounts'|'sandbox'> & {executorEnv?:Record<string,string>};
export type ProcessServices = {
  reserve:(id:string,cwd:string,http?:true,callId?:string,selectors?:Record<string,unknown>)=>Promise<Lease>;
  assign?:(id:string,callId:string)=>Promise<void>;
  request:(id:string,message:{id:string;method:string;params:unknown})=>void;
  stderr?:(id:string,bytes:Buffer)=>void;
  diagnostic?:(message:string)=>void;
  release:(id:string)=>void;
};
const maxOutput = 1024*1024;
const queueLimit = 100;
const restartPending=Error('APP restarting');
const terminalBridge=verifyMountsCode+readFileSync(new URL('./terminal-pty.py',import.meta.url),'utf8');

export class ProcessInstance {
  #queued:Work[] = [];
  #active = new Map<string,Active>();
  #starting = new Map<string,Starting>();
  #channels = new Map<string,ProcessChannel>();
  #closing = false;
  #restarting = false;
  #restartFinished?:Promise<void>;
  #pipes = new Map<string,Pipe>();
  #slots:number;
  #methods = new Map<string,Rule>();
  #namedMethods = new Map<string,Named>();
  #persistent = new Map<string,Named>();
  #events:{rule:Rule;index:number;matches:(name:string,data:unknown)=>boolean}[] = [];
  #subscriptions=new Map<string,ExecutorSubscriptions>();
  #delivering=new Map<string,AbortController>();
  #retrying=new Map<string,AbortController>();
  #appId:string;
  #configuration:ProcessConfiguration;
  #sandbox:Sandbox;
  #spawn:(job:Assignment<ProcessSettings>)=>ChildProcess;
  #services?:ProcessServices;

  constructor(appId:string,configuration:ProcessConfiguration,sandbox:Sandbox,
    spawn:(job:Assignment<ProcessSettings>)=>ChildProcess = job=>spawnAppCommand(job,true),
    services?:ProcessServices) {
    this.#appId=appId;
    this.#configuration=configuration;
    this.#sandbox=sandbox;
    this.#spawn=spawn;
    this.#services=services;
    this.#slots=configuration.settings.queue?.slots ?? 1;
    validateProcessRoutes(configuration.settings);
    if (!services && Object.keys(configuration.settings.persistent ?? {}).length)
      throw Error('Persistent handlers require the process RPC channel');
    for (const [index,rule] of (configuration.settings.triggers ?? []).entries()) {
      if (!services && (rule.input?.rpc || rule.response==='rpc'))
        throw Error('The requested process RPC or streaming transport is unavailable');
      if (rule.method) this.#methods.set(rule.method,rule);
      else this.#events.push({index,rule,matches:compileSubscriptions([{events:rule.events}])[0].matches});
    }
    for (const [id,config] of Object.entries(configuration.settings.persistent ?? {})) {
      const named={id,config,subscriptions:this.#compile(config.subscriptions ?? {},'persistent',id)};
      this.#persistent.set(id,named);
      for (const method of config.methods ?? []) this.#namedMethods.set(method,named);
    }
  }

  async resume() {
    await Promise.all([...this.#persistent.values()].filter(worker=>worker.config.autorun).map(worker=>this.#wake(worker)));
    return {};
  }

  update(desired:ProcessConfiguration) {
    if (this.#closing || this.#restarting) throw Error('Process APP cannot update');
    validateProcessRoutes(desired.settings);
    const configuration=processHotConfiguration(this.#configuration,desired);
    const next=new ProcessInstance(this.#appId,configuration,this.#sandbox,this.#spawn,this.#services);
    this.#configuration=configuration;
    this.#methods=next.#methods;
    this.#events=next.#events;
    this.#slots=next.#slots;
    this.#revalidateQueue();
    setImmediate(()=>this.#pump());
    return {configuration};
  }

  async restart(configuration:ProcessConfiguration) {
    if (this.#closing || this.#restarting) throw Error('Process APP cannot restart');
    const updated=new ProcessInstance(this.#appId,configuration,this.#sandbox,this.#spawn,this.#services);
    this.#restarting=true;
    let finish!:()=>void;
    this.#restartFinished=new Promise<void>(resolve=>{ finish=resolve; });
    try {
      for (const key of this.#starting.keys()) this.cancel(key);
      for (const abort of this.#delivering.values()) abort.abort(restartPending);
      const active=[...this.#active.values()];
      for (const work of active) {
        work.reject(Error('APP restarting'));
        work.child.kill('SIGKILL');
      }
      const named=[...this.#persistent.values()];
      await Promise.allSettled(named.map(worker=>worker.starting));
      for (const {running} of named) running?.child.kill('SIGKILL');
      await Promise.all([...active.map(work=>work.done),...Array.from(this.#starting.values(),work=>work.done),...named.map(worker=>worker.done)]);
      if (this.#closing) throw Error('APP stopped');
      this.#configuration=configuration;
      this.#methods=updated.#methods;
      this.#namedMethods=updated.#namedMethods;
      this.#persistent=updated.#persistent;
      this.#events=updated.#events;
      this.#slots=updated.#slots;
      this.#revalidateQueue();
      await this.resume();
      return {};
    } finally {
      this.#restarting=false;
      this.#restartFinished=undefined;
      setImmediate(()=>{ finish(); this.#pump(); });
    }
  }

  #revalidateQueue() {
    const queued=this.#queued.splice(0);
    for (const work of queued) {
      const {method,streamMode}=work.input;
      if (!method) { this.#queued.push(work); continue; }
      try {
        if (work.deadline<=Date.now()) throw Error('Call timed out before command start');
          this.#validateQueuedCall(work.input);
        const rule=this.#methods.get(method);
        const named=this.#namedMethods.get(method);
        if (rule) this.#queued.push({...work,rule});
        else if (named && !streamMode) void this.#deliver(named,work.input,work.deadline).then(work.resolve,work.reject);
        else throw Error('Queued call no longer has a compatible handler');
      } catch (error) { work.reject(error as Error); }
    }
  }

  #validateQueuedCall(input:Input) {
    const {method,streamMode,data,version}=input;
    const {features}=this.#configuration.settings as {features?:Record<string,InputFeature>};
    const feature=features?.[method!];
    const check=compileSchema(feature?.schema?.input);
    if (!feature || version && feature.version!==version || streamMode && !feature[streamMode] || check && !check(data))
      throw Error('Queued call does not match the applied manifest');
  }

  call(input:Input,deadline:number):Promise<unknown> {
    const named=input.method && this.#namedMethods.get(input.method);
    if (named) return this.#deliver(named,input,deadline);
    const rule=input.method && this.#methods.get(input.method);
    if (!rule) throw Error('Unknown process method');
    if (input.streamMode ? rule.response!=='rpc' : rule.response==='stdio') throw Error('Invalid process method transport');
    return this.#schedule(input.id,rule,input,deadline);
  }

  openPipe(input:Input,deadline:number,geometry?:{rows:number;cols:number}) {
    const rule=input.method && this.#methods.get(input.method);
    if (!rule || rule.response!=='stdio' || !input.streamMode) throw Error('Process method does not support a stream');
    if (this.#pipes.has(input.id)) throw Error('Duplicate pipe');
    const pipe:Pipe={frames:[],bytes:0,...(input.streamMode==='terminal' && {terminal:geometry ?? {rows:24,cols:80}})};
    this.#pipes.set(input.id,pipe);
    void this.#schedule(input.id,rule,input,deadline).catch(()=>{
      pipe.error='APP stream command failed';
      pipe.wake?.();
    });
    return {};
  }

  async readPipe(id:string) {
    const pipe=this.#pipes.get(id);
    if (!pipe || pipe.wake) throw Error('Pipe is unavailable');
    while (!pipe.error && pipe.code===undefined && (!pipe.ready || pipe.announced && !pipe.frames.length)) {
      await new Promise<void>(resolve=>{ pipe.wake=resolve; });
      delete pipe.wake;
    }
    const frames=pipe.frames.splice(0);
    pipe.bytes=0;
    pipe.drain?.();
    if (!pipe.framed) {
      pipe.child?.stdout?.resume();
      pipe.child?.stderr?.resume();
    }
    const started=!!pipe.ready && !pipe.announced;
    pipe.announced=!!pipe.ready;
    return {started,frames,code:pipe.code,error:pipe.error};
  }

  async writePipe(id:string,data?:string) {
    const pipe=this.#pipes.get(id);
    const stdin=pipe?.child?.stdin;
    if (!pipe || !stdin) throw Error('Pipe input is unavailable');
    if (pipe.code!==undefined || pipe.error || stdin.destroyed) return {};
    if (data===undefined && !pipe.framed) stdin.end();
    else {
      if (data!==undefined && data.length>44_000) throw Error('Pipe input frame is too large');
      const bytes=data===undefined ? Buffer.from([4]) : Buffer.from(data,'base64');
      const frame=data===undefined && !pipe.terminal ? packet(3,Buffer.alloc(0)) : packet(1,bytes);
      try { await writeBytes(stdin,pipe.framed ? frame : bytes); }
      catch (error) {
        if (!isClosedPipe(error)) throw error;
      }
    }
    return {};
  }

  async resizePipe(id:string,geometry:{rows:number;cols:number;pixelHeight?:number;pixelWidth?:number}) {
    const pipe=this.#pipes.get(id);
    if (!pipe?.terminal || !pipe.child?.stdin || pipe.code!==undefined || pipe.error) return {};
    const size=encodeTerminalSize(geometry.cols,geometry.rows,geometry.pixelWidth,geometry.pixelHeight);
    await writeBytes(pipe.child.stdin,packet(2,size)).catch(error=>{ if (!isClosedPipe(error)) throw error; });
    return {};
  }

  closePipe(id:string) {
    const pipe=this.#pipes.get(id);
    if (!pipe) return;
    this.#pipes.delete(id);
    pipe.error ??= 'Pipe closed';
    pipe.wake?.();
    pipe.drain?.();
    this.cancel(id);
  }

  event(input:Input) {
    if (!input.event) return;
    for (const {index,rule,matches} of this.#events) {
      if (rule.node!==undefined && input.nodeMatches?.[index]!==true) continue;
      if (matches(input.event,input.data))
        void this.#schedule(input.id+':'+index,rule,input,Infinity).catch(()=>{});
    }
    for (const worker of this.#persistent.values()) {
      const current=worker.running && this.#subscriptions.get(worker.running.id);
      const names=this.#matching(current?.filters ?? worker.subscriptions,input);
      if (names.length) void this.#deliver(worker,input,Infinity,names).catch(()=>{});
    }
    for (const {channel,filters,persistent} of this.#subscriptions.values()) {
      if (persistent) continue;
      const names=this.#matching(filters,input);
      if (names.length) void this.#deliverToChannel(channel,input,names).catch(()=>{});
    }
  }

  state() {
    const active=this.#active.size+[...this.#persistent.values()].filter(worker=>worker.running).length;
    return {active,slots:{busy:this.#active.size+this.#starting.size,limit:this.#slots},
      queue:{pending:this.#queued.length+this.#delivering.size,limit:queueLimit},restarting:this.#restarting};
  }

  respond(id:string,requestId:string,response:{error?:unknown;result?:unknown}) {
    const change=this.#subscriptions.get(id)?.change;
    if (change?.id===requestId) { change.reply(response); return; }
    this.#channels.get(id)?.respond(requestId,response);
  }

  completeCall(id:string,callId:string,value:unknown,error?:string) {
    this.#channels.get(id)?.complete(callId,value,error!==undefined ? Error(error) : undefined);
  }

  #request(id:string,message:{id:string;method:string;params:unknown}) {
    const state=this.#subscriptions.get(id);
    if (!message.method.startsWith('process.subscriptions.')) {
      this.#services?.request(id,message);
      return;
    }
    if (!state) return;
    const respond=(response:object)=>state.channel.respond(message.id,response);
    try {
      if (message.method==='process.subscriptions.get') { respond({result:state.source}); return; }
      if (message.method!=='process.subscriptions.set') throw Error('Unknown process subscription operation');
      if (state.change) throw Error('A subscription change is already in progress');
      const source=(message.params as {subscriptions?:Record<string,Filter>} | null)?.subscriptions;
      if (!source || typeof source!=='object' || Array.isArray(source) || Object.entries(source).length>512)
        throw Error('Invalid named subscriptions');
      for (const [name,filter] of Object.entries(source))
        if (!name || name.length>255 || !filter || typeof filter!=='object' || !Object.hasOwn(filter,'events') ||
            Object.keys(filter).some(key=>key!=='events' && key!=='node')) throw Error('Invalid process subscription');
      const filters=this.#compile(source,'executor',id);
      const selectors=Object.fromEntries(Object.entries(source).filter(([,filter])=>filter.node!==undefined)
        .map(([name,filter])=>[name,filter.node]));
      const requestId=randomUUID();
      state.change={id:requestId,reply:response=>{
        state.change=undefined;
        if (!response.error) Object.assign(state,{source,filters});
        respond(response);
      }};
      this.#services!.request(id,{id:requestId,method:'instance.subscriptions.replace',params:{selectors}});
    } catch (error) { respond({error:{message:(error as Error).message}}); }
  }

  cancel(id:string) {
    this.#delivering.get(id)?.abort(Error('Call cancelled'));
    this.#retrying.get(id)?.abort(Error('Call cancelled'));
    for (const channel of this.#channels.values()) channel.cancel(id,Error('Call cancelled'));
    const index=this.#queued.findIndex(work=>work.key===id);
    if (index!==-1) this.#queued.splice(index,1)[0].reject(Error('Call cancelled'));
    const starting=this.#starting.get(id);
    if (starting) {
      starting.cancelled=Error('Call cancelled');
      starting.reject(starting.cancelled);
    }
    const active=this.#active.get(id);
    if (active) {
      active.reject(Error('Call cancelled'));
      active.child.kill('SIGKILL');
    }
  }

  async close() {
    this.#closing=true;
    for (const id of this.#pipes.keys()) this.closePipe(id);
    for (const work of this.#queued.splice(0)) work.reject(Error('APP stopped'));
    for (const key of this.#starting.keys()) this.cancel(key);
    for (const request of this.#delivering.values()) request.abort(Error('APP stopped'));
    const named=[...this.#persistent.values()];
    await Promise.allSettled(named.map(worker=>worker.starting));
    for (const {running} of named) running?.child.kill('SIGKILL');
    const active=[...this.#active.values()];
    for (const work of active) {
      work.reject(Error('APP stopped'));
      work.child.kill('SIGKILL');
    }
    await Promise.all([...active.map(work=>work.done),...Array.from(this.#starting.values(),work=>work.done),...named.map(worker=>worker.done)]);
  }

  #schedule(key:string,rule:Rule,input:Input,deadline:number) {
    if (this.#closing) return Promise.reject(Error('APP stopped'));
    if (this.#active.size+this.#starting.size>=this.#slots && this.#queued.length+this.#delivering.size>=queueLimit)
      return Promise.reject(Error('APP queue is full'));
    return new Promise<unknown>((resolve,reject)=>{
      this.#queued.push({key,rule,input,deadline,resolve,reject});
      this.#queued.sort((a,b)=>(b.rule.priority ?? 0)-(a.rule.priority ?? 0));
      this.#pump();
    });
  }

  #pump() {
    while (!this.#closing && !this.#restarting && this.#active.size+this.#starting.size<this.#slots && this.#queued.length) {
      const work=this.#queued.shift()!;
      const {key}=work;
      const starting:Starting={executorId:randomUUID(),reject:work.reject,done:Promise.resolve()};
      this.#starting.set(key,starting);
      starting.done=this.#start(work,starting).catch(error=>{
        if (!starting.cancelled) this.#services?.diagnostic?.('Process launch: '+String(error?.message ?? error));
        work.reject(error);
      }).finally(()=>{
        this.#starting.delete(key);
        this.#pump();
      });
    }
  }

  #compile(filters:Record<string,Filter>,kind:string,id:string|number):Subscriptions {
    return Object.entries(filters).map(([name,filter])=>({name,
      ...(filter.node!==undefined && {selector:JSON.stringify([kind,id,name])}),
      matches:compileSubscriptions([{events:filter.events}])[0].matches,
    }));
  }

  #matching(subscriptions:Subscriptions,input:Input) {
    return subscriptions.filter(({selector,matches})=>matches(input.event!,input.data) &&
      (!selector || input.subscriptionMatches?.includes(selector))).map(({name})=>name);
  }

  #record(input:Input,subscriptionIds?:string[]) {
    const {id,from,method,event,data,streamMode}=input;
    return {id,from,method,event,data,streamMode,subscriptionIds};
  }

  async #deliverToChannel(channel:ProcessChannel,input:Input,names:string[]) {
    if (channel.connected) { await channel.send(this.#record(input,names)); return; }
    if (this.#delivering.size+this.#queued.length>=queueLimit) throw Error('APP queue is full');
    const key=randomUUID();
    const abort=new AbortController();
    this.#delivering.set(key,abort);
    const timer=setTimeout(()=>abort.abort(Error('Process delivery timed out')),15_000);
    try { await channel.send(this.#record(input,names),abort.signal); }
    finally { this.#delivering.delete(key); clearTimeout(timer); }
  }

  #wake(worker:Named) {
    if (worker.running) return Promise.resolve(worker.running);
    if (worker.starting) return worker.starting;
    if (this.#closing) return Promise.reject(Error('APP stopped'));
    const input={id:randomUUID(),from:this.#appId};
    const executorId=worker.executorId=randomUUID();
    const starting=this.#launch(executorId,input,worker.config,undefined,Infinity,()=>this.#closing ? Error('APP stopped') : undefined);
    worker.starting=starting;
    void starting.then(running=>{
      worker.running=running;
      const {id,child,release,channel}=running;
      if (channel) this.#subscriptions.set(id,{channel,source:worker.config.subscriptions ?? {},
        filters:worker.subscriptions,persistent:true});
      child.stdout?.resume();
      child.stderr?.on('data',(bytes:Buffer)=>this.#services?.stderr?.(id,bytes));
      child.stdin?.on('error',()=>{});
      child.stdin?.end();
      child.on('error',()=>this.#services?.diagnostic?.('Process launch failed'));
      const lifetime=worker.config.maxLifetimeMs && setTimeout(()=>child.kill('SIGKILL'),worker.config.maxLifetimeMs);
      worker.done=new Promise<void>(resolve=>child.once('close',()=>{
        if (lifetime) clearTimeout(lifetime);
        release();
        worker.running=undefined;
        worker.executorId=undefined;
        worker.done=undefined;
        resolve();
      }));
    },error=>{
      worker.executorId=undefined;
      if (!this.#closing && !this.#restarting) this.#services?.diagnostic?.('Process launch: '+String(error?.message ?? error));
    }).finally(()=>{worker.starting=undefined;});
    return starting;
  }

  async #deliver(worker:Named,input:Input,deadline:number,names?:string[]):Promise<unknown> {
    if (this.#closing) throw Error('APP stopped');
    const key=input.method ? input.id : JSON.stringify([input.id,worker.id]);
    const pending=!worker.running?.channel?.connected;
    if (pending && this.#delivering.size+this.#queued.length>=queueLimit) throw Error('APP queue is full');
    const abort=new AbortController();
    this.#delivering.set(key,abort);
    const delay=deadline-Date.now();
    const timer=setTimeout(()=>abort.abort(Error('Process delivery timed out')),Math.max(1,Number.isFinite(delay) ? delay : 15_000));
    let active:ProcessChannel|undefined;
    let assigned=false;
    const onAbort=()=>active?.cancel(input.id,abort.signal.reason);
    abort.signal.addEventListener('abort',onAbort,{once:true});
    try {
      const running=await this.#wake(worker);
      abort.signal.throwIfAborted();
      active=running.channel!;
      await active.waitForConnection(abort.signal);
      assigned=true;
      const response=input.method ? active.expect(input.id) : undefined;
      response?.catch(()=>{});
      if (input.method) await this.#services?.assign?.(running.id,input.id);
      await active.send(this.#record(input,names),abort.signal);
      this.#delivering.delete(key);
      return await response;
    } catch (error) {
      const restarted=this.#restartFinished;
      if (abort.signal.reason!==restartPending || assigned || !restarted) throw error;
      const retry=new AbortController();
      this.#retrying.set(key,retry);
      return restarted.then(()=>{
        this.#retrying.delete(key);
        retry.signal.throwIfAborted();
        if (deadline<=Date.now()) throw Error('Call timed out before delivery');
        if (input.method) { this.#validateQueuedCall(input); return this.call(input,deadline); }
        const receiver=this.#persistent.get(worker.id);
        if (receiver) return this.#deliver(receiver,input,deadline,names);
      });
    } finally {
      active?.cancel(input.id,Error('Process delivery closed'));
      this.#delivering.delete(key);
      clearTimeout(timer);
    }
  }

  async #launch(id:string,input:Input,run:Persistent,stdin:unknown,deadline:number,cancelled:()=>Error|undefined,
      terminal?:Pipe['terminal'],temporary=false,bridgePipe=false):
      Promise<Running & {body:string;terminalLaunch?:Buffer}> {
    const {settings,options,directory}=this.#configuration;
    const parameters={id:input.id,caller:input.from,from:input.from,
      ...(input.method ? {method:input.method,input:input.data} : {event:input.event,data:input.data})};
    const expand=patternResolver({configuration:settings,options,parameters});
    const cwd=run.cwd ?? settings.cwd ?? directory;
    if (!cwd || !directory && !posix.isAbsolute(cwd)) throw Error('Process requires an absolute working directory');
    const command=expand(run.command);
    const args=(run.args ?? []).map(expand);
    const env=Object.fromEntries(Object.entries(run.env ?? {}).map(([name,value])=>[name,expand(value)]));
    const body=stdin===undefined ? '' : (Array.isArray(stdin) ? stdin : [stdin]).map(expand).join('');
    if (!command || [command,...args,...Object.values(env)].some(value=>value.includes('\0')) ||
        Buffer.byteLength(body)>maxOutput) throw Error('Invalid command or input exceeds 1 MiB');
    const directoryPath=posix.isAbsolute(cwd) ? cwd : posix.resolve(directory!,cwd);
    const job:Assignment<ProcessSettings>={...input,data:input.data,id,appId:this.#appId,sandbox:this.#sandbox,
      settings:{cwd:directoryPath,command,args,env}};
    let terminalLaunch:Buffer|undefined;
    if (terminal || bridgePipe) {
      const launch=Buffer.from(JSON.stringify({argv:[command,...args],env:{},tty:!!terminal,splitStderr:!!terminal}));
      if (launch.length>65_536) throw Error('Terminal command is too long');
      const header=Buffer.alloc(8);
      header.writeUInt32BE(launch.length);
      encodeTerminalSize(terminal?.cols ?? 80,terminal?.rows ?? 24).copy(header,4);
      terminalLaunch=Buffer.concat([header,launch]);
      job.settings={...job.settings,command:'/usr/bin/python3',args:['-I','-c',terminalBridge]};
    }
    let channel:ProcessChannel|undefined;
    let leased=false;
    const release=()=>{
      this.#channels.delete(id);
      this.#subscriptions.delete(id);
      channel?.close();
      if (leased) this.#services!.release(id);
    };
    let child:ChildProcess;
    try {
      if (this.#services) {
        const selectors=temporary && run.subscriptions ? Object.fromEntries(Object.entries(run.subscriptions)
          .filter(([,filter])=>filter.node!==undefined).map(([name,filter])=>[name,filter.node])) : undefined;
        const lease=await this.#services.reserve(id,directoryPath,run.http ? true : undefined,input.method ? input.id : undefined,selectors);
        leased=true;
        const reason=cancelled();
        if (reason) throw reason;
        job.sandbox=lease.sandbox;
        channel=new ProcessChannel(message=>this.#request(id,message));
        job.runtimeMounts=[...(lease.runtimeMounts ?? []),await channel.mount()];
        Object.assign(env,lease.executorEnv,channel.environment);
        this.#channels.set(id,channel);
      }
      const reason=cancelled();
      if (reason) throw reason;
      if (deadline<=Date.now()) throw Error('Call timed out before command start');
      child=this.#spawn(job);
    } catch (error) { release(); throw error; }
    return {id,child,channel,release,body,terminalLaunch};
  }

  async #start(work:Work,starting:Starting) {
    const {key,input,rule,deadline}=work;
    const {run}=rule;
    const pipe=this.#pipes.get(key);
    const {id,child,channel,release,body,terminalLaunch}=await this.#launch(starting.executorId,input,run,rule.input?.stdin,deadline,
      ()=>starting.cancelled,pipe?.terminal,true,!!pipe && !!this.#sandbox);
    this.#starting.delete(key);
    child.stderr?.on('data',(bytes:Buffer)=>this.#services?.stderr?.(id,bytes));
    if (channel) {
      const source=run.subscriptions ?? {};
      this.#subscriptions.set(id,{channel,source,filters:this.#compile(source,'executor',id),persistent:false});
    }
    let terminalDone:Promise<void>|undefined;
    if (pipe) {
      pipe.child=child;
      pipe.framed=!!terminalLaunch;
      const capture=(kind:1|2)=>(chunk:Buffer)=>{
        pipe.frames.push({kind,data:chunk.toString('base64')});
        pipe.bytes+=chunk.length;
        if (!pipe.framed && pipe.bytes>=128*1024) { child.stdout?.pause(); child.stderr?.pause(); }
        pipe.wake?.();
      };
      if (terminalLaunch) {
        child.stderr?.resume();
        terminalDone=(async ()=>{
          for await (const frame of frames(child.stdout!)) {
            if (frame.kind===0) {
              const status=JSON.parse(frame.data.toString());
              if (status.error) {
                this.#services?.diagnostic?.('Process launch failed');
                throw Error('APP stream command failed');
              }
              if (status.started) { pipe.ready=true; pipe.wake?.(); }
              if (Number.isInteger(status.exitCode)) pipe.code=status.exitCode;
            } else if (frame.kind===1 || frame.kind===2) {
              if (frame.kind===2) this.#services?.stderr?.(id,frame.data);
              capture(frame.kind)(frame.data);
              if (pipe.bytes>=128*1024 && !pipe.error) {
                await new Promise<void>(resolve=>{pipe.drain=resolve;});
                delete pipe.drain;
              }
            }
          }
        })().catch(()=>{
          pipe.error ??= 'APP stream command failed';
          pipe.wake?.();
          child.kill('SIGKILL');
        });
      } else {
        pipe.ready=true;
        pipe.wake?.();
        child.stdout?.on('data',capture(1));
        child.stderr?.on('data',capture(2));
      }
    }
    const chunks:Buffer[]=[];
    let length=0;
    let issue:Error|undefined;
    const limit=Math.min(deadline-Date.now(),run.maxLifetimeMs ?? Infinity);
    const timeout=Number.isFinite(limit) ? setTimeout(()=>{
      issue=Error('Process command timed out');
      child.kill('SIGKILL');
    },limit) : undefined;
    const done=new Promise<void>(resolve=>{
      child.once('error',error=>{
        this.#services?.diagnostic?.('Process launch failed');
        issue=error;
      });
      if (!pipe) child.stdout?.on('data',(chunk:Buffer)=>{
        if (!input.method || rule.response==='rpc' || issue) return;
        length+=chunk.length;
        if (length>maxOutput) {
          issue=Error('Process output exceeds 1 MiB');
          child.kill('SIGKILL');
        } else chunks.push(chunk);
      });
      if (!pipe) child.stderr?.resume();
      child.stdin?.on('error',()=>{});
      child.once('close',async code=>{
        await terminalDone;
        clearTimeout(timeout);
        this.#active.delete(key);
        release();
        if (pipe) {
          pipe.code ??= code ?? 1;
          if (issue) pipe.error=issue.message;
          pipe.wake?.();
          work.resolve(undefined);
        } else if (issue || code!==0) work.reject(issue ?? Error('Process exited with status '+code));
        else if (rule.response==='rpc') work.reject(Error('Process exited without replying'));
        else {
          try {
            const text=Buffer.concat(chunks).toString('utf8');
            work.resolve(typeof rule.response==='object' && rule.response.stdout==='json' ? JSON.parse(text) : text);
          } catch { work.reject(Error('Process returned invalid JSON')); }
        }
        resolve();
        this.#pump();
      });
    });
    this.#active.set(key,{...work,executorId:id,child,done});
    if (starting.cancelled) { child.kill('SIGKILL'); return; }
    if (terminalLaunch) void writeBytes(child.stdin!,terminalLaunch).catch(()=>{
      if (pipe) { pipe.error ??= 'APP stream command failed'; pipe.wake?.(); }
      child.kill('SIGKILL');
    });
    if (!pipe) child.stdin?.end(body);
    if (channel) {
      if (rule.response==='rpc') void channel.expect(input.id).then(work.resolve,work.reject);
      if (rule.input?.rpc) {
        void channel.send(this.#record(input)).catch(work.reject);
      }
    }
  }
}

function isClosedPipe(error:unknown) {
  const {code,message}=error as NodeJS.ErrnoException;
  return code==='EPIPE' || code==='ERR_STREAM_DESTROYED' || message==='Channel closed';
}
