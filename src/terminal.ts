import { MethodStream, encodeTerminalSize, frames, packet, writeBytes, type StreamMode } from './method-stream.ts';
import { streamHandles } from './stream-handles.ts';
import { randomUUID } from 'node:crypto';
import { workspaceMcp } from './mcp-server.ts';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { once } from 'node:events';
import { streamHttp } from './stream-http.ts';
import {prepareStdioFiles,stdioPath,type OutputChoice} from './terminal-files.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { basename, join, posix } from 'node:path';
import type { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { Assignment, Sandbox } from './runner.ts';
import { WebSocket, WebSocketServer } from 'ws';
import type { PermissionContext, Store } from './store.ts';
import type { TerminalOrigin } from './controller.ts';
import { pinProfileMcpPolicy, sandboxPrivateTmp, terminalSandboxArgs, verifyMountsCode } from './sandbox.ts';
import { isWebRpcSocket } from './events.ts';
import { adminBroker, controlFrame, terminalBroker, type BrokerRequest } from './terminal-broker.ts';
import { openDirectory, openRegularFile } from './file-view.ts';
import type { FileView } from './file-delegations.ts';
import { fileLevel } from './permits.ts';
import { readOnlyMountChecker } from './runner-installation.ts';

const bridge = verifyMountsCode + readFileSync(new URL('./terminal-pty.py', import.meta.url), 'utf8');
const limit = 1024 * 1024;
type SessionUser = (req: IncomingMessage, touch?: boolean, expectedBrowserSession?: string) => string | null;
const validDimension = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 1000;
export type TerminalView = FileView;
type CliAction = {files: string[]; argv: string[]; env?: Record<string,string>; node?:string; calls?:string[];template?:boolean};
type CodexTerminal = ReturnType<typeof import('./runner-installation.ts').codexTerminalPlan> & {admin:boolean;close():void};
export type TerminalHooks = {
  watchStream?(check:()=>void):()=>void;
  track?(stream:MethodStream,node:string,method:string):void;
  watchStderr?(stream:MethodStream,node:string,executor?:string):void;
  feature?(actor:string,node:string,method:string,input:unknown,mode:StreamMode,context?:PermissionContext,origin?:TerminalOrigin,viaMcp?:boolean):'command'|'queue'|'profile'|'stderr'|'codexUser'|'codexAdmin';
  command?(node:string,method:string,parameters:{input:unknown;caller:string}):{argv:string[];env?:Record<string,string>;cwd?:string}|undefined;
  queue?(actor:string,node:string,method:string,input:unknown,stream:MethodStream,context?:PermissionContext,view?:TerminalView):Promise<unknown>;
  response?(worker:string,id:string):{stream?:MethodStream;complete:(result:unknown,error?:Error)=>void};
  prepareCli(actor: string, node: string, method: string, input: any, signal: AbortSignal): Promise<CliAction>;
  supportsProfileMcp?(method:string):boolean;
  prepareCodexTerminal?(user:string,node:string,method:string,admin:boolean,signal:AbortSignal,
    mcp?:Record<string,boolean>,mcpPolicy?:NonNullable<Sandbox>,profileMcpChain?:Assignment['profileMcpChain']):Promise<CodexTerminal>;
  rpc(actor: string, method: string, params: any, view: TerminalView, signal: AbortSignal, ctx?:PermissionContext,
    onCallAllocated?:(callId:string)=>void): Promise<any>;
};
type Command = {command?: string; argv?: string[]; env?: Record<string,string>; cwd?:string; fileView?:'sandbox'};
type Run = {argv:string[]; cwd:string; withRpc:boolean; tty:boolean; appCommand?:boolean; caller?:string; reportStdinClosed?:boolean; env?:Record<string,string>};
type TerminalProcess = {child: ChildProcess; sandboxed: boolean};
type TerminalContext = {
  viaMcp?: boolean;
  store: Store; actor: string; hooks?: TerminalHooks; authorized: () => boolean;
  signal: AbortSignal; forceSandbox: boolean; children: Set<Promise<void>>;
  origin?:TerminalOrigin;
  depth: number; budget: {preparing: number};
  worker?:string; permissions?: PermissionContext; mounted?: TerminalView; scope?: Pick<CliAction,'node'|'calls'|'template'>;
};

// A live sandbox retains its actual mounts until process exit, including
// when permissions change while its parent shell is still open.
const userMounts=new WeakMap<Store,Set<TerminalView>>();
function checkAdminRuntime(store:Store) {
  if (process.platform!=='linux') throw Error('The web terminal requires a pappai Linux container');
  const dirs=['/lib','/lib64','/usr/lib','/usr/lib64','/usr/local/lib','/etc/ld.so.conf.d','/etc/codex'];
  const files=['/usr/local/bin/node','/usr/local/bin/pappai','/usr/bin/python3','/bin/sh',
    '/etc/gitconfig','/etc/ld.so.preload','/etc/ld.so.cache','/etc/ld.so.conf','/etc/ld-musl-'+
    ({x64:'x86_64',arm64:'aarch64'}[process.arch as 'x64'|'arm64'] ?? process.arch)+'.path'];
  for (const name of ['git','bash','rg'])
    for (const dir of ['/usr/local/bin','/usr/bin','/bin']) {
      const path=dir+'/'+name;
      files.push(path);
      if (existsSync(path)) break;
    }
  const canonical=(paths:string[])=>[...new Set(paths.flatMap(path=>existsSync(path) ? [path,realpathSync(path)] : [path]))];
  const libraries=canonical(dirs),executables=canonical(files);
  const readonly=readOnlyMountChecker();
  function check(view:TerminalView) {
    if (!view.sandbox?.write.length) return;
    const writable=view.sandbox.write.filter(path=>existsSync(path) && !readonly(path));
    const granted=(path:string)=>!readonly(path) && view.allows(path,true) &&
      writable.some(dir=>dir==='/' || path===dir || path.startsWith(dir+'/'));
    if (executables.some(granted) || libraries.some(dir=>granted(dir) || writable.some(path=>path.startsWith(dir+'/'))))
      throw Error('A restricted USER can write the administrative terminal runtime');
  }
  for (const view of userMounts.get(store) ?? []) check(view);
  for (const subject of store.eventRecipients())
    if (subject.type==='user' && subject.status==='working' && !store.isAdmin(subject.id)) check(store.fileSnapshot(subject.id));
}

function checkCommand(command: Command, caller?:string) {
  if (command.fileView !== undefined && (command.fileView !== 'sandbox' || !command.argv))
    throw Error('Invalid terminal file view');
  if (command.cwd !== undefined && (typeof command.cwd !== 'string' || !posix.isAbsolute(command.cwd) ||
      command.cwd.includes('\0') || posix.normalize(command.cwd) !== command.cwd ||
      command.cwd.length > 4096 || command.cwd.length > 1 && command.cwd.endsWith('/')))
    throw Error('Enter an absolute working directory');
  if (command.command !== undefined) {
    if (typeof command.command !== 'string' || !command.command.trim() || command.command.includes('\0') ||
        command.argv !== undefined) throw Error('Enter a terminal command');
  } else if (!Array.isArray(command.argv) || !command.argv.length || !command.argv[0] ||
      command.argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw Error('Invalid terminal argv');
  if (command.env !== undefined && (!command.env || typeof command.env !== 'object' || Array.isArray(command.env) ||
      Object.entries(command.env).some(([k,v]) => !k || /[=\0]/.test(k) ||
        k.startsWith('PAPPAI_') && !(k==='PAPPAI_CALLER' && caller!==undefined && v===caller) ||
        typeof v !== 'string' || v.includes('\0')))) throw Error('Invalid terminal environment');
}

async function prepare(context: TerminalContext, cli: any) {
  if (!context.hooks || !cli || typeof cli.node !== 'string' || !cli.node || typeof cli.method !== 'string' || !cli.method ||
      Object.keys(cli).some(key => !['node', 'method', 'input'].includes(key)))
    throw Error('Invalid terminal CLI action');
  if (context.depth > 4 || context.budget.preparing + context.children.size >= 16)
    throw Error('Too many terminal CLI actions');
  context.budget.preparing++;
  try {
    const input = cli.input === undefined ? {} : cli.input;
    function check() {
      if (context.permissions && !context.store.contextAllows(context.actor,context.permissions,cli.node,'methods',cli.method,input))
        throw Error('Permission denied');
    }
    check();
    const descriptor = await context.hooks.prepareCli(context.actor, cli.node, cli.method, input, context.signal);
    check();
    return descriptor;
  } finally { context.budget.preparing--; }
}

function runOptions(params: any): Run {
  if (!params || typeof params !== 'object' || typeof params.tty !== 'boolean' || typeof params.withRpc !== 'boolean' ||
      typeof params.cwd !== 'string' || !posix.isAbsolute(params.cwd) || params.cwd.includes('\0') ||
      posix.normalize(params.cwd) !== params.cwd || (params.cwd !== '/' && params.cwd.endsWith('/')) ||
      Buffer.byteLength(params.cwd) > 4096 ||
      Object.keys(params).some(key => !['argv','env','tty','withRpc','cwd'].includes(key)))
    throw Error('Invalid run arguments');
  checkCommand({argv:params.argv, env:params.env});
  if (Object.keys(params.env ?? {}).some(key => !['TERM','LANG','LC_ALL','LC_CTYPE','COLORTERM'].includes(key)))
    throw Error('Invalid run environment');
  return params;
}

function openStream(context:TerminalContext,params:any,cols:number,rows:number,sixel=false) {
  const {actor,hooks,permissions}=context;
  const {node,method,input={},mode='terminal',timeoutMs=86400000}=params ?? {};
  if (!Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>86400000) throw Error('Invalid timeout');
  if (!hooks?.feature || !['pipe','terminal'].includes(mode) || typeof method!=='string' || typeof node!=='string' ||
      !validDimension(cols) || !validDimension(rows) || Buffer.byteLength(JSON.stringify(input))>10240) throw Error('Invalid stream call');
  if (context.depth>4 || context.budget.preparing+context.children.size>=16) throw Error('Too many terminal processes');
  const origin=context.forceSandbox ? 'sandbox' : context.origin;
  const feature=()=>hooks.feature!(actor,node,method,input,mode,permissions,origin,context.viaMcp);
  const kind=feature();
  const codex=kind==='codexUser' || kind==='codexAdmin';
  if (codex && context.scope) throw Error('Operation outside the CLI launch permissions');
  const filePermissions=kind==='codexUser' ? codexFilePermissions(context.store,actor,permissions) : permissions;
  const wantsMcp=codex && Object.entries(input.mcp ?? {}).some(([name,selected])=>name!=='pappai' && selected===true);
  const mcpPolicy=(profile=node)=>pinProfileMcpPolicy(
    context.store.profileMcpPolicy(profile,actor,filePermissions,context.mounted?.sandbox ?? undefined,kind==='codexAdmin'),
    wantsMcp ? context.mounted?.mountSources : undefined);
  const profileChain=()=>context.store.profileChain(node,method.split('.')[0]);
  const preparedChain=codex ? profileChain() : undefined;
  const inheritedMcpPolicies=()=>profileChain().map(id=>({id,policy:mcpPolicy(id)}));
  const preparedInheritedMcp=preparedChain && preparedChain.length>1 && hooks.supportsProfileMcp?.(method)
    ? inheritedMcpPolicies() : undefined;
  const preparedMcp=codex && hooks.supportsProfileMcp?.(method) ? mcpPolicy() : undefined;
  const check=()=>{
    context.signal.throwIfAborted();
    if (!context.authorized() || feature()!==kind) throw Error('Stream authorization expired');
    if (preparedChain && !isDeepStrictEqual(preparedChain,profileChain())) throw Error('Profile authorization source changed');
    if (preparedMcp && wantsMcp && !isDeepStrictEqual(preparedMcp,mcpPolicy())) throw Error('Profile MCP permissions changed');
    if (preparedInheritedMcp && wantsMcp && !isDeepStrictEqual(preparedInheritedMcp,inheritedMcpPolicies()))
      throw Error('Profile MCP permissions changed');
  };
  const stream=new MethodStream(mode,cols,rows,check);
  stream.sandboxed=kind!=='codexAdmin';
  hooks.track?.(stream,node,method);
  const abort=()=>stream.cancel();
  context.signal.addEventListener('abort',abort,{once:true});
  const unwatch=hooks.watchStream?.(()=>{
    try {check();if (kind==='codexAdmin') checkAdminRuntime(context.store);}
    catch {stream.cancel();}
  });
  const timeout=setTimeout(abort,timeoutMs);
  const cleanup=()=>{ unwatch?.(); clearTimeout(timeout); context.signal.removeEventListener('abort',abort); };
  stream.once('cancel',cleanup);
  stream.once('finished',cleanup);
  async function start() {
    let session:CodexTerminal|undefined;
    const execution=new AbortController();
    try {
      stream.check();
      if (kind==='stderr') {
        hooks!.watchStderr!(stream,node,input.executor);
      } else if (kind==='queue') {
        const result=await hooks!.queue!(actor,node,method,input,stream,permissions,context.mounted);
        if (!stream.accepted) {
          stream.accept(method);
          if (result!==undefined) await writeBytes(stream.output,packet(1,Buffer.from(JSON.stringify(result))));
        }
        stream.finish(0);
      } else {
        const running:TerminalContext={...context,
          signal:AbortSignal.any([stream.life.signal,execution.signal]),
          authorized:()=>{try {check();return true;} catch {return false;}}};
        let process:TerminalProcess;
        if (codex) {
          if (!hooks!.prepareCodexTerminal) throw Error('Codex terminal unavailable');
          if (kind==='codexAdmin') checkAdminRuntime(context.store);
          if (context.budget.preparing+context.children.size>=16) throw Error('Too many terminal processes');
          context.budget.preparing++;
          const cwd=kind==='codexAdmin' ? '/workspace' : context.store.userEnv(actor).HOME ?? '/tmp';
          try {session=await hooks!.prepareCodexTerminal(actor,node,method,kind==='codexAdmin',stream.life.signal,input.mcp,
            preparedMcp && {...preparedMcp,cwd},preparedInheritedMcp?.map(({id,policy})=>({id,policy:{...policy,cwd}})));}
          finally {context.budget.preparing--;}
          stream.check();
          const argv=session.admin
            ? ['/usr/local/bin/node',session.bootstrap,session.binary,session.socket,actor]
            : ['/usr/local/bin/node','/run/pappai/cli/1','/run/pappai/cli/0','/run/pappai/model.sock'];
          if (kind==='codexUser') running.forceSandbox=true;
          process=launch(running,{argv,...(sixel && {env:{TERM:'xterm-sixel'}})},cols,rows,undefined,undefined,session);
        } else if (kind==='profile') {
          const action=await hooks!.prepareCli(actor,node,method,input,stream.life.signal);
          stream.check();
          process=launch(running,action,cols,rows,action);
        } else {
          const command=hooks!.command!(node,method,{input,caller:actor});
          if (!command) throw Error('Missing stream command');
          const appContext={...running,actor:node,origin:'executor' as const,
            permissions:undefined,mounted:undefined,scope:undefined,worker:undefined,forceSandbox:false};
          const run={argv:command.argv,cwd:command.cwd ?? '/tmp',withRpc:true,appCommand:true,caller:actor,
            tty:mode==='terminal',reportStdinClosed:true};
          process=launch(appContext,command,cols,rows,undefined,run);
        }
        const {child}=process;
        let diagnostic='';
        child.stderr!.on('data',bytes=>{diagnostic=(diagnostic+bytes.toString()).slice(-2048);});
        child.on('error',error=>{diagnostic=error.message;});
        try { await stream.bridge(child.stdout!,child.stdin!,kind==='profile' ? undefined : method); }
        catch(error) { throw diagnostic ? Error(diagnostic) : error; }
      }
    } catch(error) {
      if (stream.life.signal.aborted) return;
      const message=kind==='command' ? 'APP stream command failed' : (error as Error).message;
      if (!stream.accepted) {stream.emit('startFailed',message); stream.finish(1);}
      else {try {await writeBytes(stream.output,packet(2,Buffer.from(message)));} finally {stream.finish(1);} }
    } finally {execution.abort();session?.close();}
  }
  setImmediate(()=>void start().catch(()=>stream.cancel()));
  return stream;
}

function openCommandStream(context:TerminalContext,command:Command,cols:number,rows:number) {
  const check=()=>{
    context.signal.throwIfAborted();
    if (!context.authorized()) throw Error('Terminal session expired');
  };
  const stream=new MethodStream('pipe',cols,rows,check);
  const signal=AbortSignal.any([stream.life.signal,context.signal]);
  setImmediate(async()=>{
    try {
      stream.check();
      const {child,sandboxed}=launch({...context,signal},command,cols,rows,undefined,undefined,undefined,true);
      stream.sandboxed=sandboxed;
      let diagnostic='';
      child.stderr!.on('data',bytes=>{diagnostic=(diagnostic+bytes.toString()).slice(-2048);});
      child.once('error',error=>{diagnostic=error.message;});
      try {await stream.bridge(child.stdout!,child.stdin!);}
      catch (error) {throw diagnostic ? Error(diagnostic) : error;}
    } catch (error) {
      if (signal.aborted) return;
      const message=(error as Error).message;
      if (!stream.accepted) stream.emit('startFailed',message);
      else {try {await writeBytes(stream.output,packet(2,Buffer.from(message)));} catch { /* The client disconnected. */ }}
      stream.finish(1);
    }
  });
  return stream;
}

async function relaySocket(stream:MethodStream,socket:Socket) {
  stream.on('started',program=>socket.write(controlFrame({started:true,program})));
  stream.on('startFailed',error=>socket.write(controlFrame({startFailed:true,error})));
  stream.once('cancel',()=>socket.destroy());
  const receive=async()=>{
    for await (const {kind,data} of frames(socket)) {
      stream.check();
      if (kind===1 && !stream.inputEnded) await writeBytes(stream.input,data);
      else if (kind===2 && data.length===4) stream.resize(data.readUInt16BE(2),data.readUInt16BE(0));
      else if (kind===3 && !data.length) stream.endInput();
      else throw Error('Invalid stream input');
    }
  };
  void receive().catch(()=>stream.cancel());
  try {
    for await (const chunk of stream.output) await writeBytes(socket,chunk);
    socket.end(controlFrame({exitCode:stream.result ?? 1}));
  } catch {socket.destroy();} finally {stream.cancel();}
}

async function relayNested(context: TerminalContext, request: BrokerRequest, socket: Socket) {
  if (!validDimension(request.cols) || !validDimension(request.rows)) throw Error('Invalid terminal dimensions');
  if (context.depth > 4 || context.budget.preparing + context.children.size >= 16) throw Error('Too many terminal processes');
  // The client waits for the child's startup frame before forwarding terminal input.
  const earlyInput = () => socket.destroy();
  socket.on('data', earlyInput);
  const run = request.method === 'run' ? runOptions(request.params) : undefined;
  if (!run && context.hooks?.feature) {
    socket.removeListener('data',earlyInput);
    return relaySocket(openStream(context,request.params,request.cols!,request.rows!),socket);
  }
  const descriptor = run ? undefined : await prepare(context, request.params);
  socket.removeListener('data', earlyInput);
  socket.pause();
  context.signal.throwIfAborted();
  const command = run ?? descriptor!;
  const {child} = launch(context, {argv: command.argv, env: command.env}, request.cols!, request.rows!, descriptor,run);
  socket.pipe(child.stdin!);
  child.stdout!.pipe(socket, {end: false});
  let diagnostic = '';
  child.stderr!.on('data', bytes => { diagnostic = (diagnostic + bytes.toString()).slice(-2048); });
  child.on('error', error => { diagnostic = error.message; });
  child.once('close', code => {
    if (socket.destroyed) return;
    if (code !== 0 && diagnostic) socket.end(controlFrame({error: diagnostic.trim()}));
    else socket.end();
  });
}

const attached=new WeakMap<MethodStream,Set<string>>();
async function response(context:TerminalContext,params:any,socket:Socket) {
  const {id,action}=params ?? {};
  if (!context.worker || !context.hooks?.response || typeof id!=='string') throw Error('Unknown stream call');
  const {stream,complete}=context.hooks.response(context.worker,id);
  const check=()=>{
    context.signal.throwIfAborted();
    context.store.validateContext(context.actor,context.permissions);
    context.hooks!.response!(context.worker!,id);
  };
  const done=(value:unknown)=>socket.end(controlFrame({result:value}));
  if (!stream) {
    if (action==='return') complete(params.value);
    else if (action==='throw') complete(undefined,Error(typeof params.value==='string' ? params.value : JSON.stringify(params.value)));
    else throw Error('This call has no stream');
    done(null);
    return;
  }
  if (action==='term') {
    if (!params.watch) {done(stream.term());return;}
    const unwatch=context.hooks?.watchStream?.(()=>{try {check();} catch {stream.cancel();socket.destroy();}});
    const write=()=>{if(socket.writableLength>65536) socket.destroy(); else socket.write(controlFrame({result:stream.term()}));};
    const end=()=>socket.end(controlFrame({end:true}));
    stream.on('resize',write);stream.once('finished',end);stream.once('cancel',end);
    socket.once('close',()=>{unwatch?.();stream.off('resize',write);stream.off('finished',end);stream.off('cancel',end);});
    write();return;
  }
  if (['exit','throw','return'].includes(action)) {
    if (action!=='exit' && stream.accepted) throw Error('Stream already accepted');
    if (action==='exit') {
      if (!Number.isInteger(params.value) || params.value<0 || params.value>255) throw Error('Invalid exit code');
      stream.accept('response');stream.finish(params.value);complete(undefined);
    } else if (action==='throw') {
      stream.accept('response');await writeBytes(stream.output,packet(2,Buffer.from(JSON.stringify(params.value))));
      stream.finish(1);complete(undefined);
    } else complete(params.value);
    done(null);return;
  }
  const channels=attached.get(stream) ?? new Set<string>();
  if (!['stdin','stdout','stderr','exec'].includes(action) || channels.has(action) || channels.has('exec') ||
      (action==='exec' && stream.accepted)) throw Error('Channel unavailable');
  attached.set(stream,channels); channels.add(action);
  const unwatch=context.hooks?.watchStream?.(()=>{
    try {check();}
    catch {stream.cancel();}
  });
  const life=AbortSignal.any([stream.life.signal,context.signal]);
  const end=()=>socket.destroy();
  stream.once('cancel',end);
  const closed=()=>{unwatch?.();stream.off('cancel',end);if(action!=='stdin')channels.delete(action);};
  try {
    if (action==='exec') {
      const run=runOptions({...params.run,tty:stream.mode==='terminal'});
      const {child}=launch({...context,signal:life},run,stream.cols,stream.rows,undefined,run);
      child.stderr!.resume(); child.on('error',()=>{});
      try {await stream.bridge(child.stdout!,child.stdin!);}
      catch(error) {
        if (stream.accepted) complete(undefined,error as Error);
        throw error;
      }
      complete(undefined);done(stream.result);return;
    }
    stream.accept('response');
    if (action==='stdin') {
      stream.ready();
      const readerClosed=()=>stream.endInput(false,true);
      socket.once('close',readerClosed);
      try {
        for await (const data of stream.input.iterator({destroyOnReturn:false})) {
          check(); await writeBytes(socket,packet(1,data));
        }
        socket.end(controlFrame({exitCode:stream.inputAborted ? 1 : 0}));
      } finally {socket.off('close',readerClosed);readerClosed();}
    } else {
      socket.write(controlFrame({ready:true}));
      for await (const {kind,data} of frames(socket)) {
        check();
        if (kind===3 && !data.length) {done(null);return;}
        if (kind!==1 || data.length>65536) throw Error('Invalid writer frame');
        await writeBytes(stream.output,packet(action==='stderr' ? 2 : 1,data));
      }
    }
  } finally {closed();}
}

function checkScope(scope:TerminalContext['scope'],method:string,params:any) {
  if (!scope || ['me','run'].includes(method) || scope.template && ['discover','help'].includes(method)) return;
  if (method==='call' && params?.node===scope.node && scope.calls?.includes(params?.method)) return;
  throw Error('Operation outside the CLI launch permissions');
}

async function terminalRpc(context:TerminalContext,method:string,params:any,view:TerminalView,signal:AbortSignal,
  onCallAllocated?:(callId:string)=>void) {
  const {actor,store,scope,permissions}=context;
  let caller=actor, bounds=permissions;
  if (scope?.template && method==='call') {
    if (!store.contextAllows(actor,permissions,params.node,'methods',params.method,params.data ?? {})) throw Error('Permission denied');
    caller='~';
    if (actor!=='~') bounds=[...(store.restrict('~',undefined,[actor]) ?? []),...(permissions ?? [])];
  }
  return context.hooks!.rpc(caller,method,params,view,signal,bounds,onCallAllocated);
}

async function localMcp(context:TerminalContext,socket:Socket,view:TerminalView) {
  const {actor,signal,permissions,store,hooks}=context;
  function check() {
    signal.throwIfAborted();
    if (view.revoked || !context.authorized()) throw Error('Terminal session expired');
    store.validateContext(actor,permissions ?? []);
  }
  check();
  // This registry exists only for the lifetime of this connection.
  const handles=streamHandles();
  const owner=randomUUID();
  const server=workspaceMcp(store,actor,check,async(method,params,requestSignal,onCallAllocated)=>{
    checkScope(context.scope,method,params);
    const operation=AbortSignal.any([signal,requestSignal]);
    operation.throwIfAborted();
    if (method.startsWith('stream.')) {
      return handles.request(owner,method,params,()=>openStream(context,params,params.cols ?? 80,params.rows ?? 24),
        15*60_000,hooks?.watchStream,operation);
    }
    return terminalRpc(context,method,params,view,operation,onCallAllocated);
  });
  const close=()=>socket.destroy();
  const unwatch=hooks?.watchStream?.(()=>{try {check();} catch {close();}});
  signal.addEventListener('abort',close,{once:true});
  server.onclose=close;
  try {
    const closed=once(socket,'close');
    await server.connect(new StdioServerTransport(socket,socket,{maxBufferSize:1024*1024}));
    socket.write(controlFrame({ready:true}));
    await closed;
  } finally {
    unwatch?.();
    signal.removeEventListener('abort',close);
    handles.close();
    await server.close();
  }
}

async function dispatch(context: TerminalContext, request: BrokerRequest, socket: Socket, mounted: TerminalView) {
  const {actor,store,signal}=context;
  const permissions=store.restrict(actor,context.permissions,request.restrictPermissions,request.permissions);
  const view=permissions ? {...mounted,get revoked() {return mounted.revoked;},
    allows:(path:string,write=false)=>mounted.allows(path,write) && store.fileSnapshot(actor,permissions).allows(path,write)} : mounted;
  if (request.method==='mcp') {
    if (request.asNode!==undefined && store.get(actor)?.type!=='user') throw Error('Expected an active USER');
    return localMcp({...context,permissions,mounted:view,viaMcp:true},socket,view);
  }
  checkScope(context.scope,request.method,request.params);
  if (request.method==='response') return response({...context,permissions},request.params,socket);
  if (request.method==='cli' || request.method==='run') return relayNested({...context,permissions},request,socket);
  const result=await terminalRpc({...context,permissions},request.method,request.params ?? {},view,signal);
  if (!signal.aborted && context.authorized()) socket.end(controlFrame({result:result ?? null}));
  else socket.destroy();
}

// Pin only the working subtree. Its parent may rename entries while a new
// namespace is being built. Neither mount nor RPC follows user-owned links.
function pinWorkingDirectory(actor:string, path:string, parent:TerminalView): number | undefined {
  const within = (root:string) => path === root || path.startsWith(root + '/');
  try {
    if (parent.sharedCwd && within(parent.sharedCwd.path))
      return openDirectory(path.slice(parent.sharedCwd.path.length) || '/',parent.sharedCwd.fd);
    if (parent.scratch && within(parent.scratch.path))
      return openDirectory(join(parent.scratch.source,path.slice(parent.scratch.path.length)));
    return openDirectory(join(parent.privateTmp ?? sandboxPrivateTmp(actor),path.slice('/tmp/'.length)));
  } catch (error) {
    if (['ENOENT','ENOTDIR','EACCES','ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
}

function codexFilePermissions(store:Store,actor:string,permissions?:PermissionContext) {
  // Use this ceiling for mounts and file RPC. Method RPC keeps the USER context.
  return store.restrict(actor,permissions,undefined,[{write:'/workspace',network:true}]);
}

function launch(context: TerminalContext, command: Command, cols: number, rows: number, action?: CliAction, run?:Run, codex?:CodexTerminal, pipe=false): TerminalProcess {
  const {store, actor, hooks, signal, authorized, forceSandbox} = context;
  if (process.platform !== 'linux') throw Error('The web terminal requires a pappai Linux container');
  signal.throwIfAborted();
  if (!authorized()) throw Error('Terminal session expired');
  if (context.children.size >= 16) throw Error('Too many terminal processes');
  const filePermissions=codex && !codex.admin ? codexFilePermissions(store,actor,context.permissions) : context.permissions;
  const view: TerminalView = store.fileSnapshot(actor,filePermissions,context.mounted?.sandbox ?? undefined,forceSandbox);
  if (run?.appCommand && !view.sandbox) throw Error('APP sandbox required');
  if (!view.sandbox && (action || (run && !run.appCommand))) {
    view.sandbox = {read: [], write: [], network: true};
    view.allows = (path, write = false) => path === '/tmp' || path.startsWith('/tmp/') ||
      fileLevel([], path) >= (write ? 2 : 1);
  }
  const sandbox = view.sandbox;
  const workspaceCwd = !!sandbox && command.cwd === '/workspace';
  if (command.cwd !== undefined && sandbox && !workspaceCwd && command.cwd !== '/' && !view.allows(command.cwd))
    throw Error('Terminal working directory is unavailable');
  if (codex && (codex.admin ? sandbox || forceSandbox || context.mounted?.sandbox : !sandbox))
    throw Error('Codex terminal isolation changed');
  if (codex?.admin) checkAdminRuntime(store);
  const codexCwd=codex && (codex.admin ? '/workspace' : store.userEnv(actor).HOME ?? '/tmp');
  if (codex && (!codexCwd || !posix.isAbsolute(codexCwd) || posix.normalize(codexCwd)!==codexCwd ||
      !view.allows(codexCwd) || (codex.admin && realpathSync(codexCwd)!==codexCwd)))
    throw Error('Codex working directory is unavailable');
  const cwd = sandbox ? '/tmp' : '/root';
  const env = {TERM: 'xterm-256color', HOME: cwd, LANG: 'C.UTF-8', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'};
  const settings = {cwd:workspaceCwd ? '/workspace' : cwd, command: '/usr/bin/python3', env};
  const args = ['-I', '-c', bridge];
  const fds: number[] = [];
  const setupFds:number[] = [];
  const life = new AbortController();
  const active = AbortSignal.any([signal, life.signal]);
  let broker: ReturnType<typeof terminalBroker> | undefined;
  let unwatchAdmin:(()=>void)|undefined;
  let scratchMountpoint: string | undefined;
  let ownedTmp: string | undefined;
  let codexHome:string|undefined;
  function cleanup() {
    view.revoked = true;
    userMounts.get(store)?.delete(view);
    unwatchAdmin?.();
    life.abort();
    broker?.close();
    if (view.scratch) {
      try { rmSync(view.scratch.source, {recursive: true, force: true, maxRetries: 3}); }
      catch (error) { console.error('Could not remove terminal scratch directory:', (error as NodeJS.ErrnoException).code); }
    }
    if (scratchMountpoint) { try { rmdirSync(scratchMountpoint); } catch {} }
    if (view.sharedCwd) closeSync(view.sharedCwd.fd);
    if (view.mountSources) for (const fd of view.mountSources.values()) closeSync(fd);
    for (const directory of [ownedTmp,codexHome]) if (directory) {
      try { rmSync(directory,{recursive:true,force:true,maxRetries:3}); }
      catch (error) { console.error('Could not remove run temporary directory:', (error as NodeJS.ErrnoException).code); }
    }
  }
  try {
    if ((sandbox || codex || run?.appCommand || context.origin==='browser') && hooks && (run ? run.withRpc : !action || action.calls?.length))
      broker = terminalBroker(() => !active.aborted && authorized(), (request, socket, connectionSignal) =>
        dispatch({...context, signal: AbortSignal.any([active,connectionSignal]), depth: context.depth + 1,
          origin: sandbox ? 'sandbox' : context.origin,
          scope: action ?? context.scope, mounted:view},request,socket,view),undefined,codex?.admin ? actor : undefined);
    if (run && !run.appCommand) {
      view.privateTmp = ownedTmp = mkdtempSync('/run/pappai-run-');
      if (context.mounted?.sandbox && run.cwd.startsWith('/tmp/')) {
        const fd = pinWorkingDirectory(actor,run.cwd,context.mounted);
        if (fd !== undefined) view.sharedCwd = {path:run.cwd,fd};
      }
    } else if (context.mounted?.privateTmp) view.privateTmp = context.mounted.privateTmp;
    if (codex && !codex.admin) {
      // Clients opening a terminal without a parent sandbox get fresh scratch space.
      if (context.viaMcp && !context.mounted?.sandbox)
        view.privateTmp = ownedTmp = mkdtempSync('/run/pappai-run-');
      codexHome=mkdtempSync('/run/pappai-codex-home-');
      for (const file of [codex.binary,codex.bootstrap,codex.codeModeHost]) fds.push(openRegularFile(file,'read'));
      if (codex.mcp) {
        if (!codex.mcp.requirements) throw Error('Missing terminal MCP requirements');
        for (const file of [codex.mcp.client,codex.mcp.requirements]) fds.push(openRegularFile(file,'read'));
      }
    }
    if (action) {
      if (!sandbox || !Array.isArray(action.files) || action.files.length > 64) throw Error('Invalid terminal CLI files');
      for (const file of action.files) fds.push(openRegularFile(file, 'read'));
      const source = mkdtempSync('/run/pappai-cli-');
      view.scratch = {source, path: '/tmp/' + basename(source)};
      const mountpoint = join(view.privateTmp ?? sandboxPrivateTmp(actor), basename(source));
      // Never mount over a pre-existing name in the USER-writable directory.
      mkdirSync(mountpoint, {mode: 0o700});
      scratchMountpoint = mountpoint;
    }
    checkCommand(command,run?.appCommand ? run.caller : undefined);
    const childFds = [...fds,...(view.sharedCwd ? [view.sharedCwd.fd] : [])];
    const verifyMounts: {path:string; mode:string; inode?:string; dev?:string}[] = [];
    const options = sandbox && terminalSandboxArgs({appId: actor, sandbox, settings}, {
      syntheticCwd:workspaceCwd,
      socket:broker?.path,modelSocket:codex?.socket,mcpSocket:codex?.mcp?.socket,mcpRequirements:!!codex?.mcp,
      codexHome,files:fds.length,scratch:view.scratch,
      privateTmp:view.privateTmp,sharedCwd:view.sharedCwd?.path,
      sources:view.mountSources = new Map(),parentSources:context.mounted?.mountSources,setupFds,verifyMounts,
      parentAllowsWrite:context.mounted && (path => context.mounted!.allows(path,true)),
      passFd:fd => 4 + childFds.push(fd)});
    const defaults=(sandbox && !codex && !run && !action && context.depth===0) ? store.userEnv(actor) : {};
    const mcp=codex?.mcp && {pappai:codex.mcp.pappai,servers:codex.mcp.servers,
      client:codex.admin ? codex.mcp.client : '/run/pappai/cli/3',
      socket:codex.admin ? codex.mcp.socket : '/run/pappai/mcp.sock'};
    const childEnv = {...defaults,...command.env,
      ...(mcp && {PAPPAI_TERMINAL_MCP:JSON.stringify(mcp)}),
      ...(codexCwd && sandbox && {HOME:codexCwd}),
      ...(!sandbox && broker && {PAPPAI_RPC_SOCKET:broker.path}),
      ...(view.scratch && {PAPPAI_CLI_TMP: view.scratch.path})};
    if (run?.appCommand && run.cwd!=='/' && !view.allows(run.cwd)) throw Error('APP working directory is unavailable');
    const home=Object.hasOwn(childEnv,'HOME') ? (childEnv as Record<string,string>).HOME : undefined;
    const initialHome=!action && !run && home && posix.isAbsolute(home) && view.allows(home) ? home : undefined;
    const {fileView,...launchCommand}=command;
    if (fileView==='sandbox' && !sandbox) {
      const privatePath=(path:string) => path==='/tmp' || path.startsWith('/tmp/') ? sandboxPrivateTmp(actor)+path.slice(4) : path;
      if (launchCommand.cwd) launchCommand.cwd=privatePath(launchCommand.cwd);
      if (launchCommand.argv?.[0]) {
        const [program,...argv]=launchCommand.argv;
        launchCommand.argv=[privatePath(program),...argv];
      }
    }
    const data = Buffer.from(JSON.stringify({...launchCommand, env: childEnv,
      ...(command.cwd !== undefined ? {strictCwd:true,cwdError:'Terminal working directory is unavailable'} : initialHome && {cwd:initialHome}),
      ...(verifyMounts.length && {verifyMounts}),
      ...(pipe && {tty:false,reportStdinClosed:true}),
      ...(codex && {cwd:codexCwd,strictCwd:true,cwdError:'Codex working directory is unavailable'}),
      ...(run && {tty:run.tty,strictCwd:run.appCommand,reportStdinClosed:run.reportStdinClosed,cwd:run.cwd==='/' || view.allows(run.cwd) ? run.cwd : '/tmp'})}));
    if (data.length > 65536) throw Error('Terminal command is too long');
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length);
    header.writeUInt16BE(rows, 4);
    header.writeUInt16BE(cols, 6);
    let child: ChildProcess;
    signal.throwIfAborted();
    if (!authorized()) throw Error('Terminal session expired');
    if (sandbox?.write.length && store.get(actor)?.type==='user' && (codex || !store.isAdmin(actor))) {
      const mounts=userMounts.get(store) ?? new Set<TerminalView>();
      userMounts.set(store,mounts);
      mounts.add(view);
    }
    if (options) {
      child = spawn('/usr/bin/bwrap', [...options, '--', settings.command, ...args], {
        env: {PATH: env.PATH}, stdio: ['pipe', 'pipe', 'pipe', 'ignore', 'pipe', ...childFds],
      });
      (child.stdio[4] as Readable).resume();
    } else child = spawn(settings.command, args, {cwd, env, stdio: 'pipe'});
    function stop() {
      view.revoked = true;
      broker?.close();
      child.stdin!.end();
      child.stdout!.resume();
      if (child.exitCode === null && child.signalCode === null) child.kill(sandbox ? 'SIGKILL' : 'SIGTERM');
    }
    if (codex && !codex.admin) {
      const snapshot=JSON.stringify(sandbox);
      unwatchAdmin=hooks?.watchStream?.(()=>{
        try {
          if (authorized() && !context.mounted?.revoked &&
              JSON.stringify(store.fileSnapshot(actor,context.permissions,context.mounted?.sandbox ?? undefined,true).sandbox)===snapshot) return;
        } catch {}
        stop();
      });
    } else if (!sandbox && !codex && context.origin==='browser')
      unwatchAdmin=hooks?.watchStream?.(()=>{
        try {if (authorized() && store.contextAdmin(actor,context.permissions)) return;} catch {}
        stop();
      });
    signal.addEventListener('abort', stop, {once: true});
    child.stdin!.on('error', () => {});
    child.stdin!.write(Buffer.concat([header, data]));
    const done = new Promise<void>(resolve => child.once('close', () => {
      signal.removeEventListener('abort', stop);
      cleanup();
      resolve();
    }));
    context.children.add(done);
    void done.then(() => context.children.delete(done));
    return {sandboxed: !!sandbox, child};
  } catch (error) { cleanup(); throw error; }
  finally { for (const fd of [...fds,...setupFds]) closeSync(fd); }
}

function rejectStart(ws: WebSocket, manual: boolean, error: string, code = 1011) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(manual ? {error, startFailed: true} : {error}));
  ws.close(code);
}

function relayTerminal(ws: WebSocket, {child, sandboxed}: ReturnType<typeof launch>,
  manual: boolean,
  authorized: (touch: boolean) => boolean,
) {
  const input = child.stdin!, output = child.stdout!;
  let diagnostic = '';
  child.stderr!.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-2048); });
  child.on('error', error => { diagnostic = error.message; });
  let started = false, completed = false;
  let unrendered = 0;
  let pending = Buffer.alloc(0);
  output.on('data', (chunk: Buffer) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 5) {
      const kind = pending[0], length = pending.readUInt32BE(1);
      if (length > limit || (kind !== 0 && kind !== 1)) return ws.terminate();
      if (pending.length < length + 5) break;
      const data = pending.subarray(5, length + 5);
      pending = pending.subarray(length + 5);
      if (kind === 1) {
        if (!started || completed || ws.bufferedAmount > limit) return ws.terminate();
        unrendered += length;
        if (unrendered >= 131072) output.pause();
        ws.send(data);
      } else {
        let info;
        try { info = JSON.parse(data.toString()); }
        catch { return ws.terminate(); }
        if (!started && info?.startFailed === true && typeof info.error === 'string') return rejectStart(ws, manual, info.error);
        if (!started && info?.started === true && typeof info.program === 'string') {
          started = true;
          ws.send(JSON.stringify(manual ? {started: true, program: info.program, sandboxed} : {sandboxed}));
        } else if (started && !completed && Number.isInteger(info?.exitCode)) {
          completed = true;
          if (manual) ws.send(JSON.stringify({exitCode: info.exitCode}));
        } else return ws.terminate();
      }
    }
  });
  ws.on('message', (raw, binary) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!authorized(binary) || input.writableLength > limit) return ws.terminate();
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    let data = bytes;
    if (!binary) {
      try {
        const {cols, rows, pixelWidth, pixelHeight, rendered} = JSON.parse(bytes.toString());
        if (rendered !== undefined) {
          if (!Number.isInteger(rendered) || rendered < 1 || rendered > unrendered) throw Error();
          unrendered -= rendered;
          if (unrendered < 65536) output.resume();
          return;
        }
        data = encodeTerminalSize(cols,rows,pixelWidth,pixelHeight);
      } catch { ws.close(1008, 'Invalid terminal control'); return; }
    }
    const header = Buffer.alloc(5);
    header[0] = binary ? 1 : 2;
    header.writeUInt32BE(data.length, 1);
    input.write(Buffer.concat([header, data]));
  });
  child.once('close', (code, signal) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!started && !signal && (diagnostic || code !== 0)) {
      return rejectStart(ws, manual, diagnostic.trim() || 'Could not start terminal');
    }
    ws.close(completed && !pending.length ? 1000 : 1011);
  });
}

