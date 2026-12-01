import { randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, createWriteStream, fstatSync, ftruncateSync, linkSync, lstatSync, mkdtempSync,
  openSync, rmdirSync, readSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { openDirectory, openMountedFile, openReadFile, openRegularFile, type FileMode } from './file-view.ts';
import { sandboxPrivateTmp } from './sandbox.ts';
import type { PermissionContext, Store } from './store.ts';

type FileGrants = Record<FileMode, string[]>;
export type FileView = ReturnType<Store['fileSnapshot']> & {unmappedTmp?:boolean; revoked?:boolean;
  scratch?:{path:string;source:string}; privateTmp?: string; sharedCwd?: {path:string; fd:number}; mountSources?:Map<string,number>};
type Call = {
  actor: string; target: string; executor?: string; callerView?: FileView; context?:PermissionContext; grants: FileGrants;
  abort: AbortController; handles: Map<string, Handle>; copies: number;
};
type Handle = {fd?: number; mode: FileMode};
type Endpoint = {path: string; dir: string; server: Server; app?: string; view?: FileView};
const maxOperations = 32;
const generatedImageMount = '/state/codex/generated_images';
const maxGeneratedImageBytes = 32 * 1024 * 1024;

export function callerFileView(store:Pick<Store,'fileSnapshot'>,actor:string,mounted?:FileView,context?:PermissionContext) {
  const effective=store.fileSnapshot(actor,context,mounted?.sandbox);
  const caller=mounted ?? (context ? store.fileSnapshot(actor) : effective);
  return {sandbox:caller.sandbox,allows:(path:string,write=false)=>{
    if (mounted?.revoked || ['/proc','/sys','/dev','/run'].some(dir=>path===dir || path.startsWith(dir+'/'))) return false;
    // A per-call limiter cannot remap an existing launch's host /tmp.
    if ((path==='/tmp' || path.startsWith('/tmp/')) &&
        (mounted?.unmappedTmp || caller.sandbox===null && effective.sandbox!==null)) return false;
    return effective.allows(path,write) && (!mounted || mounted.allows(path,write));
  }};
}

function filePath(value: unknown, scope = false): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0') ||
      posix.normalize(value) !== value || (!scope && value.endsWith('/')) ||
      Buffer.byteLength(value) > 4096) throw Error('Invalid absolute file path');
  return value;
}

function parseGrants(params: any): FileGrants {
  const grants: FileGrants = {read: [], write: [], create: []};
  for (const mode of ['read', 'write', 'create'] as const) {
    if (params[mode] === undefined) continue;
    if (!Array.isArray(params[mode]) || params[mode].length > 128) throw Error('Invalid file grants');
    grants[mode] = params[mode].map((entry: unknown) => filePath(entry, true));
  }
  return grants;
}

function covers(grants: string[], path: string) {
  return grants.some(grant => grant.endsWith('/') ? path.startsWith(grant) : path === grant);
}

function effectiveMode(call: Call, path: string, mode: FileMode): FileMode {
  if (covers(call.grants[mode], path) || (mode === 'create' && covers(call.grants.write, path))) return mode;
  throw Error('File access denied');
}

function copyPath(value: any): {side: 'caller' | 'self'; path: string} {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1)
    throw Error('Expected self or caller file path');
  const side = Object.keys(value)[0];
  if (side !== 'self' && side !== 'caller') throw Error('Expected self or caller file path');
  return {side, path: filePath(value[side])};
}

export class FileDelegations {
  private store: Pick<Store, 'fileSnapshot'>;
  private calls = new Map<string, Call>();
  private endpoints = new Map<string, Endpoint>();
  private handles = new Map<string, Call>();

  constructor(store: Pick<Store, 'fileSnapshot'>) { this.store = store; }

