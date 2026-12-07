import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { compilePolicySchema } from './policy-schema.ts';
import { runnerOptionDeclarations } from './manifest-options.ts';

export function installationDirectory(root:string,name:string) {
  const directory=join(root,name);
  if (realpathSync(root)!==root || realpathSync(directory)!==directory || !lstatSync(directory).isDirectory())
    throw Error('Expected a private runner installation directory');
  return directory;
}
export function checkedEntrypoint(root:string,name:string,value:unknown) {
  if (typeof value!=='string' || !isAbsolute(value) || resolve(value)!==value) throw Error('Expected an absolute runner entrypoint');
  const directory=installationDirectory(root,name);
  const entrypoint=realpathSync(value);
  if (![value,entrypoint].every(path=>path.startsWith(directory+sep)) || !statSync(entrypoint).isFile())
    throw Error('Entrypoint must be a file in the named runner directory');
  return entrypoint;
}
export function preparedRelease(directory:string,entrypoint:string|null) {
  if (!entrypoint) return;
  const [releases,id,...tail]=relative(directory,entrypoint).split(sep);
  if (releases!=='releases' || !id || !tail.length) return;
  const release=join(directory,releases,id);
  const stamp=join(release,'source.json');
  if (!existsSync(stamp)) return;
  try {
    if (realpathSync(stamp)!==stamp || statSync(stamp).size>16384) return;
    const source=JSON.parse(readFileSync(stamp,'utf8'));
    if (!['npm','git'].includes(source.type) || typeof source.spec!=='string' ||
        resolve(release,source.entrypoint)!==entrypoint) return;
    return {release,source:{type:source.type,spec:source.spec,...(typeof source.ref==='string' && {ref:source.ref})}};
  } catch { return; }
}

export type RunnerMethod = {type:'method';version:string;description:string;doc?:string;schema?:{input?:unknown;output?:unknown}};
export type RunnerDocument = {type:'document';version:string;description:string;doc?:string};
type PersistentAppMethod = RunnerMethod & {settingsKeys?: string[]};
export type ProfileCli = {type:'method';terminal:true;version:string;description:string;doc?:string;schema?:{input?:unknown}};
const featureName=/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/;
function record(value:unknown):value is Record<string,unknown> {
  return value!==null && typeof value==='object' && !Array.isArray(value);
}
function closedVariant(schema:unknown):boolean {
  if (!record(schema)) return false;
  if (schema.type==='object' && schema.additionalProperties===false) return true;
  return ['oneOf','anyOf'].some(key=>Array.isArray(schema[key]) && schema[key].length && schema[key].every(closedVariant));
}
function validateObjects(schema:any) {
  if (!record(schema)) return;
  if (schema.type==='object' && schema.properties && !schema.oneOf && !schema.anyOf &&
      schema.additionalProperties!==false && !record(schema.additionalProperties))
    throw Error('Runner schema must close objects with declared fields');
  for (const key of ['properties','patternProperties','$defs','dependentSchemas'])
    if (record(schema[key])) for (const child of Object.values(schema[key])) validateObjects(child);
  for (const key of ['allOf','oneOf','anyOf','prefixItems'])
    if (Array.isArray(schema[key])) for (const child of schema[key]) validateObjects(child);
  for (const key of ['additionalProperties','items','if','then','else','not']) validateObjects(schema[key]);
}
function checkedAppMethods(value:unknown, haveSettings=false) {
  const methods=new Map<string,PersistentAppMethod>();
  if (value!==undefined && !record(value)) throw Error('Invalid APP runner methods');
  for (const [name,valueMethod] of Object.entries(value ?? {})) {
    const method=valueMethod as PersistentAppMethod;
    if (!featureName.test(name) || method?.type!=='method' || typeof method.description!=='string' ||
        typeof method.version!=='string' || !method.version || methods.size>=128 ||
        (method.doc!==undefined && typeof method.doc!=='string') ||
        (method.settingsKeys!==undefined && (!haveSettings || !Array.isArray(method.settingsKeys) ||
          method.settingsKeys.length>32 || method.settingsKeys.some(key=>typeof key!=='string' || !featureName.test(key)) ||
          new Set(method.settingsKeys).size!==method.settingsKeys.length))) throw Error('Invalid APP runner method');
    for (const schema of Object.values(method.schema ?? {})) compilePolicySchema(schema);
    methods.set(name,{type:'method',version:method.version,description:method.description,
      ...(method.doc!==undefined && {doc:method.doc}),...(method.schema && {schema:method.schema}),
      ...(method.settingsKeys && {settingsKeys:method.settingsKeys})});
  }
  return methods;
}
function checkedDocuments(value:unknown, profile=false) {
  const documents=new Map<string,RunnerDocument>();
  if (value!==undefined && !record(value)) throw Error('Invalid runner documentation');
  for (const [name,document] of Object.entries(value ?? {})) {
    if (documents.size>=128 || (!featureName.test(name) && !(profile && name==='')) || !record(document) ||
        typeof document.description!=='string' || document.description.length>255 ||
        typeof document.version!=='string' || !document.version ||
        (document.doc!==undefined && typeof document.doc!=='string'))
      throw Error('Invalid runner document');
    documents.set(name,{type:'document',version:document.version,description:document.description,doc:document.doc});
  }
  return documents;
}

