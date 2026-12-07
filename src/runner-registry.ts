import {tmpdir} from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import {processTemplates,processTemplateForm,generateProcessTemplate} from './process-templates.ts';
import { processRunConfigurationSchema } from './manifest.ts';
import { describeRunnerManifest, processManifestDocumentation } from './runner-manifest-schema.ts';
import type { FileView } from './file-delegations.ts';
import {pinProfileMcpPolicy} from './sandbox.ts';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { checkedEntrypoint, cliLaunchPlan, codexTerminalPlan, installationDirectory, preparedRelease, runnerContract, type ProfileCli, type RunnerDocument, type RunnerMethod } from './runner-installation.ts';
import { withRunnerLock } from '../scripts/runner-storage.mjs';
import { pathToFileURL } from 'node:url';
import { ProcessRunner, type Assignment, type InputRecord, type Sandbox } from './runner.ts';
import type { PermissionContext, Store } from './store.ts';
import { compilePolicySchema } from './policy-schema.ts';
import { ProfileMethods, profileMcpNetworkMethod, type ProfileReader } from './profile-methods.ts';

const operations = ['list','add','disable','enable','restart','delete'];
const registryMethods = operations.map(op=>'$.runners.'+op);
type Entry = {name:string; entrypoint:string|null; enabled:number; managed:number; previousEntrypoint:string|null};

