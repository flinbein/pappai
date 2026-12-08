import { callerFileView, type FileView } from './file-delegations.ts';
import { checkAppDirectory, runAppShell } from './app-shell.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {pinProfileMcpPolicy} from './sandbox.ts';
import {profileMcpNetworkMethod} from './profile-methods.ts';
import type { EventEmitter } from 'node:events';
import { MethodStream,packet,writeBytes } from './method-stream.ts';
import { prepare } from './manifest.ts';
import { mask as maskSource } from './manifest-sources.ts';
import { matchesName, validNames, validNodes, validatePermissions, type Rule } from './permits.ts';
import { systemContract } from './system-contract/index.ts';
import { isProcessApp, normalizeCallData, type EventGraph, type NodeRecord, type PermissionContext, type Store } from './store.ts';
import { cloneNode } from './node-clone.ts';
import { NodeStopUnconfirmed } from './node-rpc-errors.ts';
import type { ProcessRunner, Assignment, InputRecord } from './runner.ts';

const DAY = 86_400_000;
type Work = InputRecord & { id:string; data:unknown; priority:number; canEvict:boolean };
type Pending = {
  appId:string; version?:string; item:Work; worker?:string; authorize:()=>void;
  stream?:MethodStream; control?:boolean;
  resolve:(value:unknown)=>void; reject:(issue:Error)=>void; timer:NodeJS.Timeout;
};
type Worker = {
  id:string; appId:string; profileId?:string; profileMcpNetwork?:boolean; profileMcpPolicy?:Assignment['profileMcpPolicy']; runnerType:string; persistent:boolean; started:boolean;
  profileChain?:string[]; profileMcpChain?:Assignment['profileMcpChain'];
  instanceId?:string;
  shellCwd?:string; retiring:boolean; profileRevoked?:boolean; stopRequested?:boolean; writing?:string; calls:Set<string>; requests:number; abort:AbortController;
  chatControls?:boolean; chatSender?:string; steering?:string; steerDeclined?:boolean;
  idleTimeoutMs?:number|null; idle?:NodeJS.Timeout; first?:Work; maxRestarts:number;
};
type Config = ReturnType<typeof prepare>;
type InstanceConfiguration={settings:any;options:Record<string,string>|undefined;directory?:string};
type AppInstance = {id:string;runner:string;life:AbortController;ready:boolean;configuring?:Promise<unknown>;
  nodeSelectors?:Rule['node'][]; subscriptionSelectors:[string,Rule['node']][]; rpcMethods:Set<string>;
  configuration:InstanceConfiguration;
  pending?:boolean; updating?:Promise<void>;
  executorSelectors:Map<string,[string,Rule['node']][]>;
  sessionSelectors:Map<string,[string,Rule['node']][]>;security:InstanceSecurity};
type InstanceSecurity = {sandbox:Assignment['sandbox'];profileId?:string;profileAuthId?:string;
  profileMcpChain?:Assignment['profileMcpChain']};
type InstanceCall = {appId:string;method:string;instance:AppInstance;worker?:string;stream?:MethodStream;authorize:()=>void;
  rpc:boolean;
  life:AbortSignal;output?:Feature['output'];
  resolve:(value:unknown)=>void;reject:(error:Error)=>void};
type Feature = Config['features'] extends Map<string, infer T> ? T : never;
type AdvertisedFeature = Pick<Feature,'type'|'version'|'description'|'terminal'|'pipe'|'doc'|'schema'>;
function featureReference(entry:AdvertisedFeature,description=true,doc=true,schema=true) {
  return {
    type: entry.type, version: entry.version,
    ...(entry.terminal && {terminal:true}), ...(entry.pipe && {pipe:true}),
    ...(description && {description: entry.description}),
    ...(doc && entry.doc !== undefined && {doc: entry.doc}),
    ...(schema && entry.schema !== undefined && {schema: entry.schema}),
  };
}
function appReferences(config:Config) {
  return new Map(Array.from(config.features, ([name,feature])=>[name,featureReference(feature)]));
}
type Runner = Pick<EventEmitter,'on'> & Pick<ProcessRunner,'dispatch'|'stop'|'rejectReply'|'deliver'|'respond'|'notify'>;
export type TerminalOrigin = 'browser'|'administrator'|'sandbox'|'executor'|'oauth';
type DeleteWarning = {code:'STOP_UNCONFIRMED';appIds:string[]} | {code:'CLEANUP_PENDING';runner:string};
type UserEventSink = (item:InputRecord,selects?:Store['selects'])=>boolean;
type StagedEvent = {from:string;event:string;data:unknown;view?:EventGraph};
const nodeSnapshot = ({name,type,parentId,status}:NodeRecord)=>({name,type,parentId,status});

export type ControllerHooks = {
  system?:(actor:string,node:NonNullable<ReturnType<Store['get']>>,method:string,data:any,context?:PermissionContext,callerView?:FileView)=>{handled:boolean;result?:any}|undefined;
  userStopped?:()=>void;
  fileCloneManifest?:(node:NodeRecord)=>unknown;
  beforeNodesRemoved?:(ids:string[])=>void;
  nodesRemoved?:(ids:string[],retained:Set<string>)=>void;
  cleanupNodes?:(apps:string[],profiles:string[],defer:boolean)=>Promise<string[]>;
  profileCall?:(actor:string,profileId:string,method:string,data:any,callerWorkerId?:string,signal?:AbortSignal,timeoutMs?:number,callerView?:FileView,context?:PermissionContext,authorize?:()=>void)=>Promise<unknown>;
  profileCliFeatures?:(node?:string)=>Map<string,{type:'method';terminal:true;version:string;description:string;doc?:string;schema?:{input?:unknown}}>;
  profileFeatures?:()=>Map<string,AdvertisedFeature>;
  supportsProfileMcp?:(runner:string)=>boolean;
  workspaceFeatures?:()=>Map<string,{type:string;description:string;version:string;schema?:unknown}>;
  workspaceCall?:(actor:string,method:string,data:unknown,signal?:AbortSignal,timeoutMs?:number)=>Promise<unknown>;
  isCodex?:(name:string)=>boolean;
  manifestChanged?:(appId:string)=>boolean;
  manifestSelection?:(appId:string)=>{selected:{configuration:string;runner:string}|null;applied:{configuration:string;runner:string}|null};
  beforeRestart?:(appId:string)=>void;
  instanceConfiguration?:(appId:string,runner:string)=>InstanceConfiguration;
  desiredInstance?:(appId:string)=>{manifest:any;configuration?:InstanceConfiguration};
  instanceApplied?:(appId:string,manifest:unknown)=>void;
  instanceRequest?:(runner:string,operation:string,data:unknown,signal:AbortSignal|undefined,timeoutMs:number)=>Promise<unknown>;
  diagnosticSecrets?:(id:string)=>string[];
  hasRunnerAppMethod?:(runner:string,method:string,persistent:boolean)=>boolean;
  runnerAppCall?:(runner:string,appId:string,method:string,data:unknown,signal:AbortSignal|undefined,timeoutMs:number,persistent:boolean)=>Promise<unknown>;
  launchSettings?:(id:string,name:string,parameters:{input:unknown;caller:string},method?:string)=>Assignment['settings'];
  executorStart?:(job:Assignment)=>void;
  executorProfileRevoked?:(workerId:string)=>void;
  executorRetire?:(workerId:string,appId:string)=>void;
  executorExit?:(workerId:string,appId:string)=>void;
  callOpened?:(id:string,actor:string,target:string,params:any,callerWorkerId?:string,callerView?:FileView,context?:PermissionContext)=>void;
  executorView?:(id:string)=>FileView|undefined;
  callAssigned?:(id:string,workerId:string)=>void;
  callClosed?:(id:string)=>void;
  unfinished?:(id:string)=>boolean;
  executorRequest?:(workerId:string,appId:string,method:string,params:any,signal:AbortSignal)=>any;
};
const childTypes = new Map<string, 'app' | 'team' | 'user' | 'profile' | 'client' | 'membership'>([
  ['$.children.createMembership','membership'],
  ['$.user.createClient','client'],
  ['$.children.createTeam', 'team'], ['$.children.createUser', 'user'],
  ['$.children.createProfile', 'profile'], ['$.children.createApp', 'app'],
]);

function inputIssue(config: Config, method: string, version: unknown, data: unknown) {
  const feature = config.features.get(method);
  if (feature?.type !== 'method') return 'Method not found';
  if (version !== undefined && version !== feature.version) return 'Method version mismatch';
  if (feature.input && !feature.input(data)) return 'Input does not match schema';
}

// Public named-session aliases take the same fast path as the worker's internal method names.
const chatQueries = new Set(['agent.getHistory','agent.session.getHistory','agent.status.get','agent.context.get','agent.session.context.get','agent.context.compact','agent.context.compaction.get','agent.session.get','agent.session.clear']);

export class Controller {
  store:Store;
  runner:Runner;
  hooks:ControllerHooks;
  private diagnosticSecrets=new Map<string,string[]>();
  private diagnostic(workerId:string,text:string) {
    return this.diagnosticSecrets.get(workerId)?.some(secret=>text.includes(secret))
      ? 'Executor diagnostic contains a masked secret' : text;
  }
  private configs = new Map<string,Config>();
  private readers=new Map<MethodStream,{node:string;executor?:string}>();
  watchStderr(stream:MethodStream,node:string,executor?:string) {
    const status=this.store.get(node)?.status;
    if (status!=='working' && !(status==='stopping' && executor)) throw Error('APP is not working');
    if (executor && this.workers.get(executor)?.appId!==node) throw Error('Executor unavailable');
    const remove=()=>{this.readers.delete(stream);stream.off('cancel',remove);stream.off('finished',remove);};
    stream.accept('Executor stderr');
    stream.endInput(false,true);
    this.readers.set(stream,{node,executor});
    stream.once('cancel',remove);
    stream.once('finished',remove);
  }
  private streams=new Map<MethodStream,{node:string;runner:string}>();
  private browserCalls=new WeakSet<object>();
  browserCall(actor:string,params:any,signal:AbortSignal) {
    if (!params || typeof params!=='object') throw Error('Invalid call');
    this.browserCalls.add(params);
    return this.call(actor,params,signal);
  }
  private streamChecks=new Set<()=>void>();
  watchStream(check:()=>void) {
    this.streamChecks.add(check);
    return ()=>this.streamChecks.delete(check);
  }
  refreshStreams() { for (const check of this.streamChecks) check(); }
  trackStream(stream:MethodStream,node:string,method:string) {
    if (method==='$.app.manifest.template.setup' || method==='$.app.executors.stderr') return;
    const runner=this.store.get(node)?.type==='profile' ? method.split('.')[0] : this.config(node).runnerType;
    this.streams.set(stream,{node,runner});
    const remove=()=>{this.streams.delete(stream);stream.off('cancel',remove);stream.off('finished',remove);};
    stream.once('cancel',remove);stream.once('finished',remove);
  }
  private stopStreams(node?:string,runner?:string) {
    for(const [stream,owner] of this.streams) if ((!node || owner.node===node) && (!runner || owner.runner===runner)) stream.cancel();
  }
  private pending = new Map<string,Pending>();
  private queues = new Map<string,Work[]>();
  private steerDuring = new WeakMap<Work,string>();
  private workers = new Map<string,Worker>();
  private appInstances = new Map<string,AppInstance>();
  private instanceCalls=new Map<string,InstanceCall>();
  private manifestUpdateErrors=new Map<string,string>();
  private runnersDown = new Map<string,string>();
  private runnersRestarting = new Set<string>();
  private restarting = new Set<string>();
  private releasing = new Set<string>();
  private failures = new Map<string,number>();
  private unconfirmed = new Set<string>();
  private userSinks = new Map<string, Set<UserEventSink>>();
  private deleting = new Set<string>();
  private deletingBranches = new Set<string>();
  private executorChanges = new Map<string,()=>void>();
  private closing = false;

