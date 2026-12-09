import { closeSync, fstatSync, readSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openReadFile } from './file-view.ts';
import { compilePolicySchema } from './policy-schema.ts';
import {launchOptions,optionState,setOptions,validateNamedManifest,type Declarations,type RunPair,type StoredOptions} from './manifest-options.ts';
import {validateOptionReferences} from './manifest-pattern.ts';
import { sandboxPrivateTmp } from './sandbox.ts';
import type { NodeRecord, PermissionContext, Store } from './store.ts';
import { callerFileView, type FileView } from './file-delegations.ts';
import { validateProcessRoutes } from './process-configuration.ts';

function unconfigured() {
  return {configuration:'',run:{type:'unconfigured',settings:{features:{}}},executors:{mode:'oneShot'}};
}
type Origin = {runner:string;template:string};
type Source = {manifest: any; templates?:Record<string,Origin>} | {file: string};
type CallerFileAccess = {allows:(name:string,actual:string)=>boolean; mounts?:ReadonlyMap<string,number>};
type Hooks = {
  configurations?(): {name:string;schema:unknown;appMethods?:Record<string,unknown>;appDocuments?:Record<string,unknown>;
    instanceFeatures?:Record<string,unknown>;conditionalInstanceFeatures?:Record<string,Record<string,unknown>>;
    options?:Declarations; kind?:string}[];
  isPersistentRunning(id: string): boolean;
  apply(id: string, manifest: any): void;
  changed(id: string): void;
  created?(id: string): void;
  failed(id: string, issue: string): void;
};

