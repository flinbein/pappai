import { callerFileView, type FileView } from './file-delegations.ts';
import { checkAppDirectory, runAppShell } from './app-shell.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {pinProfileMcpPolicy} from './sandbox.ts';
import {profileMcpNetworkMethod} from './profile-methods.ts';
import type { EventEmitter } from 'node:events';
import { MethodStream,packet,writeBytes } from './method-stream.ts';
import { compileSchema, prepare } from './manifest.ts';
import { executorSnapshot } from './system-contract/app.ts';
import { matchesName, validNames, validNodes, validatePermissions, type Rule } from './permits.ts';
import { systemContract } from './system-contract/index.ts';
import { isProcessApp, normalizeCallData, type EventGraph, type NodeRecord, type PermissionContext, type Store } from './store.ts';
import { cloneNode } from './node-clone.ts';
import { NodeStopUnconfirmed } from './node-rpc-errors.ts';
import type { ProcessRunner, Assignment, InputRecord } from './runner.ts';

const DAY = 86_400_000;
type Worker = {
  id:string; appId:string; profileId?:string; runnerType:string; instanceId:string;
  shellCwd:string; retiring:boolean; requests:number; abort:AbortController;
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
type Runner = Pick<EventEmitter,'on'> & Pick<ProcessRunner,'respond'>;
export type TerminalOrigin = 'browser'|'administrator'|'sandbox'|'executor'|'oauth';
type DeleteWarning = {code:'STOP_UNCONFIRMED';appIds:string[]} | {code:'CLEANUP_PENDING';runner:string};
type UserEventSink = (item:InputRecord,selects?:Store['selects'])=>boolean;
type StagedEvent = {from:string;event:string;data:unknown;view?:EventGraph};
const nodeSnapshot = ({name,type,parentId,status,icon}:NodeRecord)=>({name,type,parentId,status,...(icon && {icon})});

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
  instanceConfiguration?:(appId:string,runner:string)=>InstanceConfiguration;
  desiredInstance?:(appId:string)=>{manifest:any;configuration?:InstanceConfiguration};
  instanceApplied?:(appId:string,manifest:unknown)=>void;
  instanceRequest?:(runner:string,operation:string,data:unknown,signal:AbortSignal|undefined,timeoutMs:number)=>Promise<unknown>;
  hasExecutorSnapshot?:(runner:string)=>boolean;
  diagnosticSecrets?:(id:string)=>string[];
  hasRunnerAppMethod?:(runner:string,method:string)=>boolean;
  runnerAppCall?:(runner:string,appId:string,method:string,data:unknown,signal:AbortSignal|undefined,timeoutMs:number)=>Promise<unknown>;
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

const validateExecutorSnapshot=compileSchema(executorSnapshot)!;

export class Controller {
  store:Store;
  runner:Runner;
  hooks:ControllerHooks;
  private configs = new Map<string,Config>();
  private readers=new Map<MethodStream,string>();
  watchStderr(stream:MethodStream,node:string) {
    if (this.store.get(node)?.type!=='app') throw Error('APP unavailable');
    const remove=()=>{this.readers.delete(stream);stream.off('cancel',remove);stream.off('finished',remove);};
    stream.accept('APP stderr');
    stream.endInput(false,true);
    this.readers.set(stream,node);
    stream.once('cancel',remove);
    stream.once('finished',remove);
  }
  private emitStderr(appId:string,bytes:Buffer) {
    for (const [stream,node] of this.readers) {
      if (node!==appId) continue;
      try {
        stream.check();
        if (stream.output.writableLength>1024*1024) {stream.cancel();continue;}
        stream.output.write(packet(1,bytes));
      } catch {stream.cancel();}
    }
  }
  private appDiagnostic(appId:string,message:string) {
    const sensitive=this.hooks.diagnosticSecrets?.(appId)?.some(secret=>message.includes(secret));
    this.emitStderr(appId,Buffer.from((sensitive ? 'APP diagnostic contains a masked secret' : message)+'\n'));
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
    if (method==='$.app.manifest.template.setup' || method==='$.app.stderr') return;
    const runner=this.store.get(node)?.type==='profile' ? method.split('.')[0] : this.config(node).runnerType;
    this.streams.set(stream,{node,runner});
    const remove=()=>{this.streams.delete(stream);stream.off('cancel',remove);stream.off('finished',remove);};
    stream.once('cancel',remove);stream.once('finished',remove);
  }
  private stopStreams(node?:string,runner?:string) {
    for(const [stream,owner] of this.streams) if ((!node || owner.node===node) && (!runner || owner.runner===runner)) stream.cancel();
  }
  private workers = new Map<string,Worker>();
  private appInstances = new Map<string,AppInstance>();
  private instanceStops = new Map<string,Promise<void>>();
  private instanceCalls=new Map<string,InstanceCall>();
  private manifestUpdateErrors=new Map<string,string>();
  private runnersDown = new Map<string,string>();
  private runnersRestarting = new Set<string>();
  private restarting = new Set<string>();
  private unconfirmed = new Set<string>();
  private userSinks = new Map<string, Set<UserEventSink>>();
  private deleting = new Set<string>();
  private deletingBranches = new Set<string>();
  private closing = false;

  constructor(store:Store,runner:Runner,hooks:ControllerHooks = {}) {
    this.store = store;
    this.runner = runner;
    this.hooks = hooks;
    runner.on('stderr',({id,appId,data})=>{
      if (this.workers.get(id)?.appId!==appId || typeof data!=='string' || data.length>1024*1024) return;
      this.emitStderr(appId,Buffer.from(data,'base64'));
    });
    runner.on('instanceStderr',(name:string,msg:any)=>{
      if (!msg || typeof msg.appId!=='string' || typeof msg.data!=='string' || msg.data.length>1024*1024) return;
      const instance=this.appInstances.get(msg.appId);
      if (instance?.runner===name && instance.id===msg.instanceId) this.appDiagnostic(msg.appId,msg.data);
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
      const appWideUsageEvent=event==='agent.usage.updated' && instanceId===undefined;
      if (!appWideUsageEvent) {
        const instance=this.appInstances.get(appId);
        if (!instance?.ready || instance.id!==instanceId || instance.runner!==name) return;
      }
      const feature=config.features.get(event);
      if (feature?.type!=='event' || feature.data && !feature.data(data) ||
          Buffer.byteLength(JSON.stringify({event,data}))>10*1024) return;
      this.route(appId,event,data,includeSelf ? undefined : ['!.',true]);
    });
    runner.on('exit', msg => this.exited(msg));
    runner.on('restarting', (name:string) => {
      this.runnersRestarting.add(name);
      this.stopStreams(undefined,name);
      for (const worker of this.workers.values()) if (worker.runnerType === name) this.retire(worker);
    });
    runner.on('lost', (issue:string, name?:string) => {
      if (this.closing) return;
      this.runnersDown.set(name ?? '*',String(issue));
      this.stopStreams(undefined,name);
      const ids = new Set<string>();
      for (const app of store.workingApps()) if (!name || this.config(app.id).runnerType === name) ids.add(app.id);
      for (const worker of [...this.workers.values()]) if (!name || worker.runnerType === name) {
        ids.add(worker.appId);
        this.release(worker);
      }
      for (const id of ids) {
        const app = store.get(id);
        if (!app) continue;
        if (!name || app.status === 'stopping' || this.config(id).runnerType === name)
          this.failApp(id,String(issue));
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
    for (const worker of this.workers.values()) this.retire(worker);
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
  isPersistentRunning(appId:string) { return this.appInstances.has(appId); }
  isCurrentExecutor(appId:string,id:string) {
    const worker=this.workers.get(id);
    return worker?.appId===appId && !worker.retiring &&
      this.appInstances.get(appId)?.id===worker.instanceId && this.store.get(appId)?.status==='working';
  }

  async runnerRestarted(name:string) {
    this.runnersDown.delete(name);
    this.runnersRestarting.delete(name);
    for (const worker of this.workers.values()) if (worker.runnerType===name) this.release(worker);
    for (const {id} of this.store.workingApps()) {
      const app=this.store.get(id);
      if (app?.status!=='working' || this.deleting.has(id) || this.config(id).runnerType!==name) continue;
      const previous=this.appInstances.get(app.id);
      if (previous?.runner===name) {
        previous.life.abort();
        this.appInstances.delete(app.id);
      }
      try {
        await this.startInstance(app,this.config(app.id),undefined,previous?.configuration);
        const current=this.appInstances.get(app.id);
        if (current) current.pending=previous?.pending;
        this.emitSystem(app.id,'$.app.restarted',{});
      } catch (error) {
        this.failApp(app.id,(error as Error).message);
      }
    }
  }

  private status(id:string,status:'working'|'stopping'|'stopped'|'error',issue?:string) {
    const previous = this.store.get(id);
    const previousStatus = previous?.status;
    const membership = previous?.type==='membership' && status!==previousStatus ? this.membershipState() : undefined;
    if (status!=='working') {
      this.stopStreams(id);
    }
    this.store.setStatus(id,status,issue);
    this.refreshStreams();
    if (previousStatus !== status) this.emitSystem(id,'$.lifecycle.statusChanged',{previousStatus,status});
    if (issue && issue !== previous?.lastIssue) {
      if (previous?.type==='app') this.appDiagnostic(id,issue);
      this.emitSystem(id,'$.app.lastIssueChanged',{});
    }
    if (membership) {
      this.emitMembershipChanges(membership);
      this.revalidateProfiles(false,true);
      this.invalidatePermissions(previous!.targetId!);
    }
  }
  private failApp(id:string,issue:string) {
    void this.stopInstance(id).catch(()=>{});
    this.restarting.delete(id);
    const status = this.store.get(id)?.status;
    if (status === 'working' || status === 'stopping') this.status(id,'error',issue);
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
    if (this.instanceStops.has(node.id)) throw Error('APP is stopping');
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
      life.signal.throwIfAborted();
      if (replacement) {
        this.applyManifest(node.id,replacement.manifest);
        this.hooks.instanceApplied?.(node.id,replacement.manifest);
      }
      this.status(node.id,'working');
      return {};
    } catch (error) {
      if (this.appInstances.get(node.id)===instance) {
        this.status(node.id,'stopping');
        try { await this.stopInstance(node.id); }
        catch { this.unconfirmed.add(node.id); }
        this.status(node.id,'error',String((error as Error).message ?? error));
      }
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
        instance.life.signal.throwIfAborted();
        Object.assign(instance,this.instanceSelectors(desired.configuration,instance.runner));
        instance.configuration=desired.configuration;
        this.applyManifest(node.id,desired.manifest);
        this.hooks.instanceApplied?.(node.id,desired.manifest);
        instance.pending=false;
      } else {
        await this.stopInstance(node.id,true);
        const current=this.store.get(node.id);
        if (current?.status!=='working' || this.deleting.has(node.id)) throw Error('APP restart interrupted by stop');
        await this.startInstance(current,prepared,{configuration:desired.configuration,manifest:desired.manifest});
      }
      this.emitSystem(node.id,'$.app.restarted',{});
      return {};
    } catch (error) {
      if (this.store.get(node.id)?.status==='working' && !this.deleting.has(node.id)) {
        this.manifestUpdateErrors.set(node.id,(error as Error).message);
        if (!sameRunner && !this.appInstances.has(node.id)) this.failApp(node.id,(error as Error).message);
      }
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
      if (this.appInstances.get(id)===instance) {
        const issue=(error as Error).message;
        this.manifestUpdateErrors.set(id,issue);
        this.appDiagnostic(id,issue);
      }
    });
    instance.updating=update;
    void update.finally(()=>{ if (instance.updating===update) instance.updating=undefined; });
  }

  async restoreAppInstances() {
    await Promise.all(this.store.workingApps().map(async node=>{
      if (this.appInstances.has(node.id)) return;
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
    const {profileId}=instance.security;
    const worker:Worker={id,appId,runnerType:runner,instanceId,profileId,shellCwd:cwd,
      retiring:false,requests:0,abort:new AbortController()};
    if (http!==undefined && (runner!=='process' || http!==true)) throw Error('Invalid APP HTTP executor');
    const job:Assignment={...instance.security,id,appId,runnerType:runner,from:appId,data:null,settings:{cwd},
      ...(http && {mode:'persistent'})};
    this.workers.set(id,worker);
    try {
      this.hooks.executorStart?.(job);
      if (callId!==undefined) this.assignInstanceCall(runner,appId,instanceId,id,callId);
      if (selectors!==undefined) instance.executorSelectors.set(id,this.namedSelectors('executor',id,selectors));
    }
    catch (error) { this.release(worker); throw error; }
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
    if (runner==='process') return {sandbox};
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
    const stopping=this.instanceStops.get(appId);
    if (stopping) return stopping;
    const instance=this.appInstances.get(appId);
    if (!instance) return;
    this.appInstances.delete(appId);
    instance.life.abort();
    for (const worker of this.workers.values()) if (worker.instanceId===instance.id) this.retire(worker);
    const completed=(async()=>{
      if (!instance.ready) await instance.configuring?.catch(()=>{});
      await this.hooks.instanceRequest?.(instance.runner,'stop',{appId,discardPending},undefined,15_000);
    })();
    this.instanceStops.set(appId,completed);
    try { await completed; }
    finally { this.instanceStops.delete(appId); }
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
  }
  private retire(worker:Worker) {
    if (worker.retiring) return;
    worker.retiring=true;
    worker.abort.abort();
    this.hooks.executorProfileRevoked?.(worker.id);
    this.hooks.executorRetire?.(worker.id,worker.appId);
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
  }

  private release(worker:Worker) {
    this.workers.delete(worker.id);
    const instance=this.appInstances.get(worker.appId);
    if (instance?.id===worker.instanceId) instance.executorSelectors.delete(worker.id);
    worker.abort.abort();
    this.hooks.executorExit?.(worker.id,worker.appId);
  }

  private exited({id,appId,issue}:{id:string;appId:string;issue?:string}) {
    const worker=this.workers.get(id);
    if (!worker || worker.appId!==appId) return;
    this.release(worker);
    if (issue) this.appDiagnostic(appId,issue);
  }

  async call(actor:string,params:any,signal?:AbortSignal,callerView?:FileView,context?:PermissionContext,
    onCallAllocated?:(callId:string)=>void):Promise<any> {
    return this.invoke(actor,params,signal,undefined,callerView,context,undefined,onCallAllocated);
  }
  streamFeature(actor:string,node:string,method:string,input:unknown,mode:'terminal'|'pipe',context?:PermissionContext,origin?:TerminalOrigin,viaMcp=false) {
    if (!this.store.contextAllows(actor,context,node,'methods',method,input)) throw Error('Permission denied');
    if (this.deleting.has(node)) throw Error('Node is being deleted');
    const app=this.store.get(node);
    if (app?.type==='app' && ['$.app.manifest.template.setup','$.app.stderr'].includes(method)) {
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
    return 'queue';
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
    throw Error('Unknown APP call');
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
    const runnerMethod=this.hooks.hasRunnerAppMethod?.(config.runnerType,method) && config.features.get(method)?.type==='method';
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
      const result=await this.hooks.runnerAppCall(config.runnerType,appId,method,data,signal,timeout);
      if (streamFeature.output && !streamFeature.output(result)) throw Error('Result does not match schema');
      return result;
    }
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
    worker.requests++;
    let response:{result?:unknown;error?:unknown};
    try {
      if (worker.retiring || worker.runnerType!=='process' && worker.profileId!==(this.store.get(appId)?.profile ?? undefined))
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
  private route(from:string,event:string,data:unknown,to?:Rule['node'],view?:EventGraph) {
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
    if (save) save(); else this.store.setManifest(appId,manifest);
    this.configs.set(appId,config);
    this.manifestUpdateErrors.delete(appId);
    if (changed) queueMicrotask(() => this.emitSystem(appId,'$.node.contractChanged',{}));
    this.refreshStreams();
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
    for (const {from,event,data,view} of events)
      this.route(from,event,data,undefined,view);
  }

  private async stopForDeletion(app:NodeRecord) {
    if (!this.appInstances.has(app.id) && !this.instanceStops.has(app.id)) return this.unconfirmed.has(app.id);
    this.status(app.id,'stopping');
    try {
      await this.stopInstance(app.id,true);
      this.status(app.id,'stopped');
      return false;
    } catch {
      this.unconfirmed.add(app.id);
      this.status(app.id,'error','APP instance stop could not be confirmed');
      return true;
    }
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
        for (const [stream,node] of this.readers) if (node===id) stream.cancel();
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
        } else if (method === '$.node.setIcon') {
          this.emitSystem(node.id,'$.node.iconChanged',managed.result);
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
        return this.startInstance(node,this.config(node.id));
      }
      this.status(node.id,'working');
      return {};
    }
    if (node.type === 'app') {
      switch (method) {
        case '$.app.get':
          return {lastIssue:node.lastIssue,...(node.profile && {profile:node.profile}),
            manifestChanged:!!this.appInstances.get(node.id)?.pending || (this.hooks.manifestChanged?.(node.id) ?? false),
            ...(this.hooks.manifestSelection?.(node.id)),
            manifestUpdateError:this.manifestUpdateErrors.get(node.id) ?? null};
        case '$.app.executors.get': {
          const instance=this.appInstances.get(node.id);
          if (!instance?.ready || !this.hooks.instanceRequest || this.hooks.hasExecutorSnapshot?.(instance.runner)===false)
            return {snapshot:null};
          return this.hooks.instanceRequest(instance.runner,'state',{appId:node.id},instance.life.signal,5000)
            .then(snapshot=>({snapshot:validateExecutorSnapshot(snapshot) ? snapshot : null}));
        }
        case '$.lifecycle.stop':
          if (node.status==='stopping' || (node.status==='stopped' && !this.appInstances.has(node.id))) return {};
          this.status(node.id,'stopping');
          return this.stopInstance(node.id,true).then(()=>{
            this.status(node.id,'stopped');
            return {};
          }).catch(error=>{
            this.unconfirmed.add(node.id);
            this.status(node.id,'error','APP instance stop could not be confirmed');
            throw error;
          });
        case '$.app.restart': {
          const instance=this.appInstances.get(node.id);
          if (node.status!=='working' || !instance?.ready) throw Error('APP is not working');
          return this.restartInstance(node,instance);
        }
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