  constructor(store:Store,runner:Runner,hooks:ControllerHooks = {}) {
    this.store = store;
    this.runner = runner;
    this.hooks = hooks;
    runner.on('stderr',({id,appId,data})=>{
      if (this.workers.get(id)?.appId!==appId || typeof data!=='string' || data.length>1024*1024) return;
      for (const [stream,reader] of this.readers) {
        if (reader.node!==appId || reader.executor && reader.executor!==id) continue;
        try {
          stream.check();
          if (stream.output.writableLength>1024*1024) {stream.cancel();continue;}
          stream.output.write(packet(1,Buffer.from(data,'base64')));
        } catch {stream.cancel();}
      }
    });
    runner.on('reply', ({id,appId,workerId = id,result,error}) => {
      const call = this.pending.get(id);
      if (!call || call.appId !== appId || call.worker !== workerId) {
        runner.rejectReply(id,'Call closed',workerId);
        return;
      }
      if (call.stream?.accepted) return runner.rejectReply(id,'Stream already accepted',workerId);
      if (error !== undefined) {
        this.finish(id,Error(this.diagnostic(workerId,typeof error === 'string' ? error : String(error?.message ?? 'Executor error'))));
        return;
      }
      if (hooks.unfinished?.(id)) return runner.rejectReply(id,'File upload unfinished',workerId);
      const check = this.config(appId).features.get(call.item.method!)?.output;
      if (check && !check(result)) return runner.rejectReply(id,'Result does not match output schema',workerId);
      this.finish(id,undefined,result);
    });
    runner.on('started', ({id,appId,chatControls}) => {
      const worker = this.workers.get(id);
      if (!worker || worker.appId !== appId) return;
      worker.started = true;
      worker.chatControls = chatControls === true && worker.persistent &&
        (hooks.isCodex?.(worker.runnerType) ?? worker.runnerType === 'codex');
      if (worker.profileId) this.revalidateProfiles();
      if (worker.retiring) return;
      if (!worker.first) { this.next(appId); return; }
      const item = worker.first;
      worker.first = undefined;
      if (!this.admissible(item)) { this.retire(worker,true); return; }
      try {
        if (item.method) this.hooks.callAssigned?.(item.id,id);
        this.runner.deliver(id,item);
        this.next(appId);
      }
      catch (error) { this.exited({id,appId,issue:(error as Error).message,startFailed:true}); }
    });
    runner.on('steered', ({workerId,appId,id,result}) => {
      const worker=this.workers.get(workerId);
      if (!worker || worker.appId!==appId || !worker.steering || worker.steering!==id || typeof result!=='boolean') return;
      if (result) this.removeQueued(appId,id);
      worker.steering=undefined;
      worker.steerDeclined=!result;
      this.next(appId);
      this.armIdle(worker);
    });
    runner.on('written', ({workerId,id,appId}) => {
      const worker = this.workers.get(workerId);
      if (!worker || worker.appId !== appId || worker.writing !== id) return;
      worker.writing = undefined;
      worker.chatSender = undefined;
      if (worker.persistent) this.next(appId);
      this.armIdle(worker);
    });
    runner.on('request', msg => { void this.request(msg); });
    runner.on('instanceExecutor',(name:string,msg:any,reply:(result:unknown,error?:string)=>void)=>{
      try { reply(this.openInstanceExecutor(name,msg)); }
      catch (error) { reply(undefined,(error as Error).message); }
    });
    runner.on('instanceSelectors',(name:string,msg:any,reply:(result:unknown,error?:string)=>void)=>{
      try {
        const {appId,instanceId,session,selectors}=msg;
        const instance=this.appInstances.get(appId);
        if (!instance?.ready || instance.id!==instanceId || instance.runner!==name || typeof session!=='string' ||
            !session || session.length>4096) throw Error('APP instance subscription scope is unavailable');
        this.checkInstanceSecurity(appId,instance);
        if (selectors===null) instance.sessionSelectors.delete(session);
        else instance.sessionSelectors.set(session,this.namedSelectors('session',session,selectors));
        reply({});
      } catch (error) { reply(undefined,(error as Error).message); }
    });
    runner.on('instanceCallAssign',(name:string,msg:any,reply:(result:unknown,error?:string)=>void)=>{
      try {
        this.assignInstanceCall(name,msg.appId,msg.instanceId,msg.workerId,msg.callId);
        reply({});
      } catch (error) { reply(undefined,(error as Error).message); }
    });
    runner.on('appEvent',(name:string,msg:unknown)=>{
      if (!msg || typeof msg!=='object') return;
      const {appId,event,data,instanceId,includeSelf}=msg as {
        appId:unknown;event:string;data:unknown;instanceId?:string;includeSelf?:boolean};
      if (typeof appId!=='string' || typeof event!=='string' || this.store.get(appId)?.type!=='app') return;
      const config=this.config(appId);
      if (config.runnerType!==name) return;
      // Token usage is APP-wide and updated by the runner process outside any one named-session worker.
      const appWideUsageEvent=config.instance && event==='agent.usage.updated' && instanceId===undefined;
      if (config.instance && !appWideUsageEvent) {
        const instance=this.appInstances.get(appId);
        if (!instance?.ready || instance.id!==instanceId || instance.runner!==name) return;
      } else if (!config.instance && config.mode!=='persistent') return;
      const feature=config.features.get(event);
      if (feature?.type!=='event' || feature.data && !feature.data(data) ||
          Buffer.byteLength(JSON.stringify({event,data}))>10*1024) return;
      this.route(appId,event,data,config.instance && !includeSelf ? ['!.',true] : undefined);
    });
    runner.on('exit', msg => this.exited(msg));
    runner.on('restarting', (name:string) => {
      this.runnersRestarting.add(name);
      this.stopStreams(undefined,name);
      for (const worker of this.workers.values()) if (worker.runnerType === name) this.retire(worker,false);
    });
    runner.on('lost', (issue:string, name?:string) => {
      if (this.closing) return;
      this.runnersDown.set(name ?? '*',String(issue));
      this.stopStreams(undefined,name);
      const ids = new Set<string>();
      for (const app of store.workingApps()) if (!name || this.config(app.id).runnerType === name) ids.add(app.id);
      for (const worker of [...this.workers.values()]) if (!name || worker.runnerType === name) {
        ids.add(worker.appId);
        if (this.executorChanges.has(worker.appId)) this.unconfirmed.add(worker.appId);
        this.release(worker,String(issue));
      }
      for (const id of ids) {
        const app = store.get(id);
        if (!app) continue;
        if (!name || app.status === 'stopping' || this.config(id).runnerType === name)
          this.failApp(id,String(issue));
        else this.next(id);
      }
    });
  }
  private config(id:string) {
    let config = this.configs.get(id);
    if (!config) {
      config = prepare(this.store.get(id)?.manifest);
      this.configs.set(id,config);
    }
    return config;
  }
  shutdown() {
    this.closing = true;
    for (const instance of this.appInstances.values()) instance.life.abort();
    this.appInstances.clear();
    for (const stream of this.readers.keys()) stream.cancel();
    this.stopStreams();
    for (const id of this.pending.keys()) this.finish(id,Error('Controller shutting down'));
    this.queues.clear();
    for (const worker of this.workers.values()) this.retire(worker,false);
  }
  connectUser(id:string,receive:UserEventSink) {
    const sinks = this.userSinks.get(id) ?? new Set();
    this.userSinks.set(id,sinks);
    sinks.add(receive);
    return ()=>{
      sinks.delete(receive);
      if (!sinks.size) this.userSinks.delete(id);
    };
  }
  private instances(appId:string) {
    return [...this.workers.values()].filter(worker=>worker.appId === appId);
  }
  isPersistentRunning(appId:string) { return this.appInstances.has(appId) || this.instances(appId).some(w=>w.persistent); }
  isCurrentExecutor(appId:string,id:string) {
    const w = this.workers.get(id);
    return w?.appId === appId && w.started && !w.retiring && this.store.get(appId)?.status === 'working';
  }
  async runnerRestarted(name:string) {
    this.runnersDown.delete(name);
    this.runnersRestarting.delete(name);
    for (const w of [...this.workers.values()]) if (w.runnerType === name && w.retiring) {
      this.release(w,'Runner restarted');
      if (this.store.get(w.appId)?.status === 'working' && this.config(w.appId).runnerType !== name)
        this.next(w.appId);
    }
    for (const app of this.store.workingApps()) if (this.config(app.id).runnerType === name) {
      if (this.config(app.id).instance) {
        const previous=this.appInstances.get(app.id);
        if (previous?.runner===name) {
          previous.life.abort();
          this.appInstances.delete(app.id);
        }
        try {
          await this.startInstance(app,this.config(app.id),undefined,previous?.configuration);
          const current=this.appInstances.get(app.id);
          if (current) current.pending=previous?.pending;
        } catch (error) {
          this.failApp(app.id,(error as Error).message);
          continue;
        }
      }
      this.emitSystem(app.id,'$.app.restarted',{});
      this.next(app.id);
    }
  }
  private armIdle(worker:Worker) {
    clearTimeout(worker.idle);
    if (this.closing || !worker.persistent || worker.retiring || worker.writing || worker.calls.size || worker.requests ||
      !worker.idleTimeoutMs || this.queues.get(worker.appId)?.length) return;
    worker.idle = setTimeout(()=>this.retire(worker,true),worker.idleTimeoutMs);
    worker.idle.unref();
  }
  private finish(id:string,error?:Error,result?:unknown) {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    this.removeQueued(call.appId,id);
    const worker = call.worker && this.workers.get(call.worker);
    if (worker) { worker.calls.delete(id); this.armIdle(worker); }
    this.hooks.callClosed?.(id);
    if (error) call.reject(error); else call.resolve(result);
  }
  private removeQueued(appId:string,id:string) {
    const queue=this.queues.get(appId);
    if (!queue) return;
    const index=queue.findIndex(item=>item.id===id);
    if (index>=0) queue.splice(index,1);
    if (!queue.length) this.queues.delete(appId);
  }
  private clearQueue(id:string,issue:string) {
    const queue = this.queues.get(id) ?? [];
    this.queues.delete(id);
    for (const item of queue) {
      this.finish(item.id,Error(issue));
    }
  }
  private status(id:string,status:'working'|'stopping'|'stopped'|'error',issue?:string) {
    const previous = this.store.get(id);
    const previousStatus = previous?.status;
    const membership = previous?.type==='membership' && status!==previousStatus ? this.membershipState() : undefined;
    if (status!=='working') {
      for (const [stream,reader] of this.readers) {
        if (reader.node===id && (!reader.executor || status!=='stopping')) stream.finish(0);
      }
      this.stopStreams(id);
    }
    this.store.setStatus(id,status,issue);
    this.refreshStreams();
    if (previousStatus !== status) this.emitSystem(id,'$.lifecycle.statusChanged',{previousStatus,status});
    if (issue && issue !== previous?.lastIssue) this.emitSystem(id,'$.app.lastIssueChanged',{});
    if (membership) {
      this.emitMembershipChanges(membership);
      this.revalidateProfiles(false,true);
      this.invalidatePermissions(previous!.targetId!);
    }
  }
  private failApp(id:string,issue:string) {
    void this.stopInstance(id).catch(()=>{});
    this.restarting.delete(id);
    this.clearQueue(id,issue);
    const status = this.store.get(id)?.status;
    if (status === 'working' || status === 'stopping') this.status(id,'error',issue);
    for (const worker of this.instances(id)) if (worker.first && !worker.retiring) {
      this.finish(worker.first.id,Error(issue));
      this.retire(worker,true);
    }
  }