export function runnerContract(payload:any) {
  if (!payload || typeof payload!=='object' || Array.isArray(payload) ||
      (payload.methods!==undefined && (!payload.methods || typeof payload.methods!=='object' || Array.isArray(payload.methods))))
    throw Error('Invalid runner declaration');
  const methods=new Map<string,RunnerMethod>();
  for (const [name,value] of Object.entries(payload.methods ?? {})) {
    const method=value as RunnerMethod;
    if (!featureName.test(name) || typeof method?.description!=='string' || methods.size>=128)
      throw Error('Invalid runner method');
    for (const schema of Object.values(method.schema ?? {})) compilePolicySchema(schema);
    methods.set(name,{type:'method',version:method.version ?? '1',description:method.description,schema:method.schema});
  }
  const appMethods=checkedAppMethods(payload.appMethods);
  const appDocuments=checkedDocuments(payload.appDocuments);
  const profileDocuments=checkedDocuments(payload.profileDocuments,true);
  const profileMethodDocs=checkedAppMethods(payload.profileMethodDocs);
  const persistentAppMethods=checkedAppMethods(payload.persistentAppMethods,true);
  for (const key of persistentAppMethods.keys())
    if (appMethods.has(key)) throw Error('Duplicate APP runner method: '+key);
  const runConfigurationSchema=payload.runConfigurationSchema;
  if (!closedVariant(runConfigurationSchema))
    throw Error('Runner requires a strict runConfigurationSchema for a complete variant');
  validateObjects(runConfigurationSchema);
  compilePolicySchema(runConfigurationSchema);
  const manifestDocumentation=payload.manifestDocumentation;
  if (manifestDocumentation!==undefined && (typeof manifestDocumentation!=='string' || manifestDocumentation.length>16384))
    throw Error('Invalid runner manifest documentation');
  if (payload.persistentFeatures!==undefined && !record(payload.persistentFeatures)) throw Error('Invalid persistent features');
  if (payload.settingsSchema!==undefined) compilePolicySchema(payload.settingsSchema);
  const profileCli=new Map<string,ProfileCli>();
  if (payload.profileCli!==undefined && !record(payload.profileCli)) throw Error('Invalid PROFILE CLI declaration');
  if (payload.profileTerminalMethods!==undefined && !record(payload.profileTerminalMethods)) throw Error('Invalid PROFILE terminal declaration');
  for (const [name,value] of Object.entries({...payload.profileCli,...payload.profileTerminalMethods})) {
    if (profileCli.size>=128 || !featureName.test(name) || !record(value) || typeof value.description!=='string' ||
        (value.version!==undefined && (typeof value.version!=='string' || !value.version)) ||
        (value.doc!==undefined && typeof value.doc!=='string') ||
        (value.schema!==undefined && (!record(value.schema) || Object.keys(value.schema).some(key=>key!=='input'))))
      throw Error('Invalid PROFILE CLI feature');
    const {schema,description,doc,version}=value;
    if (schema?.input!==undefined) compilePolicySchema(schema.input);
    profileCli.set(name,{type:'method',terminal:true,description,version:version ?? '1',doc,schema});
  }
  const templates: {template:string;name:string;description:string;type:'cli'|'form';readManifest?:boolean}[]=payload.templates ?? [];
  if (!Array.isArray(templates) || templates.length>128 || templates.some(t=>!t || !featureName.test(t.template) ||
      typeof t.template!=='string' || !['cli','form'].includes(t.type) || typeof t.description!=='string' || typeof t.name!=='string' ||
      (t.readManifest!==undefined && typeof t.readManifest!=='boolean')) || new Set(templates.map(t=>t.template)).size!==templates.length)
    throw Error('Invalid manifest template declaration');
  const conditionalPersistentFeatures=payload.conditionalPersistentFeatures;
  if (conditionalPersistentFeatures!==undefined && (!record(conditionalPersistentFeatures) ||
      !Object.values(conditionalPersistentFeatures).every(record))) throw Error('Invalid conditional persistent features');
  const configurationOptions=payload.configurationOptions===undefined ? {} : runnerOptionDeclarations(payload.configurationOptions);
  if (payload.instanceFeatures!==undefined && !record(payload.instanceFeatures)) throw Error('Invalid APP instance features');
  const conditionalInstanceFeatures=payload.conditionalInstanceFeatures;
  if (conditionalInstanceFeatures!==undefined && (!record(conditionalInstanceFeatures) ||
      !Object.values(conditionalInstanceFeatures).every(record))) throw Error('Invalid conditional APP instance features');
  return {templates,methods,appMethods,appDocuments,persistentAppMethods,profileDocuments,profileMethodDocs,profileCli,runConfigurationSchema,manifestDocumentation,
    conditionalPersistentFeatures,persistentFeatures:payload.persistentFeatures,instanceFeatures:payload.instanceFeatures as Record<string,unknown>|undefined,
    conditionalInstanceFeatures,settingsSchema:payload.settingsSchema,kind:payload.kind as string|undefined,
    profileMcp:payload.kind==='codex' && payload.profileMcp===true,nodeCleanup:payload.nodeCleanup===true,appInstances:payload.appInstances===true,configurationOptions};
}