  callOpened(id: string, actor: string, target: string, params: any, callerExecutor?: string, terminalView?:FileView, context?:PermissionContext) {
    const grants = parseGrants(params);
    if (Object.values(grants).some(paths => paths.length)) {
      if (process.platform !== 'linux') throw Error('Delegated files require Linux');
      const endpoint = callerExecutor ? this.endpoints.get(callerExecutor) : undefined;
      if (callerExecutor && (!endpoint?.view || endpoint.app !== actor)) throw Error('Unknown caller file view');
      this.calls.set(id, {actor, target, grants, context, callerView:endpoint?.view ?? terminalView,
        abort: new AbortController(), copies: 0, handles: new Map()});
    }
  }

  callAssigned(id: string, executor: string) {
    const call = this.calls.get(id);
    if (call) call.executor = executor;
  }

  unfinished(id: string) {
    const call = this.calls.get(id);
    return !!call && (call.copies > 0 || [...call.handles.values()].some(h => h.mode !== 'read'));
  }

  callClosed(id: string) {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    call.abort.abort();
    for (const [key, handle] of call.handles) {
      this.handles.delete(key);
      if (handle.fd !== undefined) closeSync(handle.fd);
    }
    call.handles.clear();
  }

  // listen(path) binds a Unix socket before returning. Each mount belongs to
  // a single executor generation; it cannot authenticate with another mount.
  socketFor(executor: string, app?: string, unmappedTmp=false): string | undefined {
    if (process.platform !== 'linux') return;
    const existing = this.endpoints.get(executor);
    if (existing) return existing.path;
    const view = app === undefined ? undefined : {...this.store.fileSnapshot(app),unmappedTmp};
    const dir = mkdtempSync(join(tmpdir(), 'pappai-files-'));
    const path = join(dir, 'socket');
    const server = createServer({maxHeaderSize: 4096}, (req, res) => {
      void this.transfer(executor, req, res).catch(() => res.destroy());
    });
    server.maxConnections = 64;
    server.headersTimeout = 15_000;
    server.requestTimeout = 0;
    server.maxRequestsPerSocket = 1;
    server.on('error', () => this.executorExit(executor));
    server.listen(path);
    this.endpoints.set(executor, {dir, path, server, app, view});
    return path;
  }

  revokeView(executor:string) {
    const view=this.endpoints.get(executor)?.view;
    if (view) view.revoked=true;
  }
  executorView(executor:string) { return this.endpoints.get(executor)?.view; }

  close() {
    for (const executor of this.endpoints.keys()) this.executorExit(executor);
  }

  executorExit(executor: string, _appId?: string) {
    for (const [id, call] of this.calls) if (call.executor === executor) this.callClosed(id);
    const endpoint = this.endpoints.get(executor);
    if (!endpoint) return;
    this.endpoints.delete(executor);
    endpoint.server.close(() => {
      try { rmdirSync(endpoint.dir); } catch { /* externally removed or still busy */ }
    });
    endpoint.server.closeAllConnections();
  }

  private open(actor:string, path:string, mode:FileMode, mounted?:FileView, context?:PermissionContext) {
    const caller=callerFileView(this.store,actor,mounted,context);
    if (!caller.allows(path,mode!=='read')) throw Error('File access denied');
    const canCreate = mode !== 'read' && caller.allows(posix.dirname(path), true);
    if (mode === 'create' && !canCreate) throw Error('File creation denied');
    const scratch=mounted?.scratch;
    let actual = path.startsWith('/tmp/') && caller.sandbox !== null
      ? join(mounted?.privateTmp ?? sandboxPrivateTmp(actor), path.slice('/tmp/'.length)) : path;
    if (scratch && path.startsWith(scratch.path+'/')) actual=join(scratch.source,path.slice(scratch.path.length+1));
    const cwd = mounted?.sharedCwd;
    const inCwd = cwd && path.startsWith(cwd.path + '/');
    // Host paths, especially private tmp backing directories, stay off the wire.
    try {
      if (mounted?.mountSources && !path.startsWith('/tmp/')) return openMountedFile(path,mode,canCreate,mounted.mountSources);
      return inCwd ? openRegularFile(path.slice(cwd.path.length), mode, canCreate, cwd.fd) : openRegularFile(actual,mode,canCreate);
    }
    catch (err) { throw Error((err as NodeJS.ErrnoException).code ?? 'Expected an ordinary file'); }
  }