  private instanceSelectors(configuration:InstanceConfiguration,runner:string) {
    const nodeSelectors=configuration.settings.triggers?.map((rule:any)=>rule.node);
    const subscriptionSelectors=Object.entries<any>(configuration.settings.subscriptions ?? {}).map(
      ([id,rule]):[string,Rule['node']]=>[id,rule.node]);
    const rpcMethods=new Set<string>();
    if (runner==='process') {
      for (const [id,worker] of Object.entries<any>(configuration.settings.persistent ?? {}))
        for (const [name,filter] of Object.entries<any>(worker.subscriptions ?? {}))
          subscriptionSelectors.push([JSON.stringify(['persistent',id,name]),filter.node]);
      for (const worker of Object.values<any>(configuration.settings.persistent ?? {}))
        for (const method of worker.methods ?? []) rpcMethods.add(method);
      for (const trigger of configuration.settings.triggers ?? [])
        if (trigger.method && trigger.response==='rpc') rpcMethods.add(trigger.method);
    }
    return {nodeSelectors,subscriptionSelectors,rpcMethods};
  }

  private async startInstance(node:NodeRecord,config:Config,replacement?:{configuration:InstanceConfiguration;manifest:any},
      restored?:InstanceConfiguration) {
    if (!this.hooks.instanceRequest || !this.hooks.instanceConfiguration) throw Error('APP instances are unavailable');
    if (this.appInstances.has(node.id)) throw Error('APP instance is already starting');
    const previous=this.config(node.id);
    const configuration=replacement?.configuration ?? restored ?? this.hooks.instanceConfiguration(node.id,config.runnerType);
    const life=new AbortController();
    const security=this.instanceSecurity(node,config.runnerType);
    const instance:AppInstance={id:randomUUID(),runner:config.runnerType,life,ready:false,configuration,
      ...this.instanceSelectors(configuration,config.runnerType),executorSelectors:new Map(),sessionSelectors:new Map(),security};
    this.appInstances.set(node.id,instance);
    try {
      instance.configuring=this.hooks.instanceRequest(instance.runner,'configure',{
        appId:node.id,instanceId:instance.id,configuration,...security,
      },undefined,15_000);
      const result=await instance.configuring as {resume?:boolean} | undefined;
      life.signal.throwIfAborted();
      this.checkInstanceSecurity(node.id,instance);
      if (this.config(node.id)!==previous) throw Error('APP configuration changed during startup');
      instance.ready=true;
      if (result?.resume) await this.hooks.instanceRequest(instance.runner,'resume',{appId:node.id},life.signal,5000);
      if (replacement) {
        this.applyManifest(node.id,replacement.manifest);
        this.hooks.instanceApplied?.(node.id,replacement.manifest);
      }
      this.status(node.id,'working');
      return {};
    } catch (error) {
      if (this.appInstances.get(node.id)===instance) await this.stopInstance(node.id).catch(()=>{});
      throw error;
    }
  }

  private async restartInstance(node:NodeRecord,instance:AppInstance) {
    if (this.restarting.has(node.id)) return {};
    let sameRunner=true;
    this.restarting.add(node.id);
    try {
      await instance.updating;
      const desired=this.hooks.desiredInstance?.(node.id);
      if (!desired?.configuration || !this.hooks.instanceRequest) throw Error('Select an APP instance configuration');
      const prepared=prepare(desired.manifest);
      sameRunner=prepared.runnerType===instance.runner;
      if (sameRunner) {
        await this.hooks.instanceRequest(instance.runner,'restart',{appId:node.id,configuration:desired.configuration},
          instance.life.signal,15_000);
        Object.assign(instance,this.instanceSelectors(desired.configuration,instance.runner));
        instance.configuration=desired.configuration;
        this.applyManifest(node.id,desired.manifest);
        this.hooks.instanceApplied?.(node.id,desired.manifest);
        instance.pending=false;
      } else {
        await this.stopInstance(node.id,true);
        await this.startInstance(node,prepared,{configuration:desired.configuration,manifest:desired.manifest});
      }
      this.completeRestart(node.id);
      return {};
    } catch (error) {
      this.manifestUpdateErrors.set(node.id,(error as Error).message);
      if (!sameRunner && !this.appInstances.has(node.id)) this.failApp(node.id,(error as Error).message);
      throw error;
    } finally { this.restarting.delete(node.id); }
  }

  refreshInstance(id:string) {
    const instance=this.appInstances.get(id);
    if (!instance?.ready || this.restarting.has(id) || !this.hooks.instanceRequest) return;
    const previous=instance.updating;
    const update=Promise.resolve(previous).then(async ()=>{
      if (this.appInstances.get(id)!==instance || this.restarting.has(id)) return;
      const desired=this.hooks.desiredInstance?.(id);
      if (!desired?.configuration || desired.manifest.run.type!==instance.runner) return;
      const reply=await this.hooks.instanceRequest!(instance.runner,'update',{appId:id,configuration:desired.configuration},
        instance.life.signal,5000) as {configuration:InstanceConfiguration};
      if (this.appInstances.get(id)!==instance) return;
      const applied=this.store.get(id)!.manifest as any;
      let complete=false;
      try {
        complete=isDeepStrictEqual(JSON.parse(JSON.stringify(reply.configuration)),JSON.parse(JSON.stringify(desired.configuration)));
      } catch { /* Invalid runner output is handled as an incomplete configuration. */ }
      let manifest=desired.manifest;
      if (!complete) {
        const {settings}=reply.configuration;
        const features=Object.fromEntries(Object.entries(applied.run.settings.features)
          .filter(([name])=>!Object.hasOwn(applied.template.settings.features ?? {},name)));
        manifest={...desired.manifest,configuration:applied.configuration,
          template:{...applied.template,settings},
          run:{...desired.manifest.run,settings:{features:{...features,...settings.features}}}};
      }
      instance.pending=!complete;
      Object.assign(instance,this.instanceSelectors(reply.configuration,instance.runner));
      instance.configuration=reply.configuration;
      if (!isDeepStrictEqual(applied,manifest)) this.applyManifest(id,manifest);
      if (complete) this.hooks.instanceApplied?.(id,manifest);
      this.manifestUpdateErrors.delete(id);
    }).catch(error=>{
      if (this.appInstances.get(id)===instance) this.manifestUpdateErrors.set(id,(error as Error).message);
    });
    instance.updating=update;
    void update.finally(()=>{ if (instance.updating===update) instance.updating=undefined; });
  }

  async restoreAppInstances() {
    await Promise.all(this.store.workingApps().map(async node=>{
      if (this.appInstances.has(node.id) || !this.config(node.id).instance) return;
      try { await this.startInstance(node,this.config(node.id)); }
      catch (error) { this.failApp(node.id,(error as Error).message); }
    }));
  }

  private openInstanceExecutor(runner:string,msg:any) {
    const {appId,instanceId,id,cwd,http,callId,selectors}=msg;
    const instance=this.appInstances.get(appId);
    if (!instance?.ready || instance.runner!==runner || instance.id!==instanceId ||
        typeof id!=='string' || !/^[a-f0-9-]{36}$/i.test(id) || this.workers.has(id) ||
        typeof cwd!=='string' || !cwd.startsWith('/') || cwd.includes('\0'))
      throw Error('APP instance cannot open this executor');
    this.checkInstanceSecurity(appId,instance);
    if (cwd!=='/' && !this.store.allowsFile(appId,cwd)) throw Error('APP working directory is unavailable');
    if (process.platform==='linux') checkAppDirectory(appId,cwd);
    const {profileId,profileMcpChain}=instance.security;
    const worker:Worker={id,appId,runnerType:runner,instanceId,profileId,profileMcpChain,
      profileChain:profileMcpChain?.map(entry=>entry.id),persistent:false,started:true,shellCwd:cwd,
      retiring:false,calls:new Set(),requests:0,abort:new AbortController(),maxRestarts:0};
    if (http!==undefined && (runner!=='process' || http!==true)) throw Error('Invalid APP HTTP executor');
    const job:Assignment={...instance.security,id,appId,runnerType:runner,from:appId,data:null,settings:{cwd},
      ...(http && {mode:'persistent'})};
    this.workers.set(id,worker);
    try {
      this.hooks.executorStart?.(job);
      if (callId!==undefined) this.assignInstanceCall(runner,appId,instanceId,id,callId);
      if (selectors!==undefined) instance.executorSelectors.set(id,this.namedSelectors('executor',id,selectors));
    }
    catch (error) { this.release(worker,'Executor setup failed'); throw error; }
    return {sandbox:job.sandbox,runtimeMounts:job.runtimeMounts,executorEnv:job.settings.env};
  }

  private assignInstanceCall(runner:string,appId:string,instanceId:string,workerId:string,callId:string) {
    const call=this.instanceCalls.get(callId);
    const worker=this.workers.get(workerId);
    if (!call || call.appId!==appId || call.instance.id!==instanceId || call.instance.runner!==runner ||
        call.instance!==this.appInstances.get(appId) || worker?.appId!==appId || worker.instanceId!==instanceId ||
        call.worker && call.worker!==workerId || worker.retiring)
      throw Error('APP call is unavailable for this executor');
    call.life.throwIfAborted();
    call.authorize();
    if (!call.worker) {
      call.output=this.config(appId).features.get(call.method)?.output;
      call.rpc=call.instance.rpcMethods.has(call.method);
    }
    call.worker=workerId;
    this.hooks.callAssigned?.(callId,workerId);
  }

  private instanceSecurity(node:NodeRecord,runner:string):InstanceSecurity {
    const sandbox=this.store.sandbox(node.id);
    const profile=this.store.profileFor(node);
    if (!profile) return {sandbox};
    const chain=this.store.profileChain(profile.id,runner);
    return {sandbox,profileId:profile.id,profileAuthId:chain.at(-1),
      profileMcpChain:chain.map(id=>({id,policy:this.store.profileMcpPolicy(id,node.id)}))};
  }

  private checkInstanceSecurity(appId:string,instance:AppInstance) {
    const node=this.store.get(appId);
    if (!node || !isDeepStrictEqual(instance.security,this.instanceSecurity(node,instance.runner)))
      throw Error('APP execution permissions changed');
  }