export class RunnerRegistry extends EventEmitter {
  private profiles = new ProfileMethods();
  setProfileReader(reader:ProfileReader) { this.profiles.reader=reader; }
  profileFeatures() {
    const features=new Map<string,RunnerDocument | RunnerMethod>();
    for (const [runner,contract] of this.contracts) {
      if (!this.available(runner)) continue;
      for (const [key,document] of contract.profileDocuments)
        features.set(key ? runner+'.'+key : runner,document);
      if (contract.kind==='codex') features.set(runner+'.authorize.inherit',{
        type:'method',version:'1',description:'Use Codex authorization from another PROFILE.',
        schema:{input:{type:'object',properties:{profile:{type:'string',minLength:1}},required:['profile'],additionalProperties:false},
          output:{type:'object',additionalProperties:false}},
      });
    }
    for (const name of this.profiles.names()) {
      const separator=name.indexOf('.');
      const method=this.contracts.get(name.slice(0,separator))?.profileMethodDocs.get(name.slice(separator+1));
      features.set(name,method ?? {type:'method',version:'1',description:'Configure the registered runner on this profile.'});
    }
    return features;
  }
  private profileMcpCatalogs=new WeakMap<ProcessRunner,Map<string,string[]>>();
  supportsProfileMcp(name:string) { return this.contracts.get(name)?.profileMcp === true; }
  private profileMcpNames(runner:string, profile:string) {
    const host=this.hosts.get(runner);
    if (!host) return [];
    const catalog=this.profileMcpCatalogs.get(host);
    try { return [...new Set(this.store.profileChain(profile,runner).flatMap(id=>catalog?.get(id) ?? []))].sort(); }
    catch { return catalog?.get(profile) ?? []; }
  }
  private changedProfileMcp(runner:string, profile:string) {
    const profiles=this.store.db.prepare("SELECT id FROM nodes WHERE type='profile'").all();
    for (const {id} of profiles) {
      try {
        if (id===profile || this.store.profileChain(String(id),runner).includes(profile))
          this.emit('profileMcpChanged',id);
      } catch { /* An unavailable chain cannot select upstream servers. */ }
    }
  }
  profileCliFeatures(node?:string) {
    const features=new Map<string,ProfileCli>();
    const methods=new Set(this.profiles.names());
    for (const [runner,contract] of this.contracts) {
      if (!this.available(runner)) continue;
      for (const [key,feature] of contract.profileCli) {
        const name=runner+'.'+key;
        if (methods.has(name)) continue;
        if (!node || key!=='terminal' || !contract.profileMcp) { features.set(name,feature); continue; }
        const names=this.profileMcpNames(runner,node);
        const pappai={type:'boolean',title:'pappai',default:true};
        const choices=Object.fromEntries(names.map(name=>[name,{type:'boolean',title:name,default:false}]));
        const input={type:'object',additionalProperties:false,properties:{
          asAdministrator:{type:'boolean',title:'Run as administrator',default:false},
          mcp:{type:'object',title:'MCP',default:{pappai:true},additionalProperties:false,
            properties:{pappai,...choices}},
        }};
        features.set(name,{...feature,schema:{input}});
      }
    }
    return features;
  }
  templates() {
    return this.entries().flatMap(({name})=>this.available(name) ?
      (name==='process' ? processTemplates.map(t=>({...t,readManifest:true})) : this.contracts.get(name)?.templates ?? [])
        .map(t=>({...t,runner:name})) : []);
  }
  async templateForm(op:'createForm'|'generate',node:string,data:any,context:{manifest?:any;fileSource?:boolean;configuration?:string;readDenied?:boolean}) {
    if (data.runner==='process') return op==='createForm'
      ? processTemplateForm(data.template,context.manifest,context) : generateProcessTemplate(data.template,data.formData,context);
    const host=this.hosts.get(data.runner);
    if (!host || !this.available(data.runner)) throw Error('Runner unavailable');
    const profile=this.store.get(node)?.profile;
    const servers=profile ? this.profileMcpNames(data.runner,profile) : [];
    return host.adminCall('@template.'+op,{node,template:data.template,formData:data.formData,
      context:{...context,dictionary:true,mcpNames:servers}},undefined,30000);
  }
  async prepareCli(actor:string,node:string,method:string,input:unknown,signal?:AbortSignal) {
    const permitted=()=>this.store.allows(actor,node,method,input);
    if (!permitted()) throw Error('Permission denied');
    if (method==='$.app.manifest.template.setup') {
      const t=this.templates().find(t=>t.runner===(input as any)?.runner && t.template===(input as any)?.template && t.type==='cli');
      if (!t || this.store.get(node)?.type!=='app') throw Error('CLI template unavailable');
      const calls=['$.app.manifest.get','$.app.manifest.getApplied','$.app.manifest.set','$.app.runnerConfiguration.list','$.app.runnerConfiguration.get','$.app.runnerConfiguration.set','$.lifecycle.get'];
      if (t.runner==='process') return {node,template:true,files:[],calls,argv:['/usr/local/lib/pappai-proxy/node','--experimental-ffi','/usr/local/lib/pappai-proxy/setup.mjs',node,t.runner]};
      const host=this.hosts.get(t.runner)!;
      const reply=await host.adminCall('@template.setup',{node,template:t.template},signal,15000);
      if (!permitted() || !this.available(t.runner) || this.hosts.get(t.runner)!==host) throw Error('Template unavailable');
      return {...cliLaunchPlan(this.root,t.runner,reply),node,calls,template:true};
    }
    const [name,...parts]=method.split('.');
    const key=parts.join('.');
    if (key==='terminal' && this.isCodex(name)) throw Error('Codex terminal requires a USER launch context');
    const host=this.hosts.get(name), feature=this.profileCliFeatures().get(method);
    if (this.store.get(node)?.type!=='profile' || !feature || !host) throw Error('CLI feature unavailable');
    if (feature.schema?.input!==undefined && !compilePolicySchema(feature.schema.input)(input))
      throw Error('CLI input does not match schema');
    const reply=await host.adminCall('@cli.prepare',{feature:key,node,input},signal,15_000);
    if (!permitted()) throw Error('Permission denied');
    if (this.closing || this.hosts.get(name)!==host || !this.available(name) || signal?.aborted)
      throw Error('CLI launch cancelled');
    const plan=cliLaunchPlan(this.root,name,reply);
    // Existing authorization helpers import credentials and then display status.
    const calls=plan.calls ?? (key==='authorize' ? ['setup','status'] : []);
    return {...plan, calls:calls.map(key=>name+'.'+key), node};
  }
  async prepareCodexTerminal(user:string,node:string,method:string,admin:boolean,signal:AbortSignal,
    mcp?:Record<string,boolean>,mcpPolicy?:NonNullable<Sandbox>,profileMcpChain?:Assignment['profileMcpChain']) {
    const name=method.split('.')[0],host=this.hosts.get(name);
    const entry=this.entries().find(entry=>entry.name===name);
    if (method!==name+'.terminal' || !host || !entry?.managed || !entry.entrypoint ||
        !this.available(name) || this.contracts.get(name)?.kind!=='codex') throw Error('Codex terminal unavailable');
    const session=randomUUID();
    let closed=false;
    const close=()=>{
      if (closed) return;
      closed=true;
      signal.removeEventListener('abort',close);
      if (this.hosts.get(name)===host && !this.closing) {
        try {void host.adminCall('@terminal.close',{session},undefined,15000).catch(()=>{});} catch {}
      }
    };
    signal.throwIfAborted();
    signal.addEventListener('abort',close,{once:true});
    try {
      const managed=this.supportsProfileMcp(name);
      if (managed && !mcpPolicy) throw Error('Profile MCP policy unavailable');
      const profileAuthId=this.store.profileChain(node,name).at(-1);
      const reply=await host.adminCall('@terminal.prepare',{node,user,admin,session,...(profileAuthId!==node && {profileAuthId}),
        ...(managed && {mcp,mcpPolicy,profileMcpChain})},signal,15000);
      signal.throwIfAborted();
      if (this.hosts.get(name)!==host || !this.available(name)) throw Error('Codex terminal unavailable');
      return {...codexTerminalPlan(entry.entrypoint,reply,session),admin,close};
    } catch(error) {close();throw error;}
  }
  profileCall(actor:string,profileId:string,method:string,data:unknown,workerId?:string,signal?:AbortSignal,timeoutMs?:number,callerView?:FileView,context?:PermissionContext,authorize?:()=>void) {
    const [runner,...parts]=method.split('.');
    if (parts.join('.')==='authorize.inherit' && this.available(runner) && this.contracts.get(runner)?.kind==='codex') {
      authorize?.();
      signal?.throwIfAborted();
      if (!data || typeof data!=='object' || Object.keys(data).length!==1 ||
          !('profile' in data) || typeof data.profile!=='string') throw Error('Expected a source PROFILE ID');
      this.store.setProfileInheritance(profileId,runner,data.profile);
      this.changedProfileMcp(runner,profileId);
      return Promise.resolve({});
    }
    const policy=this.supportsProfileMcp(runner) && profileMcpNetworkMethod(parts.join('.'))
      ? pinProfileMcpPolicy(this.store.profileMcpPolicy(profileId,actor,context,callerView?.sandbox ?? undefined),callerView?.mountSources) : undefined;
    return this.profiles.call(actor,profileId,method,data,workerId,signal,timeoutMs,callerView,context,authorize,policy);
  }
  private store:Store;
  private hosts=new Map<string,ProcessRunner>();
  readonly initialized:Promise<void>;
  private owners=new Map<string,{host:ProcessRunner; app:string}>();
  private busy=new Set<string>();
  private closing=false;
  private root:string;
  private contracts=new Map<string,ReturnType<typeof runnerContract>>();
  constructor(store:Store,root='/run/pappai/private/runners') {
    super();
    this.root=resolve(root);
    this.store=store;
    store.db.exec(`CREATE TABLE IF NOT EXISTS installed_runners(name TEXT PRIMARY KEY,entrypoint TEXT,enabled INTEGER NOT NULL);
      INSERT OR IGNORE INTO installed_runners VALUES('process',NULL,1);
      CREATE TABLE IF NOT EXISTS runner_settings_schemas(
        name TEXT PRIMARY KEY REFERENCES installed_runners(name) ON DELETE CASCADE, schema TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runner_host_configs(
        name TEXT PRIMARY KEY REFERENCES installed_runners(name) ON DELETE CASCADE, config TEXT NOT NULL)`);
    store.db.exec(`CREATE TABLE IF NOT EXISTS runner_installations(
      name TEXT PRIMARY KEY REFERENCES installed_runners(name) ON DELETE CASCADE, previousEntrypoint TEXT)`);
    this.initialized=Promise.all(this.entries().filter(entry=>entry.enabled).map(async entry=>{
      if (entry.managed) this.busy.add(entry.name);
      try { await this.start(entry); }
      catch(error) {
        await this.stopHost(entry.name);
        if (!this.closing) this.emit('lost',String(error),entry.name);
      } finally { if (entry.managed) this.busy.delete(entry.name); }
    })).then(()=>{});
  }
  private entries() { return this.store.db.prepare(`SELECT r.*, i.previousEntrypoint, i.name IS NOT NULL AS managed
    FROM installed_runners r LEFT JOIN runner_installations i ON i.name=r.name ORDER BY r.name`).all() as Entry[]; }
  has(name:string) { return !!this.store.db.prepare('SELECT 1 FROM installed_runners WHERE name=?').get(name); }
  validateSettings(name:string,settings:unknown) {
    const row=this.store.db.prepare('SELECT schema FROM runner_settings_schemas WHERE name=?').get(name);
    if (row && !compilePolicySchema(JSON.parse(String(row.schema)))(settings))
      throw Error('Settings do not match registered runner schema');
  }
  manifestSchema(name:string) {
    const runner=this.configurations().find(runner=>runner.name===name);
    if (!runner) throw Error('Runner unavailable: '+name);
    const contract=this.contracts.get(name);
    return describeRunnerManifest(name,runner.schema,name==='process' || contract?.appInstances===true,
      name==='process' ? processManifestDocumentation : contract?.manifestDocumentation,runner.options);
  }
  configurations() {
    return this.entries().filter(entry=>this.available(entry.name)).flatMap(({name})=>{
      const contract=this.contracts.get(name);
      const schema=name==='process' ? processRunConfigurationSchema : contract?.runConfigurationSchema;
      return schema ? [{name,schema,appMethods:Object.fromEntries(contract?.appMethods ?? []),
        appDocuments:Object.fromEntries(contract?.appDocuments ?? []),
        persistentAppMethods:Object.fromEntries(Array.from(contract?.persistentAppMethods ?? [],([key,{settingsKeys,...feature}])=>[key,feature])),
        persistentFeatures:contract?.persistentFeatures,conditionalPersistentFeatures:contract?.conditionalPersistentFeatures,
        instanceFeatures:contract?.instanceFeatures,conditionalInstanceFeatures:contract?.conditionalInstanceFeatures,
        kind:contract?.kind,options:contract?.configurationOptions}] : [];
    });
  }
  available(name:string) { return this.hosts.has(name) && !this.busy.has(name); }
  instanceRequest(runner:string,operation:string,data:unknown,signal:AbortSignal|undefined,timeoutMs:number) {
    const host=this.hosts.get(runner);
    if (!host || !this.available(runner) || !this.contracts.get(runner)?.appInstances)
      throw Error('Runner does not support APP instances');
    return host.adminCall('@instance.'+operation,data,signal,timeoutMs);
  }
  get pid() { return this.hosts.get('process')?.pid; }
  private async start(entry:Entry) {
    const row=this.store.db.prepare('SELECT config FROM runner_host_configs WHERE name=?').get(entry.name);
    const directory=entry.managed ? installationDirectory(this.root,entry.name) : '';
    if (entry.managed) checkedEntrypoint(this.root,entry.name,entry.entrypoint);
    const inventory=entry.entrypoint ? mkdtempSync(join(tmpdir(),'pappai-node-inventory-')) : undefined;
    const discard=()=>{ if (inventory) rmSync(inventory,{recursive:true,force:true}); };
    let host:ProcessRunner;
    try {
      const file=inventory && join(inventory,'nodes.json');
      if (file) {
        const ids=this.store.db.prepare("SELECT id,type FROM nodes WHERE type IN ('app','profile')").all();
        writeFileSync(file,JSON.stringify({
          apps:ids.filter(row=>row.type==='app').map(row=>row.id),
          profiles:ids.filter(row=>row.type==='profile').map(row=>row.id),
        }),{mode:0o600});
      }
      host=new ProcessRunner(entry.entrypoint ? pathToFileURL(entry.entrypoint) : undefined,String(row?.config ?? '{}'),entry.name,directory,file);
    } catch (error) {
      discard();
      throw error;
    }
    const discardTimer=inventory && setTimeout(discard,30_000);
    if (discardTimer) discardTimer.unref();
    const discardInventory=()=>{ if (discardTimer) clearTimeout(discardTimer); discard(); };
    host.once('runnerReady',discardInventory);
    host.once('lost',discardInventory);
    host.once('closing',discardInventory);
    this.hosts.set(entry.name,host);
    const mcpCatalog=new Map<string,string[]>();
    this.profileMcpCatalogs.set(host,mcpCatalog);
    host.on('profileMcpCatalog',payload=>{
      const {node,names}=payload ?? {};
      if (this.hosts.get(entry.name)!==host || !this.supportsProfileMcp(entry.name) || typeof node!=='string' ||
          this.store.get(node)?.type!=='profile' || !Array.isArray(names) || names.length>64 ||
          !names.every(name=>typeof name==='string' && name!=='pappai' && name!=='constructor' && /^[a-z][a-z0-9_-]{0,47}$/.test(name))) return;
      const sorted=[...new Set<string>(names)].sort();
      if (isDeepStrictEqual(mcpCatalog.get(node) ?? [],sorted)) return;
      if (sorted.length) mcpCatalog.set(node,sorted); else mcpCatalog.delete(node);
      this.changedProfileMcp(entry.name,node);
    });
    if (entry.entrypoint) {
      this.profiles.attach(entry.name,host);
      host.once('profileMethods',()=>{
        if (!this.busy.has(entry.name)) this.emit('catalogChanged');
      });
    }
    for(const event of ['request','started','written','steered','reply','stderr','exit']) host.on(event,msg=>{
      const key=msg?.workerId ?? msg?.id;
      const owner=this.owners.get(key);
      if(!owner || owner.host!==host || owner.app!==msg.appId) return;
      if(event==='exit') this.owners.delete(key);
      this.emit(event,msg);
    });
    host.on('appEvent',msg=>{
      if (this.hosts.get(entry.name)!==host || !this.available(entry.name)) return;
      const contract=this.contracts.get(entry.name);
      if (typeof msg.event!=='string' ||
          ![contract?.persistentFeatures,contract?.instanceFeatures,...Object.values(contract?.conditionalInstanceFeatures ?? {})]
            .some(features=>features && Object.hasOwn(features,msg.event))) return;
      this.emit('appEvent',entry.name,msg);
    });
    host.on('instanceExecutor',(msg:any)=>{
      if (this.hosts.get(entry.name)!==host || !this.available(entry.name) || !this.contracts.get(entry.name)?.appInstances) return;
      if (!msg || typeof msg.id!=='string' || typeof msg.appId!=='string') return;
      const reply=(result:unknown,error?:string)=>{
        try { host.profileSend({type:'instanceExecutorReply',id:msg.id,result,error}); } catch { /* Runner disconnected. */ }
      };
      if (this.owners.has(msg.id)) return reply(undefined,'Executor ID already in use');
      this.owners.set(msg.id,{host,app:msg.appId});
      if (!this.listenerCount('instanceExecutor')) {
        this.owners.delete(msg.id);
        return reply(undefined,'Executor setup unavailable');
      }
      this.emit('instanceExecutor',entry.name,msg,(result:unknown,error?:string)=>{
        if (error!==undefined) this.owners.delete(msg.id);
        reply(result,error);
      });
    });
    host.on('instanceSelectors',(msg:any)=>{
      if (this.hosts.get(entry.name)!==host || !this.available(entry.name) || !this.contracts.get(entry.name)?.appInstances ||
          !msg || typeof msg.id!=='string' || typeof msg.appId!=='string') return;
      this.emit('instanceSelectors',entry.name,msg,(result:unknown,error?:string)=>{
        try { host.profileSend({type:'instanceExecutorReply',id:msg.id,result,error}); } catch { /* Runner disconnected. */ }
      });
    });
    host.on('instanceCallAssign',(msg:any)=>{
      if (this.hosts.get(entry.name)!==host || this.owners.get(msg?.workerId)?.host!==host ||
          !this.available(entry.name) || typeof msg.id!=='string') return;
      this.emit('instanceCallAssign',entry.name,msg,(result:unknown,error?:string)=>{
        try { host.profileSend({type:'instanceExecutorReply',id:msg.id,result,error}); } catch { /* Runner disconnected. */ }
      });
    });
    host.once('lost',(issue:string)=>{
      if(this.hosts.get(entry.name)!==host) return;
      this.hosts.delete(entry.name);
      this.forget(host);
      this.contracts.delete(entry.name);
      if (!this.busy.has(entry.name)) {
        this.emit('lost',issue,entry.name);
        this.emit('catalogChanged');
      }
      void this.closeHost(host);
    });
    if (!entry.managed && entry.name!=='process') {
      host.once('runnerReady',payload=>{
        try { this.contracts.set(entry.name,runnerContract(payload)); }
        catch { /* Older runners need no readiness contract. */ }
      });
      return;
    }
    await new Promise<void>((accept,reject)=>{
      const finish=(error?:Error)=>{
        clearTimeout(timer);
        host.off('runnerReady',ready);
        host.off('lost',lost);
        host.off('closing',lost);
        if (error) reject(error); else accept();
      };
      const lost=()=>finish(Error('Runner exited before declaring readiness'));
      const ready=(payload:unknown)=>{
        try { this.contracts.set(entry.name,runnerContract(payload)); finish(); }
        catch(error) { finish(error as Error); }
      };
      const timer=setTimeout(()=>finish(Error('Runner readiness timed out')),15_000);
      host.once('runnerReady',ready);
      host.once('lost',lost);
      host.once('closing',lost);
    });
  }
  private forget(host:ProcessRunner) {
    this.profiles.detach(host);
    for (const [key,owner] of this.owners) if(owner.host===host) this.owners.delete(key);
  }
  private async closeHost(host:ProcessRunner) {
    this.profiles.detach(host);
    const timer=setTimeout(()=>{ if(host.pid) try { process.kill(host.pid,'SIGKILL'); } catch {} },15_000);
    try { await host.close(); } finally { clearTimeout(timer); this.forget(host); }
  }
  dispatch(job:Assignment) {
    const name=job.runnerType ?? 'process';
    const host=this.hosts.get(name);
    if(this.closing || !host || this.busy.has(name)) throw Error('Runner unavailable: '+name);
    this.owners.set(job.id,{host,app:job.appId});
    try { host.dispatch(job); } catch(error) { this.owners.delete(job.id); throw error; }
  }
  private host(id:string) {
    const owner=this.owners.get(id);
    if(!owner) throw Error('Executor unavailable');
    return owner.host;
  }
  deliver(id:string,item:InputRecord) { this.host(id).deliver(id,item); }
  notify(id:string,item:object) { this.host(id).notify(id,item); }
  respond(id:string,request:string,data:{result?:unknown;error?:unknown}) { this.host(id).respond(id,request,data); }
  rejectReply(call:string,message:string,id=call) { this.owners.get(id)?.host.rejectReply(call,message,id); }
  stop(id:string) { this.owners.get(id)?.host.stop(id); }

