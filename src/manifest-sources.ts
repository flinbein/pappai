import { closeSync, fstatSync, readSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openReadFile } from './file-view.ts';
import { compilePolicySchema } from './policy-schema.ts';
import {configurationDictionary,launchOptions,namedManifest,optionState,setOptions,validateNamedManifest,type Declarations,type RunPair,type StoredOptions} from './manifest-options.ts';
import {mapPatterns,patternResolver,validateOptionReferences} from './manifest-pattern.ts';
import { prepare } from './manifest.ts';
import { sandboxPrivateTmp } from './sandbox.ts';
import type { NodeRecord, PermissionContext, Store } from './store.ts';
import { callerFileView, type FileView } from './file-delegations.ts';
import { validateProcessRoutes } from './process-configuration.ts';

function resolveCommand(command:any,expand:(pattern:any)=>string) {
  return {command:expand(command.command),args:(command.args ?? []).map(expand),
    ...(command.env && {env:Object.fromEntries(Object.entries(command.env).map(([key,value])=>[key,expand(value)]))})};
}
function unconfigured() {
  return {configuration:'',run:{type:'unconfigured',settings:{features:{}}},executors:{mode:'oneShot'}};
}
type Origin = {runner:string;template:string};
type Source = {manifest: any; templates?:Record<string,Origin>} | {file: string; override?: any};
type CallerFileAccess = {allows:(name:string,actual:string)=>boolean; mounts?:ReadonlyMap<string,number>};
type Hooks = {
  configurations?(): {name:string;schema:unknown;appMethods?:Record<string,unknown>;appDocuments?:Record<string,unknown>;persistentAppMethods?:Record<string,unknown>;
    persistentFeatures?:Record<string,unknown>;conditionalPersistentFeatures?:Record<string,Record<string,unknown>>;
    instanceFeatures?:Record<string,unknown>;conditionalInstanceFeatures?:Record<string,Record<string,unknown>>;
    options?:Declarations; kind?:string}[];
  hasRunner(type: string): boolean;
  validateSettings?(type: string, settings: unknown): void;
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
    throw Error('Unexpected manifest source or override field');
}
function environment(source: Source | undefined) {
  if (!source) return;
  return ('manifest' in source ? source.manifest : source.override)?.run?.settings?.env;
}
function savedSource(value: any, previous: Source | undefined): Source {
  fields(value, Object.hasOwn(value ?? {}, 'manifest') ? ['manifest','templates'] : ['file','override']);
  const source:Source = structuredClone(value);
  if ('manifest' in source && (source.templates !== undefined || previous && 'manifest' in previous && previous.templates)) {
    const declared = source.templates;
    const prior = previous && 'manifest' in previous ? previous.templates : undefined;
    const configurations = configurationDictionary(source.manifest) ? source.manifest : source.manifest?.run;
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
    if ('override' in source) {
      fields(source.override, ['run','executors','subscriptions']);
      if ('run' in source.override) {
        fields(source.override.run, ['settings']);
        if ('settings' in source.override.run) fields(source.override.run.settings, ['cwd','env']);
      }
      if ('executors' in source.override)
        fields(source.override.executors, ['poolSize','maxLifetimeMs','idleTimeoutMs','maxRestarts']);
    }
  }
  const env = environment(source);
  if (env !== undefined) {
    if (!object(env)) throw Error('Invalid manifest environment');
    for (const [key,val] of Object.entries<any>(env)) {
      if (typeof val === 'string' || (!('manifest' in source) && val === null)) continue;
      fields(val, ['secret']);
      if (val.secret === true) {
        const old = environment(previous);
        if (!old || !Object.hasOwn(old,key) || typeof old[key]?.secret !== 'string')
          throw Error('Secret mask has no saved value');
        val.secret = old[key].secret;
      }
      if (typeof val.secret !== 'string') throw Error('Invalid manifest secret');
    }
  }
  return source;
}
export function mask<T extends Source>(source: T): T {
  const result = structuredClone(source);
  for (const value of Object.values<any>(environment(result) ?? {}))
    if (object(value) && Object.hasOwn(value, 'secret')) value.secret = true;
  return result;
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

function load(source: Source, read: (file: string)=>any) {
  if ('manifest' in source) return source.manifest;
  const manifest = read(source.file);
  if (namedManifest(manifest)) {
    if (source.override && Object.keys(source.override).length) throw Error('Named configurations use APP options');
    return manifest;
  }
  if (!object(manifest?.run?.settings) || !object(manifest.executors))
    throw Error('Invalid file manifest');
  const override = source.override ?? {};
  const settings = manifest.run.settings;
  const patch = override.run?.settings ?? {};
  if (Object.hasOwn(patch,'cwd')) settings.cwd = patch.cwd;
  if (manifest.run.type === 'process') {
    if (settings.cwd !== undefined && typeof settings.cwd !== 'string') throw Error('Invalid manifest cwd');
    settings.cwd = resolve(dirname(source.file), settings.cwd ?? '.');
  }
  if (Object.hasOwn(patch,'env')) {
    if (settings.env !== undefined && !object(settings.env)) throw Error('Invalid manifest environment');
    settings.env = Object.fromEntries(Object.entries({...settings.env, ...patch.env})
      .filter(([,value]) => value !== null));
  }
  Object.assign(manifest.executors,override.executors);
  if (Object.hasOwn(override,'subscriptions')) manifest.subscriptions = override.subscriptions;
  return manifest;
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
  private setAuthority(id:string,actor:string,context?:PermissionContext,explicit=false) {
    this.store.db.prepare(`INSERT INTO app_run_choices(appId,authority) VALUES(?,?)
      ON CONFLICT(appId) DO UPDATE SET authority=excluded.authority`).run(id,JSON.stringify({actor,context,explicit}));
  }
  private authorizedPair(id:string,pair:RunPair,legacy=false) {
    const row=this.store.db.prepare('SELECT authority FROM app_run_choices WHERE appId=?').get(id);
    if (!row?.authority) return legacy;
    const {actor,context,explicit,clone}=JSON.parse(String(row.authority));
    if (clone) return clone.configuration===pair.configuration && clone.runner===pair.runner;
    if (legacy && !explicit) return true;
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
    const values=Object.values(this.storedOptions(id)).filter(entry=>entry.secret && entry.value).map(entry=>entry.value);
    const applied=this.store.get(id)?.manifest as any;
    const env=applied?.run?.settings?.env;
    for (const entry of Object.values<any>(env ?? {})) if (typeof entry?.secret==='string' && entry.secret) values.push(entry.secret);
    return values;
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
    if (!namedManifest(raw)) return [{configuration:'legacy',runner:raw.run.type as string}];
    const pairs:RunPair[]=[];
    const runners=this.hooks.configurations?.() ?? [];
    const dictionary = configurationDictionary(raw);
    for (const [configuration,variant] of Object.entries<any>(dictionary ? raw : raw.run)) {
      const {templateData,options,...candidate}=variant;
      for (const runner of runners) {
        if (!compilePolicySchema(runner.schema)(candidate)) continue;
        const pair = {configuration,runner:runner.name};
        if (dictionary) {
          try { validateOptionReferences(variant.settings, this.declarations(raw, pair)); }
          catch { continue; }
        }
        pairs.push(pair);
      }
    }
    return pairs;
  }

  private declarations(raw:any, pair:RunPair|null):Declarations {
    if (!configurationDictionary(raw)) return raw.options ?? {};
    if (!pair || !Object.hasOwn(raw,pair.configuration)) return {};
    const own:Declarations = raw[pair.configuration].options ?? {};
    const provided = this.hooks.configurations?.().find(runner=>runner.name===pair.runner)?.options ?? {};
    if (Object.keys(own).some(key=>Object.hasOwn(provided,key))) throw Error('Duplicate APP option declaration');
    return {...provided,...own};
  }
  private source(node: NodeRecord): Source {
    const row = this.store.db.prepare('SELECT source FROM manifest_sources WHERE appId=?').get(node.id);
    return row ? JSON.parse(String(row.source)) : {manifest:node.manifest};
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
    return load(source, path => {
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
    });
  }
  private raw(node:NodeRecord,caller?:CallerFileAccess) {
    const row=this.store.db.prepare('SELECT source,allowLinks FROM manifest_sources WHERE appId=?').get(node.id);
    const source:Source=row ? JSON.parse(String(row.source)) : {manifest:node.manifest};
    return {source,raw:this.read(node.id,source,!!row?.allowLinks,caller)};
  }
  private namedApplied(id:string,raw:any,source:Source,canSelect=(pair:RunPair)=>this.authorizedPair(id,pair)) {
    validateNamedManifest(raw);
    const applied=this.store.get(id)?.manifest as any;
    if (!this.selected(id) && typeof applied?.run?.type==='string' && applied.configuration===undefined)
      this.select(id,{configuration:'legacy',runner:applied.run.type});
    const dictionary = configurationDictionary(raw);
    if (!dictionary) this.retainSensitivity(id,raw.options ?? {});
    const pairs=this.matches(raw);
    let selected=this.selected(id);
    if (!selected && pairs.length===1 && canSelect(pairs[0])) {
      selected=pairs[0]; this.select(id,selected);
    }
    const found=selected && pairs.find(p=>p.runner===selected.runner && p.configuration===selected.configuration);
    if (!found) return unconfigured();
    // Preserve the selection permit when a package subsequently presents the
    // same names in legacy format.
    this.store.db.prepare("UPDATE app_run_choices SET authority=json_set(authority,'$.explicit',json('true')) WHERE appId=? AND authority IS NOT NULL AND json_extract(authority,'$.explicit') IS NOT 1").run(id);
    const variant=(dictionary ? raw : raw.run)[found.configuration];
    if (dictionary) this.retainSensitivity(id,this.declarations(raw,found));
    const contract=this.hooks.configurations?.().find(r=>r.name===found.runner);
    const settings=variant.settings;
    if (dictionary && found.runner==='process') validateProcessRoutes(settings);
    let features={...settings.features};
    const conditional=(groups?:Record<string,Record<string,unknown>>)=>Object.assign({},...Object.entries(groups ?? {})
      .filter(([flag])=>Object.hasOwn(settings,flag) && settings[flag]===true).map(([,group])=>group));
    if (dictionary) for (const [name,feature] of Object.entries({...contract?.instanceFeatures,...conditional(contract?.conditionalInstanceFeatures)})) {
      if (Object.hasOwn(features,name)) throw Error('Configuration overrides a runner APP feature: '+name);
      features[name]=feature;
    }
    if (!dictionary && contract?.kind==='codex') {
      const launches=variant.executors.mode==='persistent' ? [settings] :
        [...Object.values<any>(settings.methods ?? {}), ...(settings.events ? [settings.events] : [])];
      for (const launch of launches) this.launchDirectory(source,launch.cwd);
      features=variant.executors.mode==='persistent' ? {} :
        Object.fromEntries(Object.entries<any>(settings.methods ?? {}).map(([name,m])=>[name,{
          type:'method',version:m.version ?? '1',description:m.description ?? name,...(m.doc && {doc:m.doc}),schema:{
            ...(m.inputSchema!==undefined && {input:m.inputSchema}),...(m.outputSchema!==undefined && {output:m.outputSchema})},
        }]));
    }
    if (!dictionary && variant.executors.mode==='persistent') {
      const persistentFeatures={...contract?.persistentFeatures,...conditional(contract?.conditionalPersistentFeatures)};
      for (const [name, feature] of Object.entries(persistentFeatures)) {
        if (Object.hasOwn(features,name)) throw Error('Configuration overrides a persistent runner feature: '+name);
        features[name]=feature;
      }
    }
    const appMethods={...contract?.appMethods,...(!dictionary && variant.executors.mode==='persistent' && contract?.persistentAppMethods)};
    for (const [name, feature] of Object.entries(appMethods)) {
      if (Object.hasOwn(features,name)) throw Error('Configuration overrides a runner APP method: '+name);
      features[name]=feature;
    }
    for (const [name, feature] of Object.entries(contract?.appDocuments ?? {})) {
      if (!Object.hasOwn(features,name)) features[name]=feature;
    }
    if (!dictionary && found.runner==='process') {
      if (settings.rpc) this.cwd(settings,source,settings.rpc);
      for (const feature of Object.values<any>(features)) if (feature.command) this.cwd(settings,source,feature.command);
    }
    return {configuration:found.configuration,template:variant,run:{type:found.runner,settings:{features}},
      executors:dictionary ? {mode:'oneShot'} : variant.executors,
      ...(!dictionary && raw.subscriptions && {subscriptions:raw.subscriptions})};
  }
  private cwd(settings:any,source:Source,command:any) {
    return this.launchDirectory(source,command.cwd ?? settings.cwd);
  }
  private launchDirectory(source:Source,path:unknown) {
    if (path!==undefined && (typeof path!=='string' || !path || path.includes('\0')))
      throw Error('Invalid manifest cwd');
    if ('file' in source) return resolve(dirname(source.file),path ?? '.');
    if (!path || !isAbsolute(path)) throw Error('Inline manifest requires an absolute cwd');
    return path;
  }
  private candidate(id:string,source:Source,allowLinks:boolean,caller?:CallerFileAccess,canSelect?:(p:RunPair)=>boolean) {
    const candidate=this.read(id,source,allowLinks,caller);
    if (namedManifest(candidate)) return this.namedApplied(id,candidate,source,canSelect);
    if (Object.hasOwn(candidate ?? {},'configuration')) throw Error('Invalid legacy manifest');
    const config = prepare(candidate);
    if (!this.hooks.hasRunner(config.runnerType)) throw Error('Unknown runner type');
    if (this.hooks.configurations?.().find(c=>c.name===config.runnerType)?.kind==='codex')
      this.launchDirectory(source,config.settings.cwd);
    this.hooks.validateSettings?.(config.runnerType,config.settings);
    const pair={configuration:'legacy',runner:config.runnerType};
    let selected=this.selected(id);
    if (!selected) {
      const applied=this.store.get(id)?.manifest as any;
      // Keep the originally applied installation even if the package file
      // changed while the controller was offline during an upgrade.
      if (typeof applied?.run?.type==='string' && applied.configuration===undefined)
        selected={configuration:'legacy',runner:applied.run.type};
      else if (!applied?.run || (canSelect ?? ((p:RunPair)=>this.authorizedPair(id,p)))(pair)) selected=pair;
      if (selected) this.select(id,selected);
    }
    return selected?.configuration==='legacy' && selected.runner===pair.runner ? candidate : unconfigured();
  }
  private execution(id:string,requireApplied=true) {
    const node=this.store.get(id);
    if (!node) throw Error('APP unavailable');
    const {raw,source}=this.raw(node);
    if (!namedManifest(raw)) {
      const selected=this.selected(id);
      if (!selected && typeof (node.manifest as any)?.configuration==='string') throw Error('Choose a compatible APP runner configuration');
      if (selected && (selected.configuration!=='legacy' || selected.runner!==raw.run.type))
        throw Error('Choose a compatible APP runner configuration');
      if (selected && !this.authorizedPair(id,selected,true)) throw Error('Runner configuration permission revoked');
      if (requireApplied && !isDeepStrictEqual(raw,node.manifest)) throw Error('Manifest changed before launch');
      return {raw,source};
    }
    validateNamedManifest(raw);
    const selected=this.selected(id);
    if (!selected || !this.matches(raw).some(p=>p.runner===selected.runner && p.configuration===selected.configuration))
      throw Error('Choose a compatible APP runner configuration');
    if (!this.authorizedPair(id,selected)) throw Error('Runner configuration permission revoked');
    const variant=(configurationDictionary(raw) ? raw : raw.run)[selected.configuration];
    const applied=node.manifest as any;
    if (requireApplied && (applied.configuration!==selected.configuration || applied.run.type!==selected.runner ||
      !isDeepStrictEqual(variant,applied.template))) throw Error('Runner configuration changed; refresh the applied manifest');
    const declarations=this.declarations(raw,selected);
    const options=launchOptions(declarations,this.retainSensitivity(id,declarations));
    return {raw,source,selected,variant,options};
  }
  runtime(id:string,runner:string,parameters:{input:unknown;caller:string},method?:string) {
    const {raw,source,selected,variant,options}=this.execution(id);
    if (!variant) {
      const config=prepare(raw);
      if (config.runnerType!==runner) throw Error('Runner configuration changed');
      this.hooks.validateSettings?.(runner,config.settings);
      if (this.hooks.configurations?.().find(c=>c.name===runner)?.kind==='codex')
        return {...config.settings,cwd:this.launchDirectory(source,config.settings.cwd)};
      return config.settings;
    }
    if (runner!==selected!.runner) throw Error('Runner configuration changed');
    if (configurationDictionary(raw)) throw Error('The runner requires an APP instance');
    const settings=variant.settings;
    const sources={configuration:settings,options:options!,parameters};
    const expand=patternResolver(sources);
    const codex=this.hooks.configurations?.().find(r=>r.name===runner)?.kind==='codex';
    const {features,...rest}=settings;
    let runtime=runner==='process' ? settings.rpc : rest;
    if (codex && variant.executors.mode==='oneShot') {
      const {methods,events,...base}=rest;
      if (!method && !events) return {methods:{}};
      const handler=method && Object.hasOwn(methods ?? {},method) ? methods[method] : !method ? events : undefined;
      // Parameters are scoped to the current work item. Unused handlers may
      // legitimately reference fields that exist only on their own input.
      for (const key of ['instructions','model','effort']) if (handler && Object.hasOwn(handler,key)) delete base[key];
      runtime={...mapPatterns(base,expand),...(methods && {methods:{}})};
      if (handler) {
        const normalized=Object.fromEntries(Object.entries(handler).map(([k,v])=>[k,
          ['instructions','model','effort'].includes(k) ? mapPatterns(v,expand) : v]));
        normalized.cwd=this.launchDirectory(source,handler.cwd);
        runtime={...runtime,...(method ? {methods:{[method]:normalized}} : {events:normalized})};
      }
    }
    const resolved=runner==='process' ? (runtime && resolveCommand(runtime,expand)) :
      codex && variant.executors.mode==='oneShot' ? runtime : mapPatterns(runtime,expand);
    if (Buffer.byteLength(JSON.stringify(resolved ?? {}))>1024*1024) throw Error('Resolved settings exceed size limit');
    if (runner==='process') {
      if (!resolved) throw Error('Process configuration has no RPC command');
      const normal={...resolved,cwd:this.cwd(settings,source,settings.rpc),features:{}};
      return {...prepare({run:{type:'process',settings:normal},executors:variant.executors}).settings,
        ...(settings.eventInput && {eventInput:true})};
    }
    return {...resolved,...(codex && variant.executors.mode==='persistent' && {eventSession:true,cwd:this.launchDirectory(source,settings.cwd)})};
  }
  instanceConfiguration(id:string,runner:string) {
    const {raw,source,selected,variant,options}=this.execution(id);
    if (!configurationDictionary(raw) || selected?.runner!==runner) throw Error('APP instance configuration changed');
    return {settings:variant.settings,options, ...('file' in source && {directory:dirname(source.file)})};
  }
  desiredInstance(id:string) {
    const node=this.store.get(id);
    if (!node) throw Error('APP unavailable');
    const desired=this.execution(id,false);
    const manifest=this.pending.get(id) ?? node.manifest;
    const runner=desired.selected?.runner ?? desired.raw.run?.type;
    if (runner!==(manifest as any)?.run?.type) throw Error('Choose a compatible APP runner configuration');
    return {manifest,configuration:configurationDictionary(desired.raw) ?
      {settings:desired.variant.settings,options:desired.options,
        ...('file' in desired.source && {directory:dirname(desired.source.file)})} : undefined};
  }
  markInstanceApplied(id:string,manifest:unknown) {
    if (isDeepStrictEqual(this.pending.get(id),manifest)) this.pending.delete(id);
  }
  persistentSettings(id:string,runner:string,keys:string[]) {
    const {selected,variant,options}=this.execution(id);
    if (selected?.runner!==runner || variant?.executors?.mode!=='persistent') throw Error('Runner configuration changed');
    const settings=variant.settings;
    const expand=patternResolver({configuration:settings,options:options!,parameters:{}});
    return Object.fromEntries(keys.flatMap(key=>{
      if (!Object.hasOwn(settings,key)) return [];
      try { return [[key,mapPatterns(settings[key],expand)]]; }
      catch { return []; } // A setting may need the parameters of a future turn.
    }));
  }
  streamCommand(id:string,method:string,parameters:{input:unknown;caller:string}) {
    const {source,raw,selected,variant,options}=this.execution(id);
    const settings=variant?.settings ?? raw.run.settings;
    if ((selected?.runner ?? raw.run.type)!=='process') return;
    const feature=Object.hasOwn(settings.features ?? {},method) ? settings.features[method] : undefined;
    if (!feature?.command) return;
    const sources={configuration:settings,options:options ?? {},parameters};
    const result=resolveCommand(feature.command,patternResolver(sources));
    const argv=[result.command,...(result.args ?? [])];
    if (!argv[0] || Buffer.byteLength(JSON.stringify(result))>1024*1024 || [ ...argv,...Object.values(result.env ?? {}) ].some(v=>typeof v!=='string' || v.includes('\0')))
      throw Error('Invalid resolved command');
    return {argv,env:result.env as Record<string,string>|undefined,cwd:this.cwd(settings,source,feature.command)};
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
      applied:manifest?.run?.type && manifest.configuration!=='' ?
        {configuration:manifest.configuration ?? 'legacy',runner:manifest.run.type} : null,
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
      const named=namedManifest(raw);
      if (named) validateNamedManifest(raw);
      const pairs=this.matches(raw);
      if (method==='$.app.runnerConfiguration.list') return {handled:true,result:{pairs}};
      if (method==='$.app.runnerConfiguration.get') return {handled:true,result:{selected:this.selected(node.id) ?? (named ? null : pairs[0])}};
      const declarations=this.declarations(raw,this.selected(node.id)), saved=this.retainSensitivity(node.id,declarations);
      if (method==='$.app.options.get') return {handled:true,result:{options:optionState(declarations,saved)}};
      const db=this.store.db;
      db.exec('SAVEPOINT configure_app');
      try {
        if (method==='$.app.runnerConfiguration.set') {
          const pair=pairs.find(p=>p.configuration===data.configuration && p.runner===data.runner);
          if (!pair) throw Error('Incompatible runner configuration');
          this.setAuthority(node.id,actor,context,true);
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
    if (method === '$.app.manifest.get') return {handled:true,result:data.resolve ? mask({manifest:this.raw(node,caller).raw}) : mask(this.source(node))};
    if (method === '$.app.manifest.getApplied') {
      const applied=node.manifest as any;
      if (typeof applied?.configuration==='string') {
        const configurations=applied.template ? {[applied.configuration]:applied.template} : {};
        return {handled:true,result:applied.template && !applied.template.executors ? configurations : {
          run:configurations,...(applied.subscriptions && {subscriptions:applied.subscriptions}),
        }};
      }
      const result = mask({manifest:node.manifest}) as {manifest:any};
      return {handled:true,result:result.manifest};
    }
    const create = method === '$.children.createApp';
    const source = savedSource(create && data?.source===undefined ? {manifest:{run:{}}} : data?.source,create ? undefined : this.source(node));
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