export function attachTerminals(server: Server, address: URL, store: Store, user: SessionUser, hooks?: TerminalHooks) {
  const wss = new WebSocketServer({noServer: true, maxPayload: 65536, perMessageDeflate: false});
  const terminals = new Map<WebSocket, {valid(): boolean; done: Promise<void>}>();
  let closing = false;
  let admin: Awaited<ReturnType<typeof adminBroker>> | undefined;
  const localChildren = new Set<Promise<void>>();
  const localBudget = {preparing:0};
  const localLife = new AbortController();
  const http=streamHttp(user,address);
  const executorEndpoints = new Map<string, () => void>();

  const agentStreams=streamHandles();
  async function agentRequest(worker:string,actor:string,method:string,params:any,current:()=>boolean,permissions?:PermissionContext,requestSignal?:AbortSignal) {
    if (!current() || !hooks) throw Error('Inactive executor');
    const context:TerminalContext={store,actor,hooks,authorized:current,signal:localLife.signal,forceSandbox:false,
      children:localChildren,budget:localBudget,permissions,worker:permissions ? undefined : worker,depth:1,
      origin:permissions?.some(layer=>layer.clientId) ? 'oauth' : 'executor',viaMcp:true};
    return agentStreams.request(worker,method,params,()=>openStream(context,params,params.cols ?? 80,params.rows ?? 24),
      permissions ? 15*60_000 : 86400000,hooks.watchStream,requestSignal);
  }
  server.on('upgrade', (req, socket, head) => {
    if (isWebRpcSocket(req.url)) return;
    function reject(status: string) {
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    const url = req.url ?? '';
    const path = url.split('?',1)[0];
    const params = new URLSearchParams(url.slice(path.length+1));
    if (closing || !['/api/ws/terminal','/ws/terminal'].includes(path)) return reject('404 Not Found');
    for (const [key,value] of params) {
      const valid = (key === 'sandbox' && value === '1') || (key === 'start' && value === 'manual') ||
        (key === 'browserSession' && /^[a-zA-Z0-9_-]+$/.test(value));
      if (!valid || params.getAll(key).length > 1) return reject('404 Not Found');
    }
    const manual = params.has('start');
    const forceSandbox = params.has('sandbox');
    if (req.headers.origin !== address.origin || req.headers.host !== address.host) return reject('403 Forbidden');
    const actor = user(req, true, params.get('browserSession') ?? undefined);
    if (!actor) return reject('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, ws => {
      const valid = () => user(req, false) === actor;
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      terminals.set(ws, {valid, done});
      let alive = true;
      const heartbeat = setInterval(() => {
        if (!alive || !valid()) return ws.terminate();
        alive = false;
        ws.ping();
      }, 15000);
      heartbeat.unref();
      ws.on('error', () => ws.terminate());
      ws.on('pong', () => { alive = true; });
      const life = new AbortController();
      const children = new Set<Promise<void>>();
      const context:TerminalContext = {store, actor, hooks, origin:'browser', authorized: valid, signal: life.signal, forceSandbox, children,
        depth: 0, budget: {preparing: 0}};
      ws.once('close', () => {
        clearInterval(heartbeat);
        life.abort();
        Promise.all(children).then(() => { terminals.delete(ws); finish(); });
      });
      async function start(command: Command, cli?: any, cols = 80, rows = 24, stdio?:any, sixel=false) {
        try {
          if (stdio!==undefined || cli!==undefined && hooks?.feature) {
            if (stdio!==undefined && (!stdio || typeof stdio!=='object' || Array.isArray(stdio) ||
                Object.keys(stdio).some(key=>!['stdin','stdout','inputPath','outputPath'].includes(key)))) throw Error('Invalid stream routing');
            const stdin=stdio?.stdin ?? cli?.stdin ?? 'keyboard', stdout=stdio?.stdout ?? cli?.stdout ?? 'screen';
            const redirected=stdin!=='keyboard' || stdout!=='screen';
            const mode=cli ? cli.mode ?? 'terminal' : 'pipe';
            if (!['keyboard','file','server'].includes(stdin) || !['screen','download','server'].includes(stdout) ||
                redirected && mode!=='pipe' || cli!==undefined && !hooks?.feature) throw Error('Invalid stream routing');
            const inputPath=stdin==='server'?stdioPath(stdio?.inputPath):undefined;
            const outputPath=stdout==='server'?stdioPath(stdio?.outputPath):undefined;
            const authorize=()=>{
              context.signal.throwIfAborted();
              if (!valid()) throw Error('Terminal session expired');
              if (cli) hooks!.feature!(context.actor,cli.node,cli.method,cli.input===undefined?{}:cli.input,mode,undefined,forceSandbox?'sandbox':'browser');
            };
            const choose=async(path:string):Promise<OutputChoice>=>{
              ws.send(JSON.stringify({confirmOutput:path}));
              const [raw,binary]=await once(ws,'message',{signal:life.signal});
              const choice=!binary && JSON.parse(raw.toString()).outputChoice;
              if (choice!=='replace' && choice!=='append') throw Error('Invalid output file choice');
              return choice;
            };
            const files=inputPath || outputPath ? await prepareStdioFiles(store,context.actor,inputPath,outputPath,choose,authorize,
              forceSandbox || command.fileView==='sandbox') : undefined;
            let stream:MethodStream;
            try {stream=cli ? openStream(context,cli,cols,rows,sixel) : openCommandStream(context,command,cols,rows);}
            catch (error) {
              for (const fd of [files?.input,files?.output]) if (fd!==undefined) closeSync(fd);
              throw error;
            }
            await http.relay(req,ws,stream,stdin,stdout,files,redirected);
            return;
          }
          const action = cli === undefined ? undefined : await prepare(context, cli);
          const terminal = launch(context, action ? {argv: action.argv, env: action.env} : command, cols, rows, action);
          relayTerminal(ws, terminal, manual, touch => user(req, touch) === actor);
        } catch (error) { rejectStart(ws, manual, (error as Error).message); }
      }
      if (manual) {
        ws.once('message', (raw, binary) => {
          if (closing || user(req) !== actor) return ws.terminate();
          let request;
          try { if (!binary) request = JSON.parse(raw.toString()); } catch {}
          const {command, argv, env, cwd, fileView, cli, cols, rows, stdio, sixel} = request ?? {};
          try {
            if (cli === undefined) checkCommand({command, argv, env, cwd, fileView});
            else if (command !== undefined || argv !== undefined || env !== undefined || cwd !== undefined || fileView !== undefined)
              throw Error('Invalid CLI action launch');
          } catch (error) { return rejectStart(ws, manual, (error as Error).message, 1008); }
          if ((cols !== undefined || rows !== undefined) && (!validDimension(cols) || !validDimension(rows))) {
            return rejectStart(ws, manual, 'Invalid terminal dimensions', 1008);
          }
          void start({command, argv, env, cwd, fileView}, cli, cols, rows, stdio, sixel===true);
        });
      } else {
        void start({argv: ['/bin/sh', '-i']});
      }
    });
  });
  return {
    http:http.handle,agentRequest,
    executorSocket(id:string, actor:string, mounted:TerminalView, current:() => boolean) {
      if (!hooks || closing || executorEndpoints.has(id)) throw Error('Cannot open executor RPC socket');
      const life = new AbortController();
      const children = new Set<Promise<void>>();
      const budget = {preparing:0};
      const authorized = () => !closing && !life.signal.aborted && !mounted.revoked && current();
      const broker = terminalBroker(authorized,(request,socket,connectionSignal) =>
        dispatch({store,actor,hooks,mounted,worker:id,authorized,origin:'executor',forceSandbox:false,children,budget,depth:1,
          signal:AbortSignal.any([life.signal,connectionSignal])},request,socket,mounted));
      executorEndpoints.set(id,() => {
        executorEndpoints.delete(id);
        life.abort();
        broker.close();
        for (const child of children) {
          localChildren.add(child);
          void child.then(() => localChildren.delete(child));
        }
      });
      return broker.path;
    },
    closeExecutor(id:string) {
      executorEndpoints.get(id)?.();
      agentStreams.close(id);
    },
    async enableAdmin() {
      if (!hooks) throw Error('Administrator RPC requires terminal hooks');
      admin = await adminBroker(async (request,socket,connectionSignal) => {
        const actor = request.asNode ?? '~';
        const valid = () => {
          const node = store.get(actor);
          return !closing && node?.status === 'working' &&
            (actor === '~' || node.type === 'user' || node.type === 'app' || node.type === 'team');
        };
        if (!valid()) throw Error('Expected an active workspace, TEAM, USER or APP');
        const {node,method} = request.params ?? {};
        console.info('Local administrator RPC', JSON.stringify({administrator:'~',actor,operation:request.method,
          node:typeof node==='string' ? node.slice(0,256) : undefined,
          feature:typeof method==='string' ? method.slice(0,256) : undefined}));
        const signal = AbortSignal.any([localLife.signal,connectionSignal]);
        const view = store.fileSnapshot(actor);
        await dispatch({store,actor,hooks,authorized:valid,signal,origin:'administrator',forceSandbox:false,children:localChildren,
          depth:1,budget:localBudget},request,socket,view);
      });
    },
    checkSessions() {
      for (const [ws, terminal] of terminals) if (!terminal.valid()) ws.terminate();
    },
    async close() {
      closing = true;
      localLife.abort();
      agentStreams.close();
      admin?.close();
      for (const close of executorEndpoints.values()) close();
      const pending = Array.from(terminals.values(), terminal => terminal.done);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await Promise.all([...pending,...localChildren]);
    },
  };
}
