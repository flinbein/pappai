import {rpcError} from './node-rpc-errors.ts';
import { createServer, type IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store, type PermissionContext } from './store.ts';
import { RunnerRegistry } from './runner-registry.ts';
import { initTempRoot,removePrivateTmp,sandboxPrivateTmp } from './sandbox.ts';
import { AppHttpSockets, createAppHttpRouter } from './app-http.ts';
import { ManifestSources } from './manifest-sources.ts';
import { FileDelegations } from './file-delegations.ts';
import type { FileView } from './file-delegations.ts';
import { serveUserFiles,listUserFiles } from './file-browser.ts';
import { createFileOperations } from './file-operations.ts';
import { createHttpMcp,mcpPath } from './http-mcp.ts';
import { attachEvents } from './events.ts';
import { Controller } from './controller.ts';
import { createAuth } from './auth.ts';
import { attachTerminals } from './terminal.ts';
import { isWebPage, serveWeb } from './web-static.ts';

async function body(req: IncomingMessage) {
  const buffers: Buffer[] = [];
  let n = 0;
  for await (const chunk of req) {
    n += chunk.length;
    if (n > 1024 * 1024) throw Error('Request too large');
    buffers.push(chunk);
  }
  return JSON.parse(Buffer.concat(buffers).toString('utf8'));
}
export function createService({ db, origin, webRoot = process.env.PAPPAI_WEB_ROOT, runnerRoot }: {
  db: DatabaseSync; origin: string; webRoot?: string; runnerRoot?:string;
}) {
  const address = new URL(origin);
  const store = new Store(db);
  store.recoverInterruptedStops();
  const auth = createAuth(db, origin);
  initTempRoot();
  const runner = new RunnerRegistry(store,runnerRoot);
  store.profileTerminal=method=>runner.profileCliFeatures().has(method);
  const files = new FileDelegations(store);
  const sockets = new AppHttpSockets();
  let sources: ManifestSources;
  let closing=false;
  const controller = new Controller(store, runner, {
    diagnosticSecrets:id=>sources.diagnosticSecrets(id),
    launchSettings:(...args)=>sources.runtime(...args),
    executorStart(job) {
      const codex=runner.isCodex(job.runnerType ?? 'process');
      const fileSocket=files.socketFor(job.id,job.appId);
      if (fileSocket && !codex) {
        const destination='/run/pappai/files';
        if (job.sandbox) (job.runtimeMounts ??= []).push({source:fileSocket,target:destination,readonly:true});
        job.settings={...job.settings,env:{...job.settings.env,PAPPAI_FILES_SOCKET:job.sandbox ? destination : fileSocket}};
      }
      if ((job.runnerType==='process' || codex) && process.platform==='linux') {
        const view=files.executorView(job.id);
        if (!view) throw Error('Missing executor file view');
        const source=terminals.executorSocket(job.id,job.appId,view,()=>controller.isCurrentExecutor(job.appId,job.id));
        if (job.sandbox) (job.runtimeMounts ??= []).push({source,target:'/run/pappai/terminal.sock',readonly:true});
        else job.settings={...job.settings,env:{...job.settings.env,PAPPAI_RPC_SOCKET:source}};
      }
      if (job.runnerType==='process' && job.mode==='persistent' && store.get(job.appId)?.httpName && store.hasHttp(job.appId)) sockets.start(job);
    },
    executorProfileRevoked:id=>files.revokeView(id),
    executorRetire(id) { sockets.retire(id); },
    executorExit(id,appId) {
      terminals.closeExecutor(id);
      files.executorExit(id);
      sockets.exit(id);
      sources.applyPending(appId);
    },
    callOpened:files.callOpened.bind(files), callAssigned:files.callAssigned.bind(files),
    callClosed:files.callClosed.bind(files), unfinished:files.unfinished.bind(files),
    executorRequest:(id,app,method,params,signal)=>method.startsWith('stream.')
      ? terminals.agentRequest(id,app,method,params,()=>controller.isCurrentExecutor(app,id))
      : files.executorRequest(id,app,method,params,signal),
    executorView:id=>files.executorView(id),
    manifestChanged:id=>sources.manifestChanged(id), beforeRestart:id=>sources.applyPending(id),
    manifestSelection:id=>sources.manifestSelection(id),
    instanceConfiguration:(id,name)=>sources.instanceConfiguration(id,name),
    desiredInstance:id=>sources.desiredInstance(id),
    instanceApplied:(id,manifest)=>sources.markInstanceApplied(id,manifest),
    instanceRequest:(...args)=>runner.instanceRequest(...args),
    profileFeatures:()=>runner.profileFeatures(),
    profileCliFeatures:node=>runner.profileCliFeatures(node),
    supportsProfileMcp:name=>runner.supportsProfileMcp(name),
    workspaceFeatures:()=>runner.workspaceFeatures(),
    workspaceCall:(...args)=>runner.workspaceCall(...args),
    hasRunnerAppMethod:(...args)=>runner.hasAppMethod(...args),
    runnerAppCall:(name,appId,method,data,signal,timeout,persistent)=>
      runner.appCall(name,appId,method,data,signal,timeout,persistent,keys=>sources.persistentSettings(appId,name,keys)),
    isCodex:name=>runner.isCodex(name),
    profileCall:(...args)=>runner.profileCall(...args),
    userStopped() { terminals.checkSessions(); events.checkSessions(); },
    fileCloneManifest:node=>sources.cloneManifest(node),
    beforeNodesRemoved:ids=>auth.forgetUsers(ids),
    cleanupNodes:(...args)=>runner.cleanupNodes(...args),
    nodesRemoved(ids,retained) {
      for (const id of ids) {
        sources.forget(id);
        if (!retained.has(id)) try { removePrivateTmp(id); }
        catch (error) { console.error('Node temporary data cleanup failed',id,(error as Error).message); }
      }
      terminals.checkSessions();
      events.checkSessions();
    },
    system(actor,node,method,data,context,callerView) {
      if (method==='$.app.manifest.getSchema' || method==='$.children.appManifestSchema')
        return {handled:true,result:runner.manifestSchema(data.runner)};
      if (node.type==='app' && method.startsWith('$.app.manifest.template.')) {
        const templates=runner.templates();
        if (method.endsWith('.list')) return {handled:true,result:templates.map(({readManifest,...entry})=>entry)};
        const t=templates.find(t=>t.runner===data.runner && t.template===data.template && t.type==='form');
        if (!t) throw Error('Form template unavailable');
        const result=(async()=>{
          const prefill:{manifest?:any;fileSource?:boolean;configuration?:string;readDenied?:boolean}={};
          const read=(name:string,params:any)=>{
            if (!store.contextAllows(actor,context,node.id,'methods',name,params)) throw Error('Permission denied');
            const delegated=actor==='~' ? context : [...(store.restrict('~',undefined,[actor]) ?? []),...(context ?? [])];
            return controller.call('~',{node:node.id,method:name,data:params},undefined,callerView ?? {...store.fileSnapshot(actor,context),privateTmp:store.sandbox(actor) ? sandboxPrivateTmp(actor) : undefined},delegated);
          };
          if (t.readManifest) {
            try {
              const source=await read('$.app.manifest.get',{});
              if (source.file) prefill.fileSource=true;
              else {
                prefill.manifest=source.manifest;
                try {prefill.configuration=(await read('$.app.runnerConfiguration.get',{})).selected?.configuration;} catch {}
              }
            } catch {prefill.readDenied=true;}
          }
          const output=await runner.templateForm(method.endsWith('.generate')?'generate':'createForm',node.id,data,prefill);
          if (!store.contextAllows(actor,context,node.id,'methods',method,data)) throw Error('Permission denied');
          // Recheck the read capability after an external runner has finished.
          if (prefill.manifest && !store.contextAllows(actor,context,node.id,'methods','$.app.manifest.get',{}))
            throw Error('Manifest read permission changed');
          return output;
        })();
        return {handled:true,result};
      }
      const registry=runner.system(actor,node.id,method,data,context);
      if (registry.handled) return registry;
      if (method==='$.user.recovery.send' && node.type==='user')
        return {handled:true,result:auth.requestMail(actor,node.id,context)};
      const managed=sources.system(actor,node,method,data,context,callerView);
      if (managed.handled) return managed;
      if((method==='$.lifecycle.start' || method==='$.app.forceStart') && node.type==='app' && !runner.available((store.get(node.id)?.manifest as any)?.run?.type))
        throw Error('Runner unavailable');
      return managed;
    },
  });
  runner.setProfileReader((actor,path,worker,view,context)=>{
    if (store.get(actor)?.status!=='working' || (worker && !controller.isCurrentExecutor(actor,worker)))
      throw Error('Inactive caller');
    return files.readProfileFile(actor,path,worker,view,context);
  });
  sources = new ManifestSources(store,{
    configurations:()=>runner.configurations(),
    validateSettings:(name,settings)=>runner.validateSettings(name,settings),
    hasRunner:name=>runner.has(name), isPersistentRunning:id=>controller.isPersistentRunning(id),
    apply:(id,manifest)=>controller.applyManifest(id,manifest),
    failed:(id,issue)=>controller.manifestFailed(id,issue),
    changed:id=>{
      controller.emitSystem(id,'$.app.manifest.sourceChanged',{},id);
      controller.refreshInstance(id);
    },
    created:id=>controller.nodeCreated(id),
  });
  const restoreRunnerContracts=(name:string)=>{
    sources.restore();
    for (const app of store.workingApps()) {
      if (sources.manifestChanged(app.id) && sources.manifestSelection(app.id).selected?.runner===name)
        controller.refreshInstance(app.id);
    }
  };
  runner.on('restarted',name=>{
    sources.restore();
    void controller.runnerRestarted(name).then(()=>restoreRunnerContracts(name),()=>restoreRunnerContracts(name));
  });
  runner.on('configurationsChanged',()=>{
    sources.restore();
    controller.runnerCatalogChanged();
  });
  runner.on('catalogChanged',()=>controller.runnerCatalogChanged());
  runner.on('profileMcpChanged',node=>controller.emitSystem(node,'$.node.contractChanged',{}));
  const initialized=runner.initialized.then(async ()=>{
    if (closing) return;
    sources.restore();
    await controller.restoreAppInstances();
    if (closing) return;
    controller.runnerCatalogChanged();
    for (const node of store.eventRecipients()) controller.emitSystem(node.id,'$.node.init',{},node.id);
  });
  const template=process.env.PAPPAI_APP_HOST_TEMPLATE;
  const routeApp=template && createAppHttpRouter(template,address.host,name=>{
    const app=store.getByHttpName(name);
    if(!app) return undefined;
    if(app.status!=='working') return null;
    return store.hasHttp(app.id) ? sockets.socket(app.id) : undefined;
  });
  function rpc(actor:string,method:string,params:any,signal:AbortSignal,view?:FileView,context?:PermissionContext,
    onCallAllocated?:(callId:string)=>void) {
    if (context) store.validateContext(actor,context);
    switch (method) {
      case 'discover': return controller.discover(actor,params,context);
      case 'help': return controller.help(actor,params,context);
      case 'checkPermissions': return controller.checkPermissions(actor,params,context,view);
      case 'call': return controller.call(actor,params,signal,view,context,onCallAllocated);
      case 'publish': return controller.publish(actor,params,context);
      default: throw Error('Unknown RPC method');
    }
  }
  const fileOperations=createFileOperations(store);
  function fileContext(req:IncomingMessage) {
    const identity=auth.browserIdentity(req);
    if (!identity) return null;
    return {actor:identity.user,session:identity.browserSession,
      authorized:()=>auth.user(req,false,identity.browserSession)===identity.user};
  }
  let mcp:ReturnType<typeof createHttpMcp>|undefined;
  const server = createServer(async (req, res) => {
    const requestUrl = req.url ?? '/';
    const queryStart = requestUrl.indexOf('?');
    const path = queryStart === -1 ? requestUrl : requestUrl.slice(0, queryStart);
    if (req.headers.host !== address.host) {
      if (routeApp) routeApp(req,res);
      else res.writeHead(404).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (path === '/connect/mcp' || (path === '/' && queryStart !== -1 &&
      new URLSearchParams(requestUrl.slice(queryStart + 1)).has('otp'))) {
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // The terminal injects styles and uses Wasm and blob URLs for inline images.
    const workspacePolicy = req.method === 'GET' && isWebPage(path)
      ? "; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob:"
      : '';
    const formAction = path === '/terminal' ? "'none'" : "'self'";
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action " +
      formAction + workspacePolicy);

    let id = null;
    try {
      const apiPath = path.startsWith('/api/') ? path.slice('/api'.length) : path;
      if (mcpPath(path)) {
        if (address.protocol!=='https:' && !['localhost','127.0.0.1'].includes(address.hostname)) {res.writeHead(404).end();return;}
        mcp ??=createHttpMcp(address,store,controller,auth.browserIdentity,
          async(actor,method,params,signal,ctx,onCallAllocated)=>rpc(actor,method,params,signal,undefined,ctx,onCallAllocated),terminals.agentRequest);
        mcp(req,res);
        return;
      }
      if (await auth.handle(req, res, apiPath)) {
        if (apiPath === '/auth/logout') { terminals.checkSessions(); events.checkSessions(); }
        return;
      }
      if (await terminals.http(path,req,res)) return;
      if (await fileOperations.http(path,req,res,address.origin,()=>fileContext(req))) return;
      if (path === '/files' || path.startsWith('/files/')) {
        const actor=auth.user(req);
        if(!actor) { res.writeHead(401).end(); return; }
        await serveUserFiles(store,actor,req,res);
        return;
      }
      if (path === '/terminal' && !auth.user(req, false)) { res.writeHead(303, {Location: '/'}).end(); return; }
      if (req.method === 'GET' && await serveWeb(path, res, webRoot)) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (apiPath === '/session' && req.method === 'GET') {
        const identity = auth.browserIdentity(req);
        const admin = !!identity && store.isAdmin(identity.user);
        res.end(JSON.stringify({ ...(identity ?? {user:null}), canChooseSandbox: admin, canManageApps: admin }));
        return;
      }
      if (apiPath !== '/rpc' || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.origin !== address.origin) {
        res.writeHead(403).end();
        return;
      }
      const actor = auth.user(req);
      if (!actor) {
        res.writeHead(401).end();
        return;
      }
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        res.writeHead(415).end();
        return;
      }
      const request = await body(req);
      if (request?.jsonrpc !== '2.0' || !['string', 'number'].includes(typeof request.id))
        throw Error('Invalid JSON-RPC request');
      id = request.id;
      const params = request.params ?? {};
      const cancel = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) cancel.abort();
      });
      let result;
      if (request.method==='files.list') result=await listUserFiles(store,actor,params);
      else if (['files.start','files.status','files.resolve','files.cancel'].includes(request.method)) {
        const context=fileContext(req);
        if (!context) throw Error('Session expired');
        result=fileOperations.rpc(context,request.method,params);
      } else result=request.method==='call' ? await controller.browserCall(actor,params,cancel.signal) : await rpc(actor,request.method,params,cancel.signal);
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? null }));
    } catch (error) {
      if (!res.destroyed && !res.writableEnded)
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: rpcError(error),
          }),
        );
    }
  });
  const terminals = attachTerminals(server, address, store, auth.user, {
    prepareCli:runner.prepareCli.bind(runner),
    supportsProfileMcp:method=>runner.supportsProfileMcp(method.split('.')[0]),
    prepareCodexTerminal:runner.prepareCodexTerminal.bind(runner),
    watchStream:controller.watchStream.bind(controller),
    track:controller.trackStream.bind(controller),
    watchStderr:controller.watchStderr.bind(controller),
    feature:controller.streamFeature.bind(controller),
    command:(node,method,parameters)=>sources.streamCommand(node,method,parameters),
    queue:controller.queueStream.bind(controller),
    response:controller.responseStream.bind(controller),
    rpc:async (actor,method,params,view,signal,context,onCallAllocated)=>{
      if (method==='me') {
        if (context) store.validateContext(actor,context);
        const node=store.get(actor);
        if (!node) throw Error('Unknown terminal identity');
        const {id,parentId,type,name}=node;
        return {id,parentId,type,name};
      }
      return rpc(actor,method,params,signal,view,context,onCallAllocated);
    },
  });
  const events = attachEvents(server,address,store,auth.user,controller,(req,method,params)=>{
    const context=fileContext(req);
    if (!context) throw Error('Session expired');
    return fileOperations.rpc(context,method,params);
  });
  async function close() {
    closing=true;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    events.close();
    sources.close();
    controller.shutdown();
    server.closeAllConnections();
    await Promise.all([runner.close(), terminals.close(), auth.close(), fileOperations.close()]);
    await initialized.catch(()=>{});
    files.close();
    sockets.close();
    await closed;
  }
  return { server, store, controller, runner, initialized, close, enableAdminCli:terminals.enableAdmin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 3000);
  const origin = process.env.PAPPAI_ORIGIN ?? 'http://localhost:' + port;
  const file = resolve(process.env.PAPPAI_DB ?? 'data/pappai.sqlite');
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const app = createService({ db, origin });
  await app.initialized;
  if (process.platform==='linux' && process.getuid?.()===0) await app.enableAdminCli();
  app.server.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log('pappai', origin));
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    await app.close();
    db.close();
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