// Only files in this administrator-installed runner's directory may become private mounts.
export function cliLaunchPlan(root:string,name:string,reply:unknown) {
  if (!record(reply) || !Array.isArray(reply.files) || reply.files.length>32 || !Array.isArray(reply.argv) ||
      !reply.argv.length || reply.argv.length>256 || !reply.argv.every(arg=>typeof arg==='string' && !arg.includes('\0')) ||
      !reply.argv[0] || Buffer.byteLength(JSON.stringify(reply.argv))>65536) throw Error('Invalid CLI launch plan');
  if (reply.env!==undefined && (!record(reply.env) || !Object.entries(reply.env).every(([key,value])=>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !key.startsWith('PAPPAI_') && typeof value==='string' && !value.includes('\0'))))
    throw Error('Invalid CLI environment');
  if (reply.calls!==undefined && (!Array.isArray(reply.calls) || reply.calls.length>64 ||
      !reply.calls.every(key=>typeof key==='string' && featureName.test(key)))) throw Error('Invalid PROFILE CLI calls');
  return {files:reply.files.map(file=>checkedEntrypoint(root,name,file)),argv:reply.argv as string[],
    calls:reply.calls as string[]|undefined,
    ...(reply.env && {env:reply.env as Record<string,string>})};
}

// Check the most specific mount. A writable bind can sit below a read-only parent.
export function readOnlyMountChecker() {
  const mounts=readFileSync('/proc/self/mountinfo','utf8').trim().split('\n').map(line=>{
    const fields=line.split(' ');
    return {target:fields[4].replace(/\\([0-7]{3})/g,(_,octal)=>String.fromCharCode(parseInt(octal,8))),
      readonly:fields[5].split(',').includes('ro')};
  });
  return (path:string)=>{
    const enclosing=mounts.filter(({target})=>target==='/' || path===target || path.startsWith(target+'/'));
    const depth=Math.max(...enclosing.map(({target})=>target.length));
    return enclosing.length>0 && enclosing.filter(({target})=>target.length===depth).every(mount=>mount.readonly);
  };
}

export function codexTerminalPlan(entrypoint:string,reply:unknown,session:string) {
  if (process.platform!=='linux' || !record(reply)) throw Error('Untrusted terminal installation');
  const readonly=readOnlyMountChecker();
  const protectedPath=(path:string)=>path.startsWith('/run/pappai/private/') || readonly(path);
  if (!protectedPath(entrypoint)) throw Error('Untrusted terminal installation');
  const {binary,bootstrap,codeModeHost,socket}=reply;
  const artifact=(path:unknown):path is string => typeof path==='string' && isAbsolute(path) &&
    realpathSync(path)===path && lstatSync(path).isFile() && protectedPath(path);
  if (!artifact(binary) || !artifact(bootstrap) || basename(bootstrap)!=='terminal-bootstrap.mjs' ||
      !artifact(codeModeHost) || codeModeHost!==join(dirname(binary),'codex-code-mode-host'))
    throw Error('Untrusted terminal executable');
  accessSync(binary,constants.X_OK);
  accessSync(codeModeHost,constants.X_OK);
  if (typeof socket!=='string' || socket!=='/run/pappai/private/terminals/'+session+'/model.sock' ||
      realpathSync(socket)!==socket || !lstatSync(socket).isSocket())
    throw Error('Invalid terminal model socket');
  let mcp:{pappai:boolean;servers:unknown[];socket?:string;client:string;requirements?:string}|undefined;
  if (reply.mcp!==undefined) {
    const value=reply.mcp;
    const directory='/run/pappai/private/terminals/'+session;
    if (!record(value) || typeof value.pappai!=='boolean' || !Array.isArray(value.servers) || value.servers.length>64 ||
        value.servers.some(server=>!record(server) || typeof server.name!=='string' ||
          !/^[a-z][a-z0-9_-]{0,47}$/.test(server.name) || server.name==='pappai' ||
          !['http','stdio'].includes(String(server.transport)) ||
          Object.keys(server).some(key=>!['name','transport','startup_timeout_sec','tool_timeout_sec'].includes(key))) ||
        !artifact(value.client) || basename(value.client)!=='mcp-client.mjs' ||
        (value.socket!==undefined && (value.socket!==directory+'/mcp.sock' || realpathSync(value.socket)!==value.socket ||
          !lstatSync(value.socket).isSocket())) ||
        (value.requirements!==undefined && (value.requirements!==directory+'/requirements.toml' || !artifact(value.requirements))))
      throw Error('Invalid terminal MCP launch plan');
    mcp={pappai:value.pappai,servers:value.servers,client:value.client,
      socket:value.socket as string|undefined,requirements:value.requirements as string|undefined};
  }
  return {binary,bootstrap,codeModeHost,socket,mcp};
}