  readProfileFile(actor:string, path:string, workerId?:string, terminalView?:FileView, context?:PermissionContext) {
    const endpoint=workerId ? this.endpoints.get(workerId) : undefined;
    if (workerId && (!endpoint?.view || endpoint.app!==actor)) throw Error('Unknown caller file view');
    let fd:number;
    if (process.platform==='linux') fd=this.open(actor,filePath(path),'read',endpoint?.view ?? terminalView,context);
    else {
      if (workerId || terminalView || this.store.fileSnapshot(actor,context).sandbox!==null || typeof path!=='string' || !isAbsolute(path))
        throw Error('File access denied');
      fd=openReadFile(path,()=>true);
    }
    try {
      const max=1024*1024;
      const size=fstatSync(fd).size;
      if (size>max) throw Error('Profile input exceeds 1 MiB');
      const bytes=Buffer.alloc(size+1);
      let used=0;
      while (used<bytes.length) {
        const count=readSync(fd,bytes,used,bytes.length-used,null);
        if (!count) break;
        used+=count;
      }
      if (used!==size) throw Error('Profile input changed during read');
      return bytes.subarray(0,used);
    } finally { closeSync(fd); }
  }

  private async saveGeneratedImage(executor:string, app:string, params:any, signal?:AbortSignal) {
    const endpoint=this.endpoints.get(executor);
    const view=endpoint?.view;
    if (endpoint?.app!==app || !view?.sandbox) throw Error('Generated image copy unavailable');
    const source=filePath(params?.savedPath);
    const sourceDirectory=filePath(params?.sourceDirectory,true);
    const destination=filePath(params?.destination);
    if (!source.startsWith(generatedImageMount+'/') || !sourceDirectory.startsWith('/run/pappai/private/') ||
        !/\/run-[a-zA-Z0-9]{6}\/generated_images$/.test(sourceDirectory)) throw Error('Invalid generated image source');
    const authorize=()=>{
      signal?.throwIfAborted();
      const current=callerFileView(this.store,app,view);
      if (!current.allows(destination,true) || !current.allows(posix.dirname(destination),true)) throw Error('Image destination is not writable');
    };
    authorize();
    const actual=destination.startsWith('/tmp/') ? join(view.privateTmp ?? sandboxPrivateTmp(app),destination.slice(5)) : destination;
    let srcDir:number|undefined, src:number|undefined, parent:number|undefined;
    let temporary:string|undefined, file:number|undefined;
    try {
      srcDir=openDirectory(sourceDirectory);
      src=openRegularFile(source.slice(generatedImageMount.length),'read',false,srcDir);
      const size=fstatSync(src).size;
      if (size<1 || size>maxGeneratedImageBytes) throw Error('Invalid generated image size');
      parent=openDirectory(posix.dirname(actual));
      const directory='/proc/self/fd/'+parent;
      const parentInode=fstatSync(parent,{bigint:true});
      const staging=directory+'/.pappai-image-'+randomUUID();
      file=openSync(staging,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      temporary=staging;
      const inode=fstatSync(file,{bigint:true});
      const input=createReadStream('',{fd:src,end:size-1});
      src=undefined;
      const output=createWriteStream('',{fd:file});
      file=undefined;
      await pipeline(input,output,{signal});
      if (output.bytesWritten!==size) throw Error('Generated image size changed during copy');
      authorize();
      const currentParent=openDirectory(posix.dirname(actual));
      try {
        const named=fstatSync(currentParent,{bigint:true});
        if (named.dev!==parentInode.dev || named.ino!==parentInode.ino) throw Error('Destination changed during copy');
      } finally { closeSync(currentParent); }
      const copied=lstatSync(staging,{bigint:true});
      if (!copied.isFile() || copied.dev!==inode.dev || copied.ino!==inode.ino) throw Error('Destination changed during copy');
      linkSync(staging,directory+'/'+posix.basename(actual));
      return {path:destination};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code==='EEXIST') throw Error('Image destination already exists');
      if ((error as NodeJS.ErrnoException).code) throw Error('Could not copy the generated image');
      throw error;
    } finally {
      if (temporary) try { unlinkSync(temporary); } catch { /* Destination may have been removed. */ }
      for (const fd of [file,src,srcDir,parent]) if (fd!==undefined) closeSync(fd);
    }
  }