  system(actor:string,target:string,method:string,data:any,context?:PermissionContext) {
    if(target!=='~' || !registryMethods.includes(method)) return {handled:false};
    const authorize=()=>{
      if(actor!=='~' && this.store.get(actor)?.type!=='user' && method!=='$.runners.list')
        throw Error('Runner management requires an administrator user');
      if(!this.store.contextAdmin(actor,context) || !this.store.contextAllows(actor,context,target,'methods',method,data))
        throw Error('Permission denied');
    };
    authorize();
    return {handled:true,result:this.operation(method.slice('$.runners.'.length),data,authorize)};
  }
  isCodex(name:string) { return this.contracts.has(name) ? this.contracts.get(name)?.kind==='codex' : name==='codex'; }
  workspaceFeatures() {
    const methods=new Map<string,RunnerMethod>();
    for (const [name,contract] of this.contracts) if (!this.busy.has(name))
      for (const [method,feature] of contract.methods) methods.set('runners.'+name+'.'+method,feature);
    return methods;
  }
  hasAppMethod(name:string,method:string,persistent=false) {
    const contract=this.contracts.get(name);
    return !!(contract?.appMethods.has(method) || persistent && contract?.persistentAppMethods.has(method));
  }
  async cleanupNodes(apps:string[],profiles:string[],defer:boolean):Promise<string[]> {
    const pending=await Promise.all(this.entries().filter(entry=>entry.entrypoint).map(async entry=>{
      const host=this.hosts.get(entry.name);
      if (!host || !this.available(entry.name) || !this.contracts.get(entry.name)?.nodeCleanup)
        return entry.name;
      if (!apps.length && !profiles.length) return defer ? entry.name : undefined;
      try {
        await host.adminCall('@node.cleanup',{apps,profiles},undefined,10_000);
        return defer ? entry.name : undefined;
      } catch {
        return entry.name;
      }
    }));
    return pending.filter((name):name is string=>name!==undefined);
  }