function object(value: any) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function fields(value: any, names: string[]) {
  if (!object(value) || Object.keys(value).some(key => !names.includes(key)))
    throw Error('Unexpected manifest source field');
}
function savedSource(value: any, previous: Source | undefined): Source {
  fields(value, Object.hasOwn(value ?? {}, 'manifest') ? ['manifest','templates'] : ['file']);
  const source:Source = structuredClone(value);
  if ('manifest' in source && (source.templates !== undefined || previous && 'manifest' in previous && previous.templates)) {
    const declared = source.templates;
    const prior = previous && 'manifest' in previous ? previous.templates : undefined;
    const configurations = source.manifest;
    if (declared !== undefined) {
      if (!object(declared) || Object.keys(declared).length>64) throw Error('Invalid template origins');
      for (const [configuration, origin] of Object.entries(declared)) {
        fields(origin,['runner','template']);
        if (!Object.hasOwn(configurations ?? {},configuration) ||
            typeof origin.runner!=='string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(origin.runner) ||
            typeof origin.template!=='string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(origin.template))
          throw Error('Invalid template origin');
      }
    }
    const origins = Object.entries({...prior,...declared}).filter(([key])=>Object.hasOwn(configurations ?? {},key));
    if (origins.length) source.templates=Object.fromEntries(origins);
    else delete source.templates;
  }
  if (!('manifest' in source)) {
    if (typeof source.file !== 'string' || !isAbsolute(source.file) || source.file.includes('\0') ||
        source.file.split(/[\\/]/).includes('..')) throw Error('Expected an absolute manifest file');
  }
  return source;
}
function readJSON(path: string, allows: (path: string)=>boolean, mounts?:ReadonlyMap<string,number>) {
  const fd = openReadFile(path, allows,mounts);
  try {
    const size = fstatSync(fd).size;
    if (size > 1024 * 1024) throw Error('Manifest exceeds 1 MiB');
    const buffer = Buffer.alloc(size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (!count) break;
      bytes += count;
    }
    if (bytes !== size) throw Error('Manifest changed during read');
    try { return JSON.parse(buffer.toString('utf8',0,bytes)); }
    catch { throw Error('Manifest contains invalid JSON'); }
  } finally { closeSync(fd); }
}

export class ManifestSources {
  private store: Store;
  private hooks: Hooks;
  private watches = new Map<string,{ids: Set<string>; timer: NodeJS.Timeout}>();
  private watched = new Map<string,string>();
  private pending = new Map<string,any>();
  constructor(store: Store, hooks: Hooks) {
    this.store = store;
    this.hooks = hooks;
    store.db.exec(`CREATE TABLE IF NOT EXISTS app_run_choices(appId TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      configuration TEXT, runner TEXT, authority TEXT, options TEXT NOT NULL DEFAULT '{}') STRICT`);
    store.db.exec('CREATE TABLE IF NOT EXISTS manifest_sources(appId TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, source TEXT NOT NULL, allowLinks INTEGER NOT NULL) STRICT');
  }
  private setAuthority(id:string,actor:string,context?:PermissionContext) {
    this.store.db.prepare(`INSERT INTO app_run_choices(appId,authority) VALUES(?,?)
      ON CONFLICT(appId) DO UPDATE SET authority=excluded.authority`).run(id,JSON.stringify({actor,context}));
  }
  private authorizedPair(id:string,pair:RunPair) {
    const row=this.store.db.prepare('SELECT authority FROM app_run_choices WHERE appId=?').get(id);
    if (!row?.authority) return false;
    const {actor,context,clone}=JSON.parse(String(row.authority));
    if (clone) return clone.configuration===pair.configuration && clone.runner===pair.runner;
    return this.store.contextAllows(actor,context,id,'methods','$.app.runnerConfiguration.set',pair);
  }
  private storedOptions(id:string):StoredOptions {
    const row=this.store.db.prepare('SELECT options FROM app_run_choices WHERE appId=?').get(id);
    return JSON.parse(String(row?.options ?? '{}'));
  }
  private retainSensitivity(id:string,declarations:any) {
    const saved=this.storedOptions(id);
    let changed=false;
    for (const [key,local] of Object.entries(saved)) {
      if (!local.secret && Object.hasOwn(declarations,key) && declarations[key].secret) {
        local.secret=true;
        changed=true;
      }
    }
    if (changed) this.store.db.prepare('UPDATE app_run_choices SET options=? WHERE appId=?').run(JSON.stringify(saved),id);
    return saved;
  }
  diagnosticSecrets(id:string) {
    return Object.values(this.storedOptions(id)).filter(entry=>entry.secret && entry.value).map(entry=>entry.value);
  }
  private selected(id:string):RunPair|null {
    const row=this.store.db.prepare('SELECT configuration,runner FROM app_run_choices WHERE appId=?').get(id);
    return row?.configuration ? {configuration:String(row.configuration),runner:String(row.runner)} : null;
  }
  private select(id:string,pair:RunPair) {
    this.store.db.prepare(`INSERT INTO app_run_choices(appId,configuration,runner) VALUES(?,?,?)
      ON CONFLICT(appId) DO UPDATE SET configuration=excluded.configuration,runner=excluded.runner`)
      .run(id,pair.configuration,pair.runner);
  }
  private matches(raw:any) {
    const pairs:RunPair[]=[];
    const runners=this.hooks.configurations?.() ?? [];
    for (const [configuration,variant] of Object.entries<any>(raw)) {
      const candidate={settings:variant.settings};
      for (const runner of runners) {
        if (!compilePolicySchema(runner.schema)(candidate)) continue;
        const pair = {configuration,runner:runner.name};
        try { validateOptionReferences(variant.settings, this.declarations(raw, pair)); }
        catch { continue; }
        pairs.push(pair);
      }
    }
    return pairs;
  }

  private declarations(raw:any, pair:RunPair|null):Declarations {
    if (!pair || !Object.hasOwn(raw,pair.configuration)) return {};
    const own:Declarations = raw[pair.configuration].options ?? {};
    const provided = this.hooks.configurations?.().find(runner=>runner.name===pair.runner)?.options ?? {};
    if (Object.keys(own).some(key=>Object.hasOwn(provided,key))) throw Error('Duplicate APP option declaration');
    return {...provided,...own};
  }
  private source(node: NodeRecord): Source {
    const row = this.store.db.prepare('SELECT source FROM manifest_sources WHERE appId=?').get(node.id);
    return row ? JSON.parse(String(row.source)) : {manifest:{}};
  }
  private file(id: string, path: string) {
    if (this.store.sandbox(id) === null) return {path,logical:(name:string)=>name,
      allows:(name:string)=>this.store.allowsFile(id,name,false)};
    const temporary = path.startsWith('/tmp/') ? sandboxPrivateTmp(id) : undefined;
    const host = temporary ? join(temporary,path.slice(5)) : path;
    const logical=(name:string)=>temporary && name.startsWith(temporary + sep) ? '/tmp/' + name.slice(temporary.length + 1) : name;
    return {path:host,logical,allows:(name:string)=>{
      if (logical(name)!==name) return this.store.allowsFile(id,logical(name),false);
      if (name === '/tmp' || name.startsWith('/tmp/')) return false;
      return this.store.allowsFile(id,name,false);
    }};
  }
  private read(id: string, source: Source, allowLinks: boolean,caller?:CallerFileAccess) {
    if ('manifest' in source) return source.manifest;
    const path=source.file;
    try {
      const file = this.file(id,path);
      return readJSON(file.path, name=>(allowLinks || name === file.path) && file.allows(name) &&
        (!caller || caller.allows(file.logical(name),name)), path.startsWith('/tmp/') ? undefined : caller?.mounts);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw Error('Manifest file not found');
      if (code) throw Error('Manifest file unavailable');
      throw error;
    }
  }
  private raw(node:NodeRecord,caller?:CallerFileAccess) {
    const row=this.store.db.prepare('SELECT source,allowLinks FROM manifest_sources WHERE appId=?').get(node.id);
    const source:Source=row ? JSON.parse(String(row.source)) : {manifest:{}};
    return {source,raw:this.read(node.id,source,!!row?.allowLinks,caller)};
  }
  private namedApplied(id:string,raw:any,canSelect=(pair:RunPair)=>this.authorizedPair(id,pair)) {
    validateNamedManifest(raw);
    const pairs=this.matches(raw);
    let selected=this.selected(id);
    if (!selected && pairs.length===1 && canSelect(pairs[0])) {
      selected=pairs[0]; this.select(id,selected);
    }
    const found=selected && pairs.find(p=>p.runner===selected.runner && p.configuration===selected.configuration);
    if (!found) return unconfigured();
    const variant=raw[found.configuration];
    this.retainSensitivity(id,this.declarations(raw,found));
    const contract=this.hooks.configurations?.().find(r=>r.name===found.runner);
    const settings=variant.settings;
    if (found.runner==='process') validateProcessRoutes(settings);
    let features={...settings.features};
    const conditional=(groups?:Record<string,Record<string,unknown>>)=>Object.assign({},...Object.entries(groups ?? {})
      .filter(([flag])=>Object.hasOwn(settings,flag) && settings[flag]===true).map(([,group])=>group));
    for (const [name,feature] of Object.entries({...contract?.instanceFeatures,...conditional(contract?.conditionalInstanceFeatures)})) {
      if (Object.hasOwn(features,name)) throw Error('Configuration overrides a runner APP feature: '+name);
      features[name]=feature;
    }
    const appMethods=contract?.appMethods ?? {};
    for (const [name, feature] of Object.entries(appMethods)) {
      if (Object.hasOwn(features,name)) throw Error('Configuration overrides a runner APP method: '+name);
      features[name]=feature;
    }
    for (const [name, feature] of Object.entries(contract?.appDocuments ?? {})) {
      if (!Object.hasOwn(features,name)) features[name]=feature;
    }
    return {configuration:found.configuration,template:variant,run:{type:found.runner,settings:{features}},
      executors:{mode:'oneShot'}};
  }
  private candidate(id:string,source:Source,allowLinks:boolean,caller?:CallerFileAccess,canSelect?:(p:RunPair)=>boolean) {
    const candidate=this.read(id,source,allowLinks,caller);
    return this.namedApplied(id,candidate,canSelect);
  }
  private execution(id:string,requireApplied=true) {
    const node=this.store.get(id);
    if (!node) throw Error('APP unavailable');
    const {raw,source}=this.raw(node);
    validateNamedManifest(raw);
    const selected=this.selected(id);
    if (!selected || !this.matches(raw).some(p=>p.runner===selected.runner && p.configuration===selected.configuration))
      throw Error('Choose a compatible APP runner configuration');
    if (!this.authorizedPair(id,selected)) throw Error('Runner configuration permission revoked');
    const variant=raw[selected.configuration];
    const applied=node.manifest as any;
    if (requireApplied && (applied.configuration!==selected.configuration || applied.run.type!==selected.runner ||
      !isDeepStrictEqual(variant,applied.template))) throw Error('Runner configuration changed; refresh the applied manifest');
    const declarations=this.declarations(raw,selected);
    const options=launchOptions(declarations,this.retainSensitivity(id,declarations));
    return {raw,source,selected,variant,options};
  }
  instanceConfiguration(id:string,runner:string) {
    const {source,selected,variant,options}=this.execution(id);
    if (selected.runner!==runner) throw Error('APP instance configuration changed');
    return {settings:variant.settings,options, ...('file' in source && {directory:dirname(source.file)})};
  }
  desiredInstance(id:string) {
    const node=this.store.get(id);
    if (!node) throw Error('APP unavailable');
    const desired=this.execution(id,false);
    const manifest=this.pending.get(id) ?? node.manifest;
    if (desired.selected.runner!==(manifest as any)?.run?.type) throw Error('Choose a compatible APP runner configuration');
    return {manifest,configuration:{settings:desired.variant.settings,options:desired.options,
      ...('file' in desired.source && {directory:dirname(desired.source.file)})}};
  }
  markInstanceApplied(id:string,manifest:unknown) {
    if (isDeepStrictEqual(this.pending.get(id),manifest)) this.pending.delete(id);
  }
  private reconcile(node: NodeRecord, candidate: any, notify: boolean) {
    const changed = !isDeepStrictEqual(candidate, this.pending.get(node.id) ?? node.manifest);
    if (isDeepStrictEqual(candidate, node.manifest)) this.pending.delete(node.id);
    else if (this.hooks.isPersistentRunning(node.id)) this.pending.set(node.id,candidate);
    else {
      this.hooks.apply(node.id,candidate);
      this.pending.delete(node.id);
    }
    if (changed && notify) this.hooks.changed(node.id);
  }
  cloneManifest(node:NodeRecord) { return this.raw(node).raw; }
  forget(id:string) {
    this.pending.delete(id);
    this.watch(id);
  }

  applyPending(id: string) {
    if (this.hooks.isPersistentRunning(id) || !(this.pending.has(id) || this.watched.has(id))) return;
    // Recheck file access and the current source before applying a deferred change.
    this.refresh(id);
  }
  manifestChanged(id: string) { return this.pending.has(id); }
  manifestSelection(id:string) {
    const manifest=this.store.get(id)?.manifest as any;
    return {
      selected:this.selected(id),
      applied:manifest?.run?.type && manifest.configuration ?
        {configuration:manifest.configuration,runner:manifest.run.type} : null,
    };
  }
  private refresh(id: string) {
    const node = this.store.get(id);
    if (!node) return this.watch(id);
    try { this.check(node); }
    catch (error) { this.hooks.failed(id,'Manifest: ' + (error as Error).message); }
  }
  private check(node: NodeRecord,caller?:CallerFileAccess) {
    const row = this.store.db.prepare('SELECT source,allowLinks FROM manifest_sources WHERE appId=?').get(node.id);
    if (!row) return;
    const source: Source = JSON.parse(String(row.source));
    this.watch(node.id,'file' in source ? this.file(node.id,source.file).path : undefined);
    const candidate=this.candidate(node.id,source,!!row.allowLinks,caller);
    this.reconcile(node,candidate,true);
    if (candidate.configuration==='') this.hooks.failed(node.id,'Choose a compatible APP runner configuration');
  }
  private watch(id: string, file?: string) {
    const old = this.watched.get(id);
    if (old === file) return;
    if (old) {
      const watch = this.watches.get(old)!;
      watch.ids.delete(id);
      if (!watch.ids.size) {
        clearInterval(watch.timer);
        this.watches.delete(old);
      }
      this.watched.delete(id);
    }
    if (!file) return;
    let watch = this.watches.get(file);
    if (!watch) {
      const ids = new Set<string>();
      let previous: string|undefined, busy = false;
      const poll = async () => {
        if (busy) return;
        busy = true;
        try {
          let signature;
          try {
            const [link, target, name] = await Promise.all([lstat(file,{bigint:true}),stat(file,{bigint:true}),realpath(file)]);
            signature = [link.dev,link.ino,link.ctimeNs,target.dev,target.ino,target.ctimeNs,target.mtimeNs,target.size,name].join(':');
          } catch (error) { signature = 'unavailable:' + (error as NodeJS.ErrnoException).code; }
          if (signature !== previous) {
            previous = signature;
            for (const app of ids) this.refresh(app);
          }
        } finally { busy = false; }
      };
      const timer = setInterval(poll,250);
      timer.unref();
      watch = {ids,timer};
      this.watches.set(file,watch);
    }
    watch.ids.add(id);
    this.watched.set(id,file);
  }
  restore() {
    for (const row of this.store.db.prepare('SELECT appId FROM manifest_sources').all()) this.refresh(String(row.appId));
  }
  close() {
    for (const watch of this.watches.values()) {
      clearInterval(watch.timer);
      watch.ids.clear();
    }
    this.watches.clear();
    this.watched.clear();
    this.pending.clear();
  }
  system(actor: string,node: NodeRecord,method: string,data: any,context?:PermissionContext,mounted?:FileView) {
    const caller:CallerFileAccess|undefined=context || mounted || (method==='$.app.manifest.get' && data?.resolve) ? {mounts:mounted?.mountSources,allows:(name,actual)=>{
      const view=callerFileView(this.store,actor,mounted,context);
      if (!view.allows(name)) return false;
      // APP sources live in the APP filesystem. A caller's other mount at the
      // same name (a pinned task directory or private tmp) cannot authorize it.
      if (mounted?.sharedCwd && (name===mounted.sharedCwd.path || name.startsWith(mounted.sharedCwd.path+'/'))) return false;
      if (mounted?.scratch && name.startsWith(mounted.scratch.path+'/')) return false;
      if (!name.startsWith('/tmp/')) return actual===name;
      const location=view.sandbox===null ? name :
        join(mounted?.privateTmp ?? sandboxPrivateTmp(actor),name.slice(5));
      return actual===location;
    }} : undefined;
    if (['$.lifecycle.start','$.app.forceStart','$.app.restart'].includes(method) && node.type === 'app') {
      if (!this.store.contextAllows(actor,context,node.id,'methods',method,data)) throw Error('Permission denied');
      try { this.check(node,caller); this.execution(node.id,false); }
      catch (error) {
        if (!caller) this.hooks.failed(node.id,'Manifest: ' + (error as Error).message);
        throw error;
      }
      return {handled:false};
    }
    if (node.type==='app' && (method.startsWith('$.app.options.') || method.startsWith('$.app.runnerConfiguration.'))) {
      if (!this.store.contextAllows(actor,context,node.id,'methods',method,data)) throw Error('Permission denied');
      const {raw}=this.raw(node,caller);
      validateNamedManifest(raw);
      const pairs=this.matches(raw);
      if (method==='$.app.runnerConfiguration.list') return {handled:true,result:{pairs}};
      if (method==='$.app.runnerConfiguration.get') return {handled:true,result:{selected:this.selected(node.id)}};
      const declarations=this.declarations(raw,this.selected(node.id)), saved=this.retainSensitivity(node.id,declarations);
      if (method==='$.app.options.get') return {handled:true,result:{options:optionState(declarations,saved)}};
      const db=this.store.db;
      db.exec('SAVEPOINT configure_app');
      try {
        if (method==='$.app.runnerConfiguration.set') {
          const pair=pairs.find(p=>p.configuration===data.configuration && p.runner===data.runner);
          if (!pair) throw Error('Incompatible runner configuration');
          this.setAuthority(node.id,actor,context);
          this.select(node.id,pair);
        } else {
          if (method==='$.app.options.update') {
            const {set,remove}=data;
            if (remove.some((key:string)=>Object.hasOwn(set,key))) throw Error('An option cannot be both set and removed');
            for(const key of remove) delete saved[key];
            setOptions(declarations,saved,set);
          } else if (method==='$.app.options.set') setOptions(declarations,saved,data.values);
          else if (method==='$.app.options.unset') for (const key of data.keys) delete saved[key];
          else throw Error('Unknown option operation');
          db.prepare(`INSERT INTO app_run_choices(appId,options) VALUES(?,?)
            ON CONFLICT(appId) DO UPDATE SET options=excluded.options`).run(node.id,JSON.stringify(saved));
        }
        this.check(node,caller);
        db.exec('RELEASE configure_app');
      } catch(error) { db.exec('ROLLBACK TO configure_app; RELEASE configure_app'); throw error; }
      if (method.startsWith('$.app.options.')) this.hooks.changed(node.id);
      return {handled:true,result:{}};
    }
    if (method !== '$.children.createApp' && (node.type !== 'app' ||
        !['$.app.manifest.get','$.app.manifest.getApplied','$.app.manifest.set'].includes(method)))
      return {handled:false};
    if (!this.store.contextAllows(actor,context,node.id,'methods',method,data)) throw Error('Permission denied');
    if (method === '$.app.manifest.get') return {handled:true,result:data.resolve ? {manifest:this.raw(node,caller).raw} : this.source(node)};
    if (method === '$.app.manifest.getApplied') {
      const applied=node.manifest as any;
      return {handled:true,result:applied?.template ? {[applied.configuration]:structuredClone(applied.template)} : {}};
    }
    const create = method === '$.children.createApp';
    const source = savedSource(create && data?.source===undefined ? {manifest:{}} : data?.source,create ? undefined : this.source(node));
    const db = this.store.db;
    db.exec('SAVEPOINT update_manifest_source');
    let candidate;
    let changed = false;
    try {
      // Read a file using the new APP's actual permission chain before publishing it.
      if (create) {
        node = this.store.create(node.id,'app',{name:data.name,permissions:data.permissions,profile:data.profile,manifest:{}});
        if (data.httpName !== undefined) this.store.setHttpName(node.id,data.httpName);
      }
      // A delegated installation can be restricted to a package by the source
      // filename in the method permit. A later symlink must not redirect it.
      const allowLinks = this.store.contextAdmin(actor,context);
      if (!this.selected(node.id)) this.setAuthority(node.id,actor,context);
      candidate = this.candidate(node.id,source,allowLinks,caller,pair=>this.store.contextAllows(actor,context,node.id,'methods','$.app.runnerConfiguration.set',pair));
      changed = !isDeepStrictEqual(candidate,this.pending.get(node.id) ?? node.manifest);
      db.prepare('INSERT INTO manifest_sources(appId,source,allowLinks) VALUES(?,?,?) ON CONFLICT(appId) DO UPDATE SET source=excluded.source,allowLinks=excluded.allowLinks')
        .run(node.id,JSON.stringify(source),Number(allowLinks));
      this.reconcile(node,candidate,false);
      db.exec('RELEASE update_manifest_source');
    } catch (error) {
      db.exec('ROLLBACK TO update_manifest_source; RELEASE update_manifest_source');
      throw error;
    }
    this.watch(node.id,'file' in source ? this.file(node.id,source.file).path : undefined);
    if (candidate.configuration==='') this.hooks.failed(node.id,'Choose a compatible APP runner configuration');
    if (create) this.hooks.created?.(node.id);
    if (!create && changed) this.hooks.changed(node.id);
    return {handled:true,result:create ? {id:node.id} : {}};
  }
}