  async executorRequest(executor: string, app: string, method: string, params: any, signal?:AbortSignal) {
    if (method==='files.saveGeneratedImage') return this.saveGeneratedImage(executor,app,params,signal);
    const call = this.calls.get(params?.callId);
    if (!call || call.executor !== executor || call.target !== app) throw Error('File access denied');
    if (call.handles.size + call.copies >= maxOperations) throw Error('Too many open file operations');
    if (method === 'files.open') {
      const path = filePath(params.path);
      const mode = params.mode;
      if (mode !== 'read' && mode !== 'write' && mode !== 'create') throw Error('Invalid file mode');
      const fd = this.open(call.actor, path, effectiveMode(call, path, mode),call.callerView,call.context);
      const handle = randomUUID();
      call.handles.set(handle, {fd, mode});
      this.handles.set(handle, call);
      return {handle};
    }
    if (method !== 'files.copy') throw Error('Unknown file request');
    const from = copyPath(params.from);
    const to = copyPath(params.to);
    if (from.side === to.side) throw Error('Expected a copy between self and caller');
    const srcMode = from.side === 'caller' ? effectiveMode(call, from.path, 'read') : 'read';
    const dstMode = to.side === 'self' || covers(call.grants.write, to.path)
      ? 'write' : effectiveMode(call, to.path, 'create');
    let src: number | undefined;
    let dst: number | undefined;
    call.copies++;
    try {
      const selfView = this.endpoints.get(executor)?.view;
      src = from.side === 'caller' ? this.open(call.actor,from.path,srcMode,call.callerView,call.context) :
        this.open(app,from.path,srcMode,selfView);
      dst = to.side === 'caller' ? this.open(call.actor,to.path,dstMode,call.callerView,call.context) :
        this.open(app,to.path,dstMode,selfView);
      const source = fstatSync(src, {bigint:true});
      const destination = fstatSync(dst, {bigint:true});
      if (source.dev === destination.dev && source.ino === destination.ino) throw Error('Same source and destination');
      ftruncateSync(dst, 0);
      const input = createReadStream('', {fd:src});
      src = undefined;
      const output = createWriteStream('', {fd:dst});
      dst = undefined;
      await pipeline(input, output, {signal:call.abort.signal});
      return {bytesCopied:output.bytesWritten};
    } finally {
      if (src !== undefined) closeSync(src);
      if (dst !== undefined) closeSync(dst);
      call.copies--;
    }
  }

  private async transfer(executor: string, req: IncomingMessage, res: ServerResponse) {
    const key = req.url?.slice(1) ?? '';
    const call = this.handles.get(key);
    const handle = call?.handles.get(key);
    if (!call || call.executor !== executor || !handle || handle.fd === undefined ||
        req.method !== (handle.mode === 'read' ? 'GET' : 'PUT')) {
      res.writeHead(403, {Connection:'close'}).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const fd = handle.fd;
    handle.fd = undefined;
    if (handle.mode === 'read') {
      res.setHeader('Content-Type', 'application/octet-stream');
      try { await pipeline(createReadStream('', {fd}), res, {signal:call.abort.signal}); }
      finally { call.handles.delete(key); this.handles.delete(key); }
    } else {
      // HTTP final chunk or a complete Content-Length is the explicit end.
      // pipeline destroys the writable and closes its descriptor on abort.
      const output = createWriteStream('', {fd});
      await pipeline(req, output, {signal:call.abort.signal});
      if (!req.complete || call.abort.signal.aborted) throw Error('Incomplete file transfer');
      call.handles.delete(key);
      this.handles.delete(key);
      res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({bytesWritten:output.bytesWritten}));
    }
  }
}