  async appCall(name:string,appId:string,method:string,data:unknown,signal:AbortSignal|undefined,timeoutMs:number,
    persistent=false,settings?: (keys:string[])=>Record<string,unknown>) {
    const host=this.hosts.get(name);
    if (!host || !this.available(name) || !this.hasAppMethod(name,method,persistent)) throw Error('Runner APP method unavailable');
    const keys=persistent ? this.contracts.get(name)?.persistentAppMethods.get(method)?.settingsKeys : undefined;
    return host.adminCall('@app.call',{appId,method,data,...(keys && {settings:settings?.(keys)})},signal,timeoutMs);
  }
  async workspaceCall(actor:string,method:string,data:unknown,signal?:AbortSignal,timeoutMs=600_000) {
    if ((actor!=='~' && this.store.get(actor)?.type!=='user') || !this.store.isAdmin(actor) || !this.store.allows(actor,'~',method,data)) throw Error('Permission denied');
    const [,name,...parts]=method.split('.');
    const local=parts.join('.');
    const feature=this.contracts.get(name)?.methods.get(local),host=this.hosts.get(name);
    if (!host || !feature || this.busy.has(name)) throw Error('Runner method unavailable');
    if (!Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>86_400_000) throw Error('Invalid timeout');
    if (feature.schema?.input!==undefined && !compilePolicySchema(feature.schema.input)(data)) throw Error('Input does not match schema');
    const result=await host.adminCall(local,data,signal,timeoutMs);
    if (feature.schema?.output!==undefined && !compilePolicySchema(feature.schema.output)(result)) throw Error('Result does not match schema');
    return result;
  }
  private async stopHost(name:string) {
    const host=this.hosts.get(name);
    this.hosts.delete(name);
    this.contracts.delete(name);
    if (host) await this.closeHost(host);
  }
  private persistSchema(name:string) {
    const schema=this.contracts.get(name)?.settingsSchema;
    if (schema===undefined) this.store.db.prepare('DELETE FROM runner_settings_schemas WHERE name=?').run(name);
    else this.store.db.prepare('INSERT OR REPLACE INTO runner_settings_schemas VALUES(?,?)').run(name,JSON.stringify(schema));
  }
  private async operation(op:string,data:any,authorize:()=>void) {
    const entries=this.entries();
    if(op==='list') return entries.map(entry=>{
      const row=this.store.db.prepare('SELECT schema FROM runner_settings_schemas WHERE name=?').get(entry.name);
      const source=entry.managed && preparedRelease(join(this.root,entry.name),entry.entrypoint)?.source;
      const declaration=this.configurations().find(runner=>runner.name===entry.name);
      return {name:entry.name,...(declaration && {runConfigurationSchema:declaration.schema}),entrypoint:entry.entrypoint,enabled:!!entry.enabled,available:this.available(entry.name),
        previousEntrypoint:entry.previousEntrypoint,...(source && {source}),...(row && {settingsSchema:JSON.parse(String(row.schema))})};
    });
    const {name}=data;
    if(typeof name!=='string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw Error('Invalid runner name');
    if(Object.keys(data).some(key=>key!=='name' && !(key==='entrypoint' && ['restart','add'].includes(op))))
      throw Error('Unexpected runner argument');
    if(this.closing || this.busy.has(name)) throw Error('Runner operation in progress');
    const entry=entries.find(e=>e.name===name);
    if(op==='add' && entry) throw Error('Runner already installed');
    if(op!=='add' && !entry) throw Error('Unknown runner');
    if(name==='process' && (op==='delete' || data.entrypoint!==undefined)) throw Error('Built-in runner cannot be removed or replaced');
    this.busy.add(name);
    try {
      const work=()=>{ authorize(); return this.change(op,name,entry,data.entrypoint); };
      if (entry?.managed || op==='add' || data.entrypoint!==undefined) return await withRunnerLock(this.root,name,work);
      return await work();
    } finally { this.busy.delete(name); this.emit('configurationsChanged'); }
  }
  private async change(op:string,name:string,entry:Entry|undefined,path:unknown) {
    const db=this.store.db;
    const nextPath=op==='add' || path!==undefined ? checkedEntrypoint(this.root,name,path) : undefined;
    if (!entry) {
      const candidate={name,entrypoint:nextPath!,enabled:1,managed:1,previousEntrypoint:null};
      try {
        await this.start(candidate);
        db.exec('SAVEPOINT add_runner');
        try {
          db.prepare('INSERT INTO installed_runners VALUES(?,?,1)').run(name,candidate.entrypoint);
          db.prepare('INSERT INTO runner_installations(name) VALUES(?)').run(name);
          this.persistSchema(name);
          db.exec('RELEASE add_runner');
        } catch(error) { db.exec('ROLLBACK TO add_runner; RELEASE add_runner'); throw error; }
      } catch(error) { await this.stopHost(name); throw error; }
      this.busy.delete(name);
      this.emit('restarted',name);
      return {};
    }
    if (op==='enable' && this.hosts.has(name)) return {};
    if (op==='disable' || op==='delete') {
      this.emit('lost','Runner '+(op==='delete'?'removed':'disabled'),name);
      await this.stopHost(name);
      if (op==='disable') db.prepare('UPDATE installed_runners SET enabled=0 WHERE name=?').run(name);
      else {
        let removed:string|undefined;
        const directory=join(this.root,name);
        if(entry.managed && existsSync(directory)) {
          installationDirectory(this.root,name);
          removed=join(this.root,'.removed-'+randomUUID());
          renameSync(directory,removed);
        }
        try { db.prepare('DELETE FROM installed_runners WHERE name=?').run(name); }
        catch(error) { if (removed) renameSync(removed,directory); throw error; }
        if (removed) rmSync(removed,{recursive:true,force:true});
      }
      return {};
    }
    this.emit('restarting',name);
    await this.stopHost(name);
    const switching=nextPath!==undefined && nextPath!==entry.entrypoint;
    const candidate={...entry,entrypoint:nextPath ?? entry.entrypoint,managed:nextPath===undefined ? entry.managed : 1};
    try {
      await this.start(candidate);
      db.exec('SAVEPOINT select_runner');
      try {
        db.prepare('UPDATE installed_runners SET enabled=1,entrypoint=? WHERE name=?').run(candidate.entrypoint,name);
        if (candidate.managed) {
          if (switching) db.prepare('INSERT OR REPLACE INTO runner_installations(name,previousEntrypoint) VALUES(?,?)').run(name,entry.managed ? entry.entrypoint : null);
          this.persistSchema(name);
        }
        db.exec('RELEASE select_runner');
      } catch(error) {db.exec('ROLLBACK TO select_runner; RELEASE select_runner'); throw error;}
    } catch(error) {
      await this.stopHost(name);
      if (switching && entry.enabled) {
        try { await this.start(entry); }
        catch(rollback) {
          await this.stopHost(name);
          this.emit('lost','Runner rollback failed',name);
          throw Error(String(error)+'; rollback failed: '+String(rollback));
        }
        this.busy.delete(name);
        this.emit('restarted',name);
      } else this.emit('lost',String(error),name);
      throw error;
    }
    this.busy.delete(name);
    this.emit('restarted',name);
    if (switching && entry.previousEntrypoint) {
      const directory=join(this.root,name);
      const old=preparedRelease(directory,entry.previousEntrypoint);
      // Both entrypoints can point into the same prepared release.
      if (old && ![entry.entrypoint,nextPath].some(p=>p?.startsWith(old.release+sep)))
        rmSync(old.release,{recursive:true,force:true});
    }
    return {};
  }
  async close() {
    this.closing=true;
    await Promise.all([...this.hosts.values()].map(host=>this.closeHost(host)));
    this.hosts.clear();
  }
}