  private async stopInstance(appId:string,discardPending=false) {
    const instance=this.appInstances.get(appId);
    if (!instance) return;
    this.appInstances.delete(appId);
    instance.life.abort();
    if (!instance.ready) await instance.configuring?.catch(()=>{});
    await this.hooks.instanceRequest?.(instance.runner,'stop',{appId,discardPending},undefined,15_000);
  }
  manifestFailed(id:string,issue:string) {
    if (this.appInstances.get(id)?.ready) {
      this.manifestUpdateErrors.set(id,issue);
      this.emitSystem(id,'$.app.manifest.sourceChanged',{},id);
      return;
    }
    if (this.store.get(id)?.status !== 'working') {
      const app = this.store.get(id);
      if (app) this.status(id,app.status,issue);
      return;
    }
    this.failApp(id,issue);
    for (const worker of this.instances(id)) this.retire(worker,true);
  }
  private retire(worker:Worker,stop:boolean) {
    if (!worker.retiring) {
      worker.retiring = true;
      clearTimeout(worker.idle);
      this.hooks.executorRetire?.(worker.id,worker.appId);
    }
    if (stop && !worker.stopRequested) {
      worker.stopRequested=true;
      try { this.runner.stop(worker.id); }
      catch (error) { this.exited({id:worker.id,appId:worker.appId,stopFailed:true,issue:(error as Error).message}); }
    }
  }
  private revalidateProfiles(refresh=true,stopIneligible=false) {
    if (refresh) this.refreshStreams();
    for (const [id,instance] of this.appInstances) {
      try { this.checkInstanceSecurity(id,instance); }
      catch { this.failApp(id,'APP execution permissions changed'); }
    }
    if (stopIneligible) for (const app of this.store.workingApps()) {
      if (!app.profile || isProcessApp(app)) continue;
      try { this.store.profileFor(app); }
      catch { this.failApp(app.id,'Profile does not permit this APP'); }
    }
    for (const worker of [...this.workers.values()]) {
      const app=this.store.get(worker.appId);
      if (!app || isProcessApp(app) || (!app.profile && !worker.profileId)) continue;
      const changed=(app.profile ?? undefined)!==worker.profileId;
      let denied=false;
      try {
        this.store.profileFor(app);
        const sameNetwork=worker.profileMcpNetwork===undefined ||
          worker.profileMcpNetwork===this.store.profileMcpNetwork(app,this.store.sandbox(app.id)?.network ?? true);
        const samePolicy=!worker.profileMcpPolicy || isDeepStrictEqual(worker.profileMcpPolicy,
          this.store.profileMcpPolicy(worker.profileId!,app.id));
        const sameChain=!worker.profileChain || isDeepStrictEqual(worker.profileChain,this.store.profileChain(worker.profileId!,worker.runnerType));
        const sameInheritedPolicies=!worker.profileMcpChain || isDeepStrictEqual(worker.profileMcpChain,
          worker.profileMcpChain.map(({id})=>({id,policy:this.store.profileMcpPolicy(id,app.id)})));
        if (!changed && sameNetwork && samePolicy && sameChain && sameInheritedPolicies) continue;
      } catch { denied=true; }
      if (!worker.profileRevoked) {
        worker.profileRevoked=true;
        this.hooks.executorProfileRevoked?.(worker.id);
      }
      this.retire(worker,true);
      if (!changed && denied && worker.persistent) this.failApp(app.id,'Profile does not permit this APP');
    }
  }
  private release(worker:Worker,issue:string) {
    for (const [stream,reader] of this.readers) if (reader.executor===worker.id) stream.finish(0);
    this.workers.delete(worker.id);
    this.appInstances.get(worker.appId)?.executorSelectors.delete(worker.id);
    if (this.executorChanges.has(worker.appId)) queueMicrotask(()=>this.executorChanges.get(worker.appId)?.());
    // A disconnected worker may already have submitted this input to Codex.
    if (worker.steering) this.removeQueued(worker.appId,worker.steering);
    worker.abort.abort();
    clearTimeout(worker.idle);
    for (const id of worker.calls) this.finish(id,Error(issue));
    this.diagnosticSecrets.delete(worker.id);
    this.hooks.executorExit?.(worker.id,worker.appId);
  }
  private exited(message:{id:string;appId:string;issue?:string;startFailed?:boolean;stopFailed?:boolean;permanent?:boolean}) {
    const {appId} = message;
    const alreadyReleasing = this.releasing.has(appId);
    this.releasing.add(appId);
    try { this.handleExit(message); }
    finally {
      if (!alreadyReleasing) {
        this.releasing.delete(appId);
        this.next(appId);
      }
    }
  }
  private handleExit({id,appId,issue,startFailed,stopFailed,permanent}:any) {
    const worker = this.workers.get(id);
    if (!worker || worker.appId !== appId) return;
    const reason = (issue && this.diagnostic(id,String(issue))) ?? (worker.calls.size ? 'Executor exited without a reply' : undefined);
    this.release(worker,reason ?? 'Executor exited');
    if (this.closing) return;
    const app = this.store.get(appId);
    if (!app) return;
    if (stopFailed) { this.unconfirmed.add(appId); this.failApp(appId,reason ?? 'Executor stop failed'); return; }
    if (worker.instanceId) return;
    if (app.status === 'stopping') {
      if (!this.instances(appId).length) this.status(appId,'stopped');
      return;
    }
    if (app.status !== 'working') return;
    if (this.restarting.has(appId) && !this.isPersistentRunning(appId)) this.completeRestart(appId);
    else if (!worker.retiring && reason) {
      this.status(appId,'working',reason);
      if (startFailed && (!worker.persistent || permanent)) { this.failApp(appId,reason); return; }
      if (worker.persistent) {
        const previous = this.failures.get(appId) ?? 0;
        this.failures.set(appId,previous + 1);
        if (previous >= worker.maxRestarts) { this.failApp(appId,reason); return; }
        this.emitSystem(appId,'$.app.executors.failed',{},appId);
      }
    }
    if (!reason && worker.persistent) this.failures.delete(appId);
    this.next(appId);
  }
  private completeRestart(appId:string) {
    this.restarting.delete(appId);
    this.emitSystem(appId,'$.app.restarted',{});
    this.next(appId);
  }
  private enqueue(appId:string,item:Work,dispatch=true) {
    const queue = this.queues.get(appId) ?? [];
    if (queue.length >= 100) {
      if (!item.canEvict) return false;
      const steering = this.instances(appId).find(worker=>worker.steering)?.steering;
      const last = queue.findLast(other=>other.id !== steering);
      if (!last || last.priority > item.priority) return false;
      const [dropped] = queue.splice(queue.findIndex(other=>other.id !== steering && other.priority === last.priority),1);
      this.finish(dropped.id,Error('Call evicted from queue'));
    }
    const offset = queue.findIndex(other=>other.priority < item.priority);
    queue.splice(offset < 0 ? queue.length : offset,0,item);
    this.queues.set(appId,queue);
    if (dispatch) this.next(appId);
    return true;
  }
  private assignCall(id:string,worker:Worker) {
    const pending=this.pending.get(id);
    if (!pending) return;
    worker.calls.add(id);
    pending.worker=worker.id;
    clearTimeout(worker.idle);
    if (worker.first?.id!==id) this.hooks.callAssigned?.(id,worker.id);
  }
  private deliverControl(worker:Worker,item:Work) {
    const call=this.pending.get(item.id);
    if (!call || !this.admissible(item)) return;
    call.control=true;
    try {
      this.assignCall(item.id,worker);
      const {id,method,from,data}=item;
      this.runner.notify(worker.id,method==='agent.interrupt' ? {interrupt:id} : {chat:{id,method,from,data}});
    } catch (error) { this.finish(item.id,error as Error); }
  }
  private admissible(item:Work) {
    if (!item.method) return true;
    const call=this.pending.get(item.id);
    if (!call) return false;
    try { call.authorize(); return true; }
    catch (error) { this.finish(item.id,error as Error); return false; }
  }
  private next(appId:string) {
    const queue = this.queues.get(appId);
    if (this.closing || !queue?.length || this.restarting.has(appId) || this.releasing.has(appId) ||
      this.runnersDown.has('*') || this.store.get(appId)?.status !== 'working') return;
    const config = this.config(appId);
    if (this.runnersRestarting.has(config.runnerType) || this.runnersDown.has(config.runnerType)) return;
    const current = this.instances(appId);
    const existing = current.find(w=>w.persistent);
    if (existing && (existing.retiring || config.mode !== 'persistent')) return;
    if (existing?.chatControls && existing.writing) {
      // Calls made during worker startup can read the snapshot as soon as the thread is ready.
      for (const item of [...queue]) {
        if (!item.method || !chatQueries.has(item.method)) continue;
        queue.splice(queue.indexOf(item),1);
        if (existing.calls.size>=100) this.finish(item.id,Error('Too many pending calls'));
        else this.deliverControl(existing,item);
      }
      if (!queue.length) { this.queues.delete(appId); return; }
    }
    if (existing?.steering) return;
    if (existing?.writing) {
      if (existing.chatControls && existing.chatSender && !existing.steerDeclined) {
        const steer=queue.find(item=>this.steerDuring.get(item)===existing.writing);
        if (steer) {
          existing.steering=steer.id;
          try { this.runner.notify(existing.id,{steer,expectedWorkId:existing.writing}); }
          catch { existing.steering=undefined; existing.steerDeclined=true; }
        }
      }
      return;
    }
    if (!existing && current.length >= config.poolSize) return;
    const app=this.store.get(appId)!;
    let profileId:string|undefined;
    if (app.profile) {
      try { profileId=this.store.profileFor(app)?.id; }
      catch (err) { this.failApp(appId,(err as Error).message); return; }
    }
    const item = queue.shift()!;
    if (!queue.length) this.queues.delete(appId);
    if (!this.admissible(item)) { this.next(appId); return; }
    const worker:Worker = existing ?? {
      id:item.id,appId,profileId,runnerType:config.runnerType,persistent:config.mode === 'persistent',started:false,
      retiring:false,calls:new Set(),requests:0,abort:new AbortController(),idleTimeoutMs:config.idleTimeoutMs,
      maxRestarts:config.maxRestarts ?? 0,first:config.runnerType === 'process' || app.profile ? item : undefined,
    };
    this.workers.set(worker.id,worker);
    worker.writing = item.id;
    worker.chatSender = item.event==='$.session.message' ? (item.data as any)?.sender : undefined;
    worker.steerDeclined = false;
    clearTimeout(worker.idle);
    try {
      this.assignCall(item.id,worker);
      if (existing) this.runner.deliver(worker.id,item);
      else {
        const {priority,canEvict,...input} = item;
        const job:Assignment = {...input,appId,...(worker.profileId && {profileId:worker.profileId}),runnerType:config.runnerType,mode:config.mode,
          holdFirst:!!worker.first,settings:{...config.settings,...(config.settings.env && {env:{...config.settings.env}})},
          sandbox:this.store.sandbox(appId),maxLifetimeMs:config.maxLifetimeMs};
        if (this.hooks.launchSettings)
          job.settings=this.hooks.launchSettings(appId,config.runnerType,{input:item.data,caller:item.from},item.method);
        if (this.hooks.isCodex?.(config.runnerType)) {
          const handler=item.method ? (job.settings.methods as any)?.[item.method] : job.settings.events as any;
          const cwd=handler?.cwd ?? job.settings.cwd;
          if (typeof cwd==='string') {
            if (cwd!=='/' && !this.store.allowsFile(appId,cwd)) throw Error('APP working directory is unavailable');
            if (process.platform==='linux') checkAppDirectory(appId,cwd);
            worker.shellCwd=cwd;
          }
        }
        const secrets=this.hooks.diagnosticSecrets?.(appId);
        if (secrets?.length) {
          this.diagnosticSecrets.set(worker.id,secrets);
          job.sensitiveSettings=true;
        }
        if (worker.profileId) {
          if (this.hooks.isCodex?.(worker.runnerType)) {
            worker.profileChain=this.store.profileChain(worker.profileId,worker.runnerType);
            job.profileAuthId=worker.profileChain.at(-1);
          }
          job.profileMcpNetwork=this.store.profileMcpNetwork(app,job.sandbox?.network ?? true);
          const mcp=job.settings.mcp;
          if (mcp && typeof mcp==='object' && 'profile' in mcp && Array.isArray(mcp.profile) && mcp.profile.length) {
            worker.profileMcpNetwork=job.profileMcpNetwork;
            // Older runners use the selection directly. Keep their input bounded, including when registered under an alias.
            if (this.hooks.supportsProfileMcp?.(worker.runnerType)) {
              job.profileMcpPolicy=worker.profileMcpPolicy=this.store.profileMcpPolicy(worker.profileId,app.id);
              if (worker.profileChain && worker.profileChain.length>1) {
                job.profileMcpChain=worker.profileMcpChain=worker.profileChain.map(id=>({id,policy:this.store.profileMcpPolicy(id,app.id)}));
              }
            } else if (!job.profileMcpNetwork) job.settings.mcp={...mcp,profile:[]};
          }
        }
        this.hooks.executorStart?.(job);
        this.runner.dispatch(job);
      }
    } catch (error) {
      this.exited({id:worker.id,appId,issue:(error as Error).message,startFailed:!existing});
    }
    if (!worker.persistent && queue.length && this.store.get(appId)?.status === 'working') this.next(appId);
  }
  async call(actor:string,params:any,signal?:AbortSignal,callerView?:FileView,context?:PermissionContext,
    onCallAllocated?:(callId:string)=>void):Promise<any> {
    return this.invoke(actor,params,signal,undefined,callerView,context,undefined,onCallAllocated);
  }
  streamFeature(actor:string,node:string,method:string,input:unknown,mode:'terminal'|'pipe',context?:PermissionContext,origin?:TerminalOrigin,viaMcp=false) {
    if (!this.store.contextAllows(actor,context,node,'methods',method,input)) throw Error('Permission denied');
    if (this.deleting.has(node)) throw Error('Node is being deleted');
    const app=this.store.get(node);
    if (app?.type==='app' && ['$.app.manifest.template.setup','$.app.executors.stderr'].includes(method)) {
      const feature=systemContract('app').get(method)!;
      if (!feature[mode] || !feature.input?.(input)) throw Error('Unsupported mode or invalid stream input');
      if (method==='$.app.manifest.template.setup') return 'profile';
      return 'stderr';
    }
    if (app?.type==='profile' && mode==='terminal' && this.hooks.profileCliFeatures?.().has(method)) {
      const [runner,feature,...tail]=method.split('.');
      if (feature!=='terminal' || tail.length || !this.hooks.isCodex?.(runner)) return 'profile';
      if (!input || typeof input!=='object' || Array.isArray(input) ||
          Object.keys(input).some(key=>key!=='asAdministrator' && (key!=='mcp' || !this.hooks.supportsProfileMcp?.(runner))) ||
          ('mcp' in input && (!input.mcp || typeof input.mcp!=='object' || Array.isArray(input.mcp) ||
            Object.keys(input.mcp).length>65 || Object.entries(input.mcp).some(([key,value])=>
              !/^[a-z][a-z0-9_-]{0,47}$/.test(key) || typeof value!=='boolean'))) ||
          ('asAdministrator' in input && typeof input.asAdministrator!=='boolean'))
        throw Error('Invalid Codex terminal input');
      if (app.status!=='working' || this.store.get(actor)?.type!=='user' ||
          !origin || origin==='executor')
        throw Error('Codex terminal requires an active USER session and PROFILE');
      this.store.profileChain(node,runner);
      if ('asAdministrator' in input && input.asAdministrator) {
        if (viaMcp || origin==='oauth' || context?.some(layer=>layer.clientId))
          throw Error('Administrative Codex terminal unavailable through MCP');
        if (origin!=='browser' && origin!=='administrator') throw Error('Administrative terminal unavailable from a sandbox');
        if (!this.store.contextAdmin(actor,context)) throw Error('Administrator privileges required');
        return 'codexAdmin';
      }
      if (!this.store.selects(node,actor,app.scope ?? [],'user')) throw Error('PROFILE scope does not permit this USER');
      return 'codexUser';
    }
    if (app?.status!=='working' || app.type!=='app') throw Error('Streaming method unavailable');
    const config=this.config(node);
    if (this.closing || this.runnersRestarting.has(config.runnerType) || this.runnersDown.has(config.runnerType) ||
        this.runnersDown.has('*') || this.restarting.has(node)) throw Error('Runner unavailable');
    if (app.profile) this.store.profileFor(app);
    const issue=inputIssue(config,method,undefined,input);
    if (issue) throw Error(issue);
    const feature=config.features.get(method)!;
    if (!feature[mode]) throw Error('Method does not support '+mode);
    return feature.command ? 'command' : 'queue';
  }
  queueStream(actor:string,node:string,method:string,data:unknown,stream:MethodStream,context?:PermissionContext,callerView?:FileView) {
    return this.invoke(actor,{node,method,data},stream.life.signal,undefined,callerView,context,stream);
  }
  responseStream(worker:string,id:string) {
    const instanceCall=this.instanceCalls.get(id);
    if (instanceCall) {
      if (!instanceCall.rpc || instanceCall.worker!==worker || !this.isCurrentExecutor(instanceCall.appId,worker))
        throw Error('Unknown APP call');
      instanceCall.life.throwIfAborted();
      instanceCall.authorize();
      instanceCall.stream?.check();
      return {stream:instanceCall.stream,complete:(value:unknown,error?:Error)=>{
        if (!error && !instanceCall.stream?.accepted && instanceCall.output && !instanceCall.output(value))
          throw Error('Result does not match output schema');
        if (this.hooks.unfinished?.(id)) throw Error('File upload unfinished');
        if (Buffer.byteLength(JSON.stringify(value ?? null))>1024*1024) throw Error('Method result exceeds 1 MiB');
        this.instanceCalls.delete(id);
        const {instance,appId}=instanceCall;
        if (error) instanceCall.reject(error); else instanceCall.resolve(value);
        void this.hooks.instanceRequest?.(instance.runner,'completeCall',{appId,workerId:worker,callId:id,value,error:error?.message},
          instance.life.signal,5000).catch(()=>{});
      }};
    }
    const call=this.pending.get(id);
    if (!call?.stream || call.worker!==worker || !this.isCurrentExecutor(call.appId,worker)) throw Error('Unknown stream call');
    call.authorize(); call.stream.check();
    return {stream:call.stream,complete:(value:unknown,error?:Error)=>{
      const check=this.config(call.appId).features.get(call.item.method!)?.output;
      if (!error && !call.stream!.accepted && check && !check(value)) throw Error('Result does not match output schema');
      this.finish(id,error,value);
    }};
  }
  private requestContext(actor:string,params:any,inherited?:PermissionContext) {
    if (!inherited && params?.restrictPermissions===undefined && params?.permissions===undefined) return undefined;
    return this.store.restrict(actor,inherited,params?.restrictPermissions,params?.permissions);
  }
  private async invoke(actor:string,params:any,signal?:AbortSignal,worker?:Worker,callerView?:FileView,inherited?:PermissionContext,stream?:MethodStream,
    onCallAllocated?:(callId:string)=>void):Promise<any> {
    if (this.closing) throw Error('Controller shutting down');
    const {node:appId,method,version} = params;
    if (typeof appId !== 'string' || typeof method !== 'string') throw Error('Expected node and method');
    const context=this.requestContext(actor,params,inherited);
    const app = this.store.get(appId);
    const data=normalizeCallData(method,params.data,app?.type);
    const authorize = () => {
      const permitted = context ? this.store.contextAllows(actor,context,appId,'methods',method,data) :
        worker && !method.startsWith('$.') && this.workers.get(worker.id) === worker ?
          this.store.allowsLiveExecutor(actor,appId,method,data) : this.store.allows(actor,appId,method,data);
      if (!permitted) throw Error('Permission denied');
    };
    authorize();
    if (app?.type==='client' && ['$.permissions.set','$.lifecycle.start'].includes(method) &&
        (actor!==app.parentId || !this.browserCalls.has(params))) throw Error('Client changes require the owner’s browser session');
    if (!app) throw Error('Node not found');
    if (this.deleting.has(appId)) throw Error('Node is being deleted');
    if (app.type==='profile' && this.hooks.profileCliFeatures?.().has(method)) throw Error('Method requires a stream');
    if (app.type==='profile' && !method.startsWith('$.') && this.hooks.profileCall) {
      const [runner,...parts]=method.split('.');
      if (parts.join('.')==='authorize.inherit' && this.hooks.isCodex?.(runner)) {
        const result=await this.hooks.profileCall(actor,app.id,method,data,worker?.id,signal,params.timeoutMs,callerView,context,authorize);
        this.revalidateProfiles(true,true);
        return result;
      }
      if (!profileMcpNetworkMethod(parts.join('.')) || !this.hooks.supportsProfileMcp?.(runner))
        return this.hooks.profileCall(actor,app.id,method,data,worker?.id,signal,params.timeoutMs,callerView,context,authorize);
      const policy=()=>pinProfileMcpPolicy(this.store.profileMcpPolicy(app.id,actor,context,callerView?.sandbox ?? undefined),callerView?.mountSources);
      const initial=policy(), lifecycle=app.status;
      const cancellation=new AbortController();
      const unwatch=this.watchStream(()=>{
        try {
          authorize();
          if (this.store.get(app.id)?.status!==lifecycle || !isDeepStrictEqual(initial,policy())) cancellation.abort();
        } catch { cancellation.abort(); }
      });
      const life=signal ? AbortSignal.any([signal,cancellation.signal]) : cancellation.signal;
      try {
        return await this.hooks.profileCall(actor,app.id,method,data,worker?.id,life,params.timeoutMs,callerView,context,authorize);
      } finally { unwatch(); }
    }
    if (app.type==='workspace' && method.startsWith('runners.') && this.hooks.workspaceCall) {
      if (!this.store.contextAdmin(actor,context)) throw Error('Permission denied');
      return this.hooks.workspaceCall(actor,method,data,signal,params.timeoutMs);
    }
    if (method.startsWith('$.')) {
      const feature = systemContract(app.type).get(method);
      if (feature?.type !== 'method') throw Error('Unknown system method');
      if (feature.terminal || feature.pipe) throw Error('Method requires a stream');
      if (version !== undefined && version !== feature.version) throw Error('Method version mismatch');
      if (feature.input && !feature.input(data)) throw Error('Input does not match schema for ' + method);
      return (await this.system(actor,app,method,data,context,callerView ?? (worker && this.hooks.executorView?.(worker.id)))) ?? null;
    }
    if (app.type !== 'app') throw Error('APP is not working');
    const config = this.config(appId);
    const persistent=config.mode==='persistent';
    const runnerMethod=this.hooks.hasRunnerAppMethod?.(config.runnerType,method,persistent) && config.features.get(method)?.type==='method';
    if (!runnerMethod && app.status !== 'working') throw Error('APP is not working');
    const issue = inputIssue(config,method,version,data);
    if (issue) throw Error(issue);
    if (Buffer.byteLength(JSON.stringify({method,data})) > 10 * 1024) throw Error('Input too large');
    const streamFeature=config.features.get(method)!;
    if (!stream && (streamFeature.terminal || streamFeature.pipe)) throw Error('Method requires a stream');
    const timeout = params.timeoutMs ?? DAY;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > DAY) throw Error('Invalid timeout');
    if (signal?.aborted) throw Error('Call cancelled');
    if (runnerMethod && this.hooks.runnerAppCall) {
      const result=await this.hooks.runnerAppCall(config.runnerType,appId,method,data,signal,timeout,persistent);
      if (streamFeature.output && !streamFeature.output(result)) throw Error('Result does not match schema');
      return result;
    }
    if (config.instance) {
      const instance=this.appInstances.get(appId);
      if (!instance?.ready || !this.hooks.instanceRequest) throw Error('APP instance is unavailable');
      if (this.restarting.has(appId)) throw Error('APP is restarting');
      this.checkInstanceSecurity(appId,instance);
      const id=randomUUID();
      onCallAllocated?.(id);
      const deadline=AbortSignal.timeout(timeout);
      const permissions=new AbortController();
      const unwatch=this.watchStream(()=>{
        try {authorize();}
        catch {permissions.abort();}
      });
      const life=AbortSignal.any([instance.life.signal,deadline,permissions.signal,...(signal ? [signal] : [])]);
      const rpc=instance.rpcMethods.has(method);
      let resolveCallback!:(value:unknown)=>void;
      let rejectCallback!:(error:Error)=>void;
      const callback=new Promise<unknown>((resolve,reject)=>{ resolveCallback=resolve; rejectCallback=reject; });
      const binding:InstanceCall={appId,method,instance,stream,authorize,life,rpc,output:streamFeature.output,
        resolve:resolveCallback,reject:rejectCallback};
      try {
        const input={id,from:actor,method,data,version,outputSchema:streamFeature.schema?.output};
        this.hooks.callOpened?.(id,actor,appId,params,worker?.id,callerView,context);
        this.instanceCalls.set(id,binding);
        if (stream && !rpc) {
          await this.hooks.instanceRequest(instance.runner,'openPipe',{
            appId,input:{...input,streamMode:stream.mode},deadline:Date.now()+timeout,
            ...(stream.mode==='terminal' && {geometry:stream.term()}),
          },life,timeout);
          await this.instancePipe(appId,instance.runner,input.id,stream,life,timeout);
          return;
        }
        const task=this.hooks.instanceRequest(instance.runner,'call',{
          appId,input:{...input,streamMode:stream?.mode},deadline:Date.now()+timeout,
        },life,timeout);
        const result=await Promise.race([task,callback]);
        authorize();
        if (this.hooks.unfinished?.(id)) throw Error('File upload unfinished');
        if (!stream?.accepted && binding.output && !binding.output(result)) throw Error('Result does not match schema');
        return result;
      } finally {
        unwatch();
        this.instanceCalls.delete(id);
        this.hooks.callClosed?.(id);
        if (life.aborted && !instance.life.signal.aborted) {
          try { void this.hooks.instanceRequest(instance.runner,'cancel',{appId,id},undefined,3000).catch(()=>{}); }
          catch { /* The runner may have disconnected after cancellation. */ }
        }
      }
    }
    const persistentCodex=config.mode==='persistent' && (this.hooks.isCodex?.(config.runnerType) ?? config.runnerType==='codex');
    if (method === 'agent.sendMessage' && persistentCodex) {
      if (actor === appId) throw Error('An agent cannot send a message to itself');
      if (app.profile) this.store.profileFor(app);
      const messageId=randomUUID();
      const item:Work = {
        id:messageId, from:appId, event:'$.session.message', data:{sender:actor, input:data.input},
        priority:1000, canEvict:true,
      };
      const active=this.instances(appId).find(w=>!w.retiring && w.runnerType===config.runnerType &&
        w.profileId===(app.profile ?? undefined) && w.chatSender===actor);
      if (active?.writing) this.steerDuring.set(item,active.writing);
      if (!this.enqueue(appId,item)) throw Error('Queue full');
      return {accepted:true,messageId};
    }
    let control:Worker|undefined;
    if (persistentCodex && (chatQueries.has(method) || method==='agent.interrupt')) {
      if (app.profile) this.store.profileFor(app);
      control=this.instances(appId).find(w=>w.runnerType===config.runnerType && w.persistent && w.started && !w.retiring &&
        w.profileId===(app.profile ?? undefined) && (method==='agent.interrupt' || w.chatControls));
      if (method==='agent.interrupt' && !control) throw Error('No active Codex turn');
      if (control && control.calls.size>=100) throw Error('Too many pending calls');
    }
    const id = randomUUID();
    if (config.runnerType==='process') onCallAllocated?.(id);
    const feature = config.features.get(method)!;
    const item = {id,from:actor,method,data,...(stream && {streamMode:stream.mode}),...(feature.schema?.output !== undefined && {outputSchema:feature.schema.output}),priority:feature.priority ?? 0,canEvict:feature.canEvict ?? false};
    const cancel = (issue:string) => {
      const call=this.pending.get(id);
      const assigned=call?.worker;
      if (!call?.control && assigned && this.workers.get(assigned)?.runnerType!=='process') {
        try { this.runner.notify(assigned,{cancelled:id}); } catch { /* Runner disconnected. */ }
      }
      this.finish(id,Error(issue));
    };
    const abort = () => cancel('Call cancelled');
    this.hooks.callOpened?.(id,actor,appId,params,worker?.id,callerView,context);
    try {
      return await new Promise((resolve,reject) => {
        const timer = setTimeout(()=>cancel('Call timed out'),timeout);
        this.pending.set(id,{appId,item,version,timer,resolve,reject,authorize,stream});
        signal?.addEventListener('abort',abort,{once:true});
        if (control) this.deliverControl(control,item); else if (!this.enqueue(appId,item)) this.finish(id,Error('Queue full'));
      });
    } finally { signal?.removeEventListener('abort',abort); }
  }

  private async instancePipe(appId:string,runner:string,id:string,stream:MethodStream,life:AbortSignal,timeout:number) {
    type Batch={started?:boolean;frames:{kind:1|2;data:string}[];code?:number;error?:string};
    const send=(op:string,data:object={})=>this.hooks.instanceRequest!(runner,op,{appId,id,...data},life,timeout);
    const reading=new AbortController();
    const write=async()=>{
      const {input}=stream;
      for await (const bytes of input) {
        for (let offset=0;offset<bytes.length;offset+=32_768) {
          reading.signal.throwIfAborted();
          await send('writePipe',{chunk:bytes.subarray(offset,offset+32_768).toString('base64')});
        }
      }
      if (!reading.signal.aborted) await send('writePipe');
    };
    let fail!:(error:unknown)=>void;
    const failed=new Promise<never>((_,reject)=>{ fail=reject; });
    const resize=()=>{ if (stream.accepted) void send('resizePipe',{geometry:stream.term()}).catch(fail); };
    if (stream.mode==='terminal') stream.on('resize',resize);
    try {
      for (;;) {
        const batch=await Promise.race([send('readPipe') as Promise<Batch>,failed]);
        if (batch.started) {
          stream.accept('runner');
          stream.ready();
          if (stream.mode==='terminal') resize();
          void write().catch(error=>{ if (!reading.signal.aborted) fail(error); });
        }
        for (const {kind,data} of batch.frames) {
          stream.check();
          await writeBytes(stream.output,packet(kind,Buffer.from(data,'base64')));
        }
        if (batch.error) throw Error(batch.error);
        if (batch.code!==undefined) { stream.finish(batch.code); return; }
      }
    } finally {
      stream.off('resize',resize);
      reading.abort();
      stream.endInput(true);
      await this.hooks.instanceRequest!(runner,'closePipe',{appId,id},undefined,3000).catch(()=>{});
    }
  }
  private async request({workerId,appId,id,method,params}:any) {
    const worker = this.workers.get(workerId);
    if (!worker || worker.appId !== appId) return;
    clearTimeout(worker.idle);
    worker.requests++;
    let response:{result?:unknown;error?:unknown};
    try {
      if (worker.profileRevoked || worker.profileId!==(this.store.get(appId)?.profile ?? undefined))
        throw Error('Profile access revoked');
      if (worker.profileId) this.store.profileFor(this.store.get(appId)!);
      let result;
      switch (method) {
        case 'instance.subscriptions.replace': {
          const instance=this.appInstances.get(appId);
          if (!worker.instanceId || instance?.id!==worker.instanceId || worker.retiring || !instance.ready)
            throw Error('APP instance subscription scope is unavailable');
          instance.executorSelectors.set(workerId,this.namedSelectors('executor',workerId,params?.selectors));
          result={};
          break;
        }
        case 'shell': {
          if (!worker.shellCwd || worker.retiring || worker.requests>8) throw Error('APP shell unavailable');
          const mounted=this.hooks.executorView?.(workerId);
          const view=this.store.fileSnapshot(appId,undefined,mounted?.sandbox);
          if (!view.sandbox || (worker.shellCwd!=='/' && !view.allows(worker.shellCwd)))
            throw Error('APP working directory unavailable');
          result=await runAppShell(appId,view.sandbox,worker.shellCwd,params?.command,worker.abort.signal);
          break;
        }
        case 'me': {
          const {id, parentId, type, name} = this.store.get(appId)!;
          result = {id, parentId, type, name};
          break;
        }
        case 'call': result = await this.invoke(appId,params,worker.abort.signal,worker); break;
        case 'publish': result=this.sendEvent(appId,params,worker); break;
        case 'help': result = this.help(appId,params); break;
        case 'discover': result = this.discover(appId,params); break;
        case 'checkPermissions': result = this.checkPermissions(appId,params,undefined,this.hooks.executorView?.(workerId)); break;
        default:
          if (!this.hooks.executorRequest) throw Error('Unknown executor request');
          if (method==='files.saveGeneratedImage' && (worker.retiring || worker.requests>8 ||
              !this.hooks.isCodex?.(worker.runnerType))) throw Error('Generated image copy unavailable');
          result = await this.hooks.executorRequest(workerId,appId,method,params,worker.abort.signal);
      }
      response = {result:result ?? null};
    } catch (error) { response = {error:{message:(error as Error).message}}; }
    worker.requests--;
    if (this.workers.get(workerId) !== worker) return;
    try { this.runner.respond(workerId,id,response); } catch { /* Transport loss is handled by the runner. */ }
    this.armIdle(worker);
  }
  private namedSelectors(scope:string,id:string,selectors:unknown):[string,Rule['node']][] {
    if (!selectors || typeof selectors!=='object' || Array.isArray(selectors) || Object.keys(selectors).length>512)
      throw Error('Invalid named subscription selectors');
    return Object.entries(selectors as Record<string,Rule['node']>).map(([name,node])=>{
      if (!name || name.length>255) throw Error('Invalid subscription name');
      validatePermissions([{node}],false);
      return [JSON.stringify([scope,id,name]),node];
    });
  }
  publish(actor:string,params:any,context?:PermissionContext) {
    return this.sendEvent(actor,params,undefined,context);
  }
  private sendEvent(actor:string,params:any,worker?:Worker,inherited?:PermissionContext) {
    if (this.closing) throw Error('Controller shutting down');
    this.requestContext(actor,params,inherited);
    const {event,data,version,to} = params;
    const app = this.store.get(actor);
    if (typeof event !== 'string' || !/^[\w-]+(?:\.[\w-]+)*$/.test(event) || !app ||
        !['app','user','team','workspace'].includes(app.type) || (app.status !== 'working' && (!worker || this.workers.get(worker.id) !== worker)))
      throw Error('Invalid event publication');
    if (app.type === 'user') throw Error('USER has no declared application events');
    if (app.type === 'app') {
      const feature = this.config(actor).features.get(event);
      if (feature?.type !== 'event') throw Error('Event not found');
      if (version !== undefined && feature.version !== version) throw Error('Event version mismatch');
      if (feature.data && !feature.data(data)) throw Error('Event data does not match schema');
    }
    if (to !== undefined && !validNodes(to)) throw Error('Invalid event recipient');
    if (Buffer.byteLength(JSON.stringify({event,data})) > 10 * 1024) throw Error('Event too large');
    if (Object.hasOwn(params,'delivery')) throw Error('Event publication no longer accepts a delivery mode');
    this.route(actor,event,data,to);
    return {};
  }
  private invalidatePermissions(ownerId?:string) {
    this.refreshStreams();
    for (const id of this.store.permissionSubjects?.(ownerId) ?? [])
      this.emitSystem(id,'$.effectivePermissions.invalidated',{});
  }
  nodeCreated(id:string) {
    const node=this.store.get(id);
    if (node) this.emitSystem(id,'$.node.created',nodeSnapshot(node));
    // New structural nodes can also change the result of profile scope selectors.
    this.revalidateProfiles(false,true);
    this.invalidatePermissions();
  }
  emitSystem(source:string,event:string,data:unknown,to?:string) { this.route(source,event,data,to); }
  private runnerCatalogs = {workspace:new Map<string,AdvertisedFeature>(),profile:new Map<string,AdvertisedFeature>()};
  runnerCatalogChanged() {
    const workspace = this.hooks.workspaceFeatures?.() ?? new Map<string,AdvertisedFeature>();
    const profile = this.profileCatalog();
    const workspaceChanged = !isDeepStrictEqual(this.runnerCatalogs.workspace,workspace);
    const profileChanged = !isDeepStrictEqual(this.runnerCatalogs.profile,profile);
    this.runnerCatalogs = {workspace,profile};
    if (workspaceChanged) this.emitSystem('~','$.node.contractChanged',{});
    if (profileChanged) for (const node of this.store.visible('~')) {
      if (node.type==='profile') this.emitSystem(node.id,'$.node.contractChanged',{});
    }
  }
  private profileCatalog(node?:string) {
    const entries = new Map(this.hooks.profileFeatures?.());
    for (const [name, feature] of this.hooks.profileCliFeatures?.(node) ?? []) {
      if (entries.get(name)?.type!=='method') entries.set(name,feature);
    }
    return entries;
  }
  private route(from:string,event:string,data:unknown,to?:Rule['node'],view?:EventGraph,dispatch?:Set<string>) {
    if (this.closing) return;
    if (event==='$.node.init' && to!==from) return;
    const local = event==='$.node.init' ? this.store.get(from) : undefined;
    const graph=view ?? this.store;
    const apps = local ? [local] : (graph.eventRecipients?.() ?? this.store.workingApps()).filter(app=>
      (to === undefined || app.id === to || graph.selects?.(from,app.id,to)) &&
      (!view || this.store.get(app.id)?.status==='working'));

    for (const {id:appId} of apps) {
      if (this.deleting.has(appId) && !event.startsWith('$.lifecycle.') || !graph.allowsEvent?.(appId,from,event,data)) continue;
      if (this.store.get(appId)?.type === 'user') {
        for (const receive of this.userSinks.get(appId) ?? []) receive({from,event,data},view?.selects);
        continue;
      }
      const instance=this.appInstances.get(appId);
      if (instance?.ready && this.hooks.instanceRequest) {
        try {
          this.checkInstanceSecurity(appId,instance);
          const nodeMatches=instance.nodeSelectors?.map(selector=>selector===undefined || graph.selects(appId,from,selector));
          const subscriptionMatches=[...instance.subscriptionSelectors,...[...instance.executorSelectors.values()].flat(),
            ...[...instance.sessionSelectors.values()].flat()]
            .filter(([,selector])=>selector===undefined ||
            graph.selects(appId,from,selector)).map(([id])=>id);
          void this.hooks.instanceRequest(instance.runner,'event',{appId,input:{id:randomUUID(),from,event,data,nodeMatches,subscriptionMatches}},
            instance.life.signal,5000).catch(()=>{});
        } catch { /* Publication does not depend on runner availability. */ }
        continue;
      }
      if (this.config(appId).instance) continue;
      for (const rule of this.config(appId).subscriptions) {
        if (!rule.enabled || !rule.matches(event,data) || !graph.selects(appId,from,rule.node ?? true,rule.nodeType)) continue;
        if (rule.deny) break;
        if (event === '$.app.manifest.sourceChanged' && this.queues.get(appId)?.some(item=>item.event === event && item.from === from)) break;
        const id=randomUUID();
        if (this.enqueue(appId,{id,from,event,data,priority:rule.priority,canEvict:rule.canEvict},!dispatch)) {
          dispatch?.add(appId);
          break;
        }
      }
    }
  }
  applyManifest(appId:string,manifest:any,save?:()=>void) {
    const config = prepare(manifest);
    let active = this.configs.get(appId);
    if (!active) {
      try { active = this.config(appId); }
      catch { /* A missing or unreadable previous manifest has no advertised features. */ }
    }
    const changed = !isDeepStrictEqual(active ? appReferences(active) : new Map(),appReferences(config));
    const rejected = new Map<string,string>();
    for (const [id,call] of this.pending) {
      if (call.appId !== appId) continue;
      const method = call.item.method!;
      const issue = call.worker
        ? (config.features.get(method)?.type === 'method' ? undefined : 'Method not found')
        : inputIssue(config,method,call.version,call.item.data);
      if (issue) rejected.set(id,issue);
    }
    if (save) save(); else this.store.setManifest(appId,manifest);
    this.configs.set(appId,config);
    this.manifestUpdateErrors.delete(appId);
    if (changed) queueMicrotask(() => this.emitSystem(appId,'$.node.contractChanged',{}));
    this.refreshStreams();
    for (const [id,issue] of rejected) this.finish(id,Error(issue));
    this.next(appId);
  }
  private branch(id:string):NodeRecord[] {
    const rows=this.store.db.prepare(`
      WITH RECURSIVE tree(id,depth) AS (
        SELECT id,0 FROM nodes WHERE id=?
        UNION ALL SELECT n.id,tree.depth+1 FROM nodes n JOIN tree ON n.parentId=tree.id
      )
      SELECT id FROM tree ORDER BY depth,id
    `).all(id);
    return rows.map(row=>this.store.get(String(row.id))!);
  }

  private structuralChange(node:NodeRecord,method:string,sourceId:string,targetId:string) {
    const source=this.store.get(sourceId), target=this.store.get(targetId);
    const clone=method==='$.children.clone';
    if (!source || !target || !this.store.selects(node.id,sourceId,'./**') ||
        (target.id!==node.id && !this.store.selects(node.id,target.id,'./**')))
      throw Error('Source and target must belong to this structural branch');
    if (target.type!=='team' && (clone || target.type!=='workspace'))
      throw Error(clone ? 'Clone target must be a TEAM' : 'Move target must be a TEAM or WORKSPACE');
    if (source.type==='client' || source.type==='workspace')
      throw Error('This node type does not support this operation');
    if (source.type==='membership' && target.type!=='team') throw Error('A membership belongs to a TEAM');
    const branch=this.branch(sourceId);
    if (this.deleting.has(targetId) || branch.some(n=>this.deleting.has(n.id) || (!!n.targetId && this.deleting.has(n.targetId))))
      throw Error('Node is being deleted');
    if (clone) {
      const membership=this.membershipState();
      const result=cloneNode(this.store,sourceId,targetId,{fileManifest:this.hooks.fileCloneManifest,isCodexRunner:this.hooks.isCodex});
      this.deliverNodeEvents(result.nodes.map(n=>({from:n.id,event:'$.node.created',data:{...nodeSnapshot(n),reason:'cloned'}})));
      this.emitMembershipChanges(membership);
      this.revalidateProfiles(false,true);
      this.invalidatePermissions();
      return {id:result.id};
    }
    if (branch.some(n=>n.id===targetId)) throw Error('Cannot move a node into itself or its descendants');
    if (source.parentId===targetId) return {};
    const before=this.store.eventSnapshot();
    const membership={active:this.store.membershipSnapshot(),view:before};
    const db=this.store.db;
    if (source.targetId && db.prepare('SELECT 1 FROM nodes WHERE parentId=? AND targetId=?').get(targetId,source.targetId))
      throw Error('Membership already exists');
    db.exec('SAVEPOINT move_node');
    try {
      db.prepare('UPDATE nodes SET parentId=? WHERE id=?').run(targetId,sourceId);
      const invalid=db.prepare(`WITH RECURSIVE ancestors(targetId,ancestor) AS (
        SELECT targetId,parentId FROM nodes WHERE type='membership'
        UNION SELECT a.targetId,n.parentId FROM ancestors a JOIN nodes n ON n.id=a.ancestor WHERE n.parentId IS NOT NULL
      ) SELECT 1 FROM ancestors WHERE targetId=ancestor LIMIT 1`).get();
      if (invalid) throw Error('Move would place a membership inside its target');
      db.exec('RELEASE move_node');
    } catch (error) {
      db.exec('ROLLBACK TO move_node; RELEASE move_node');
      throw error;
    }
    this.store.clearPermissionPaths();
    this.deliverNodeEvents(branch.flatMap(n=>[
      {from:n.id,event:'$.node.deleted',data:{...nodeSnapshot(n),reason:'moved'},view:before},
      {from:n.id,event:'$.node.created',data:{...nodeSnapshot(n.id===sourceId?{...n,parentId:targetId}:n),reason:'moved'}},
    ]));
    this.emitMembershipChanges(membership,new Set(source.type==='membership'?[source.id]:[]));
    this.revalidateProfiles(false,true);
    this.invalidatePermissions();
    return {};
  }

  private membershipState() {
    const active=this.store.membershipSnapshot();
    return {active,view:active.size?this.store.eventSnapshot():undefined};
  }

  private emitMembershipChanges(before:ReturnType<Controller['membershipState']>,ignored=new Set<string>()) {
    const current=this.store.membershipSnapshot();
    const events:StagedEvent[]=[];
    for (const [membershipId,from] of before.active)
      if (!ignored.has(membershipId) && !current.has(membershipId) && this.store.get(from))
        events.push({from,event:'$.memberships.changed',data:{membershipId,action:'removed'},view:before.view});
    for (const [membershipId,from] of current)
      if (!ignored.has(membershipId) && !before.active.has(membershipId))
        events.push({from,event:'$.memberships.changed',data:{membershipId,action:'added'}});
    this.deliverNodeEvents(events);
  }

  private deliverNodeEvents(events:StagedEvent[]) {
    const queues=new Set<string>();
    for (const {from,event,data,view} of events)
      this.route(from,event,data,undefined,view,queues);
    for (const id of queues) this.next(id);
  }

  private async stopForDeletion(app:NodeRecord) {
    const id=app.id;
    this.restarting.delete(id);
    this.clearQueue(id,'APP stopped for node deletion');
    const workers=this.instances(id);
    if (app.status==='working' || app.status==='stopping') this.status(id,workers.length?'stopping':'stopped');
    if (workers.length) {
      await new Promise<void>(resolve=>{
        const finish=()=>{
          clearTimeout(timer);
          this.executorChanges.delete(id);
          resolve();
        };
        const timeout=()=>{
          this.unconfirmed.add(id);
          this.failApp(id,'Executor exit could not be confirmed');
          finish();
        };
        const timer=setTimeout(timeout,15_000);
        this.executorChanges.set(id,()=>{if (!this.instances(id).length) finish();});
        for (const worker of workers) this.retire(worker,true);
      });
    }
    if (!this.unconfirmed.has(id) && this.store.get(id)?.status==='stopping') this.status(id,'stopped');
    return this.unconfirmed.has(id);
  }

  private async deleteNode(root:NodeRecord,data:{empty?:boolean;force?:boolean}) {
    if (root.type==='workspace') throw Error('WORKSPACE cannot be deleted');
    if (data.empty!==undefined && root.type!=='team') throw Error('empty is available only for TEAM');
    const branch=this.branch(root.id);
    const ids=new Set(branch.map(n=>n.id));
    if (data.empty && branch.length>1) throw Error('TEAM is not empty');
    for (const {id,targetId} of this.store.db.prepare("SELECT id,targetId FROM nodes WHERE type='membership'").all())
      if (ids.has(String(targetId))) ids.add(String(id));
    if ([...ids].some(id=>this.deleting.has(id))) throw Error('Node is being deleted');
    const profiles=branch.filter(n=>n.type==='profile').map(n=>n.id);
    const profileIds=new Set(profiles);
    const apps=this.store.eventRecipients().filter(n=>n.type==='app' &&
      (ids.has(n.id) || (!isProcessApp(n) && !!n.profile && profileIds.has(n.profile))));
    const locks=new Set([...ids,...apps.map(app=>app.id)]);
    if ([...locks].some(id=>this.deleting.has(id))) throw Error('Node is being deleted');
    for (const id of locks) this.deleting.add(id);
    if (root.type==='team' || root.type==='user') for (const id of ids) this.deletingBranches.add(id);
    try {
      const incomplete=(await Promise.all(apps.map(async app=>await this.stopForDeletion(app)?app.id:null))).filter((id):id is string=>id!==null);
      if (incomplete.length && !data.force) throw new NodeStopUnconfirmed(incomplete);

      const before=this.store.eventSnapshot();
      const membership={active:this.store.membershipSnapshot(),view:before};
      const snapshots=[...ids].map(id=>this.store.get(id)!);
      const db=this.store.db;
      db.exec('SAVEPOINT delete_node_branch');
      try {
        this.hooks.beforeNodesRemoved?.(snapshots.filter(n=>n.type==='user').map(n=>n.id));
        const unbind=db.prepare('UPDATE nodes SET profile=NULL WHERE profile=?');
        for (const id of profiles) unbind.run(id);
        const remove=db.prepare('DELETE FROM nodes WHERE id=?');
        for (const node of [...branch].reverse()) remove.run(node.id);
        if (incomplete.length && root.parentId)
          db.prepare("UPDATE nodes SET lastIssue=? WHERE id=? AND type IN ('team','workspace')")
            .run('Executor exit could not be confirmed: '+incomplete.join(', '),root.parentId);
        db.exec('RELEASE delete_node_branch');
      } catch(error) {
        db.exec('ROLLBACK TO delete_node_branch; RELEASE delete_node_branch');
        throw error;
      }
      this.store.clearPermissionPaths();
      for (const id of ids) {
        this.stopStreams(id);
        this.configs.delete(id);
        this.manifestUpdateErrors.delete(id);
        this.failures.delete(id);
        this.unconfirmed.delete(id);
      }
      for (const id of locks) this.deleting.delete(id);
      const retained=new Set(incomplete);
      this.hooks.nodesRemoved?.([...ids],retained);
      this.deliverNodeEvents([
        ...snapshots.map(n=>({from:n.id,event:'$.node.deleted',data:nodeSnapshot(n),view:before})),
      ]);
      this.emitMembershipChanges(membership);
      this.revalidateProfiles(false,true);
      this.invalidatePermissions();
      const warnings:DeleteWarning[]=[];
      if (incomplete.length) warnings.push({code:'STOP_UNCONFIRMED',appIds:incomplete});
      const removedApps=branch.filter(n=>n.type==='app').map(n=>n.id);
      if (removedApps.length || profiles.length) {
        const usedProfiles=new Set(apps.filter(app=>retained.has(app.id)).map(app=>app.profile));
        const safeApps=removedApps.filter(id=>!retained.has(id));
        const safeProfiles=profiles.filter(id=>!usedProfiles.has(id));
        const deferred=safeApps.length!==removedApps.length || safeProfiles.length!==profiles.length;
        for (const runner of await this.hooks.cleanupNodes?.(safeApps,safeProfiles,deferred) ?? [])
          warnings.push({code:'CLEANUP_PENDING',runner});
      }
      return {warnings};
    } finally {
      for (const id of locks) this.deleting.delete(id);
      for (const id of ids) this.deletingBranches.delete(id);
    }
  }

  private system(actor:string,node:NonNullable<ReturnType<Store['get']>>,method:string,data:any,context?:PermissionContext,callerView?:FileView):any {
    if (method==='$.node.rename') {
      if (node.type==='user') throw Error('USER cannot be renamed');
      if (node.name!==data.name) {
        this.store.db.prepare('UPDATE nodes SET name=? WHERE id=?').run(data.name,node.id);
        this.emitSystem(node.id,'$.node.nameChanged',{name:data.name});
      }
      return {};
    }
    if (method==='$.children.move' || method==='$.children.clone')
      return this.structuralChange(node,method,data.source,data.target);
    if (method==='$.node.delete') return this.deleteNode(node,data);
    if ((method==='$.children.createMembership' && this.deleting.has(data.target)) ||
        (method==='$.app.profile.set' && this.deleting.has(data.profile)))
      throw Error('Node is being deleted');
    const membership=method==='$.permissions.set'?this.membershipState():undefined;
    const external = this.hooks.system?.(actor,node,method,data,context,callerView);
    if (external?.handled) return external.result;
    const managed = this.store.manage?.(actor,node.id,method,data,context);
    if (managed?.handled) {
      if (managed.changed) {
        if (method === '$.permissions.set') {
          this.revalidateProfiles(false);
          this.emitSystem(node.id,'$.permissions.changed',{});
          if (membership) this.emitMembershipChanges(membership);
          this.invalidatePermissions(node.id);
        } else if (method === '$.user.recovery.email.set') {
          this.emitSystem(node.id,'$.user.recovery.email.changed',{configured:data.email!==null});
        }
      } else if (managed.changed === undefined && (method === '$.profile.scope.set' || method === '$.app.profile.set')) {
        this.revalidateProfiles(true,method==='$.profile.scope.set');
      }
      return managed.result;
    }
    if (method==='$.user.removeClient') {
      const client=this.store.get(data.id);
      if (client?.type!=='client' || client.parentId!==node.id) throw Error('Unknown client');
      return this.deleteNode(client,{}).then(()=>({}));
    }
    const type = childTypes.get(method);
    if (type) {
      const membership=this.membershipState();
      const created=this.store.create(node.id,type,{name:data.name,email:data.email,target:data.target,
        ...(type==='app' ? {manifest:{}} : {})});
      this.nodeCreated(created.id);
      this.emitMembershipChanges(membership);
      return {id:created.id};
    }
    if (method === '$.lifecycle.get') return {status:node.status};
    if (method === '$.lifecycle.stop' && node.type !== 'app') {
      if (node.status !== 'stopped') {
        this.status(node.id,'stopped');
        if (node.type === 'profile') this.revalidateProfiles(true,true);
        if (node.type === 'user') this.hooks.userStopped?.();
      }
      return {};
    }
    if (method === '$.lifecycle.start' || method === '$.app.forceStart') {
      if (node.status === 'stopping') throw Error('APP is stopping');
      if (node.status === 'working') return {};
      if (node.type === 'app') {
        const runnerIssue = this.runnersDown.get('*') ?? this.runnersDown.get(this.config(node.id).runnerType);
        if (runnerIssue) throw Error(runnerIssue);
        if (this.unconfirmed.has(node.id) && method !== '$.app.forceStart') throw Error('Previous executor exit unconfirmed; $.app.forceStart required');
        this.unconfirmed.delete(node.id);
        this.failures.delete(node.id);
        const config=this.config(node.id);
        if (config.instance) return this.startInstance(node,config);
      }
      this.status(node.id,'working');
      return {};
    }
    if (node.type === 'app') {
      const workers = this.instances(node.id);
      switch (method) {
        case '$.app.get':
          return {lastIssue:node.lastIssue,...(node.profile && {profile:node.profile}),
            manifestChanged:!!this.appInstances.get(node.id)?.pending || (this.hooks.manifestChanged?.(node.id) ?? false),
            ...(this.hooks.manifestSelection?.(node.id)),
            manifestUpdateError:this.manifestUpdateErrors.get(node.id) ?? null};
        case '$.app.executors.get': {
          const config = this.config(node.id);
          const instance=this.appInstances.get(node.id);
          if (instance?.ready && this.hooks.instanceRequest)
            return this.hooks.instanceRequest(instance.runner,'state',{appId:node.id},instance.life.signal,5000);
          if (config.instance) return {active:0,ids:[],queued:0,restarting:false};
          return {mode:config.mode,active:workers.length,ids:workers.map(worker=>worker.id),limit:config.mode === 'persistent' ? null : config.poolSize,
            queued:this.queues.get(node.id)?.length ?? 0,restarting:this.restarting.has(node.id) || this.runnersRestarting.has(config.runnerType)};
        }
        case '$.lifecycle.stop':
          if (this.appInstances.has(node.id)) {
            this.status(node.id,'stopping');
            return this.stopInstance(node.id,true).then(()=>{
              this.status(node.id,'stopped');
              return {};
            }).catch(error=>{
              this.status(node.id,'error','APP instance stop could not be confirmed');
              throw error;
            });
          }
          if (node.status === 'stopped' || node.status === 'stopping') return {};
          this.restarting.delete(node.id);
          this.status(node.id,workers.length ? 'stopping' : 'stopped');
          this.clearQueue(node.id,'APP stopped');
          for (const worker of workers) this.retire(worker,true);
          return {};
        case '$.app.restart':
          if (node.status !== 'working') throw Error('APP is not working');
          if (this.appInstances.has(node.id)) return this.restartInstance(node,this.appInstances.get(node.id)!);
          if (this.restarting.has(node.id)) return {};
          this.restarting.add(node.id);
          this.stopStreams(node.id);
          try { this.hooks.beforeRestart?.(node.id); }
          catch (error) { this.restarting.delete(node.id); throw error; }
          this.failures.delete(node.id);
          if (!this.isPersistentRunning(node.id)) this.completeRestart(node.id);
          else for (const worker of workers) if (worker.persistent) this.retire(worker,true);
          return {};
        case '$.app.manifest.get': return maskSource({manifest:node.manifest});
        case '$.app.manifest.getApplied': return maskSource({manifest:node.manifest}).manifest;
        case '$.app.manifest.set':
          if (!data.source || Object.keys(data.source).length !== 1 || !Object.hasOwn(data.source,'manifest'))
            throw Error('Expected an inline manifest source');
          this.applyManifest(node.id,data.source.manifest);
          return {};
      }
    }
    throw Error('Unknown system method');
  }
  discover(actor:string,params:any,inherited?:PermissionContext) {
    return this.store.visible(actor,this.requestContext(actor,params,inherited));
  }
  checkPermissions(actor:string,params:any,inherited?:PermissionContext,view?:FileView) {
    const context=this.requestContext(actor,params,inherited);
    const decision=this.store.checkPermissions(actor,params,context,view?.sandbox);
    const action=params.action;
    if ('allowed' in decision && decision.allowed && (params.subject===undefined || params.subject===actor) &&
        (action.type==='read' || action.type==='write')) {
      return {allowed:callerFileView(this.store,actor,view,context).allows(action.path,action.type==='write')};
    }
    return decision;
  }
  help(actor: string, params: any, inherited?:PermissionContext) {
    const context=this.requestContext(actor,params,inherited);
    if (!params || typeof params.node !== 'string' ||
        Object.keys(params).some(key => !['node','features','description','doc','schema','restrictPermissions','permissions'].includes(key)))
      throw Error('Invalid help parameters');
    const {features, description = true, doc = false, schema = false} = params;
    if (features !== undefined && !(features === true ||
        ((typeof features === 'string' || Array.isArray(features)) && validNames(features))))
      throw Error('Invalid help feature filter');
    if (![description, doc, schema].every(value => typeof value === 'boolean'))
      throw Error('Expected boolean help options');
    const app = this.store.get(params.node);
    if (!app || !(context ? this.store.contextAllows(actor,context,params.node,'discover') : this.store.canDiscover(actor,params.node))) return {};
    const entries = new Map(app.type === 'app' ? this.config(app.id).features : []);
    if (app.type==='workspace' && (context ? this.store.contextAdmin(actor,context) : this.store.isAdmin(actor))) {
      for (const [name,feature] of this.hooks.workspaceFeatures?.() ?? []) entries.set(name,feature);
    }
    for (const [name,feature] of systemContract(app.type)) entries.set(name,feature);
    if (app.type==='profile') for (const [name,feature] of this.profileCatalog(app.id)) entries.set(name,feature);
    const provides = new Map<string, Record<string, number>>();
    const nested = new Set<string>();
    for (const [name, entry] of entries) {
      let parent = name;
      while (parent.includes('.')) {
        parent = parent.slice(0, parent.lastIndexOf('.'));
        if (!entries.has(parent)) continue;
        nested.add(name);
        const counts = provides.get(parent) ?? {};
        const kind = entry.type + 's';
        counts[kind] = (counts[kind] ?? 0) + 1;
        provides.set(parent, counts);
      }
    }
    const result: Record<string, any> = Object.create(null);
    for (const [name, entry] of entries) {
      if (features === undefined ? nested.has(name) : !matchesName(features, name)) continue;
      result[name] = {
        ...featureReference(entry,description,doc,schema),
        ...(provides.has(name) && {provides: provides.get(name)}),
      };
    }
    return result;
  }
}
