import { closeSync, existsSync as fileExists, fstatSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import type { Assignment, ProcessSettings } from './runner.ts';
import { enclosingMount, openMountSource } from './file-view.ts';

export const verifyMountsCode=readFileSync(new URL('./verify-mounts.py',import.meta.url),'utf8')+'\n';
const baseEnvironment = {PATH: '/usr/local/bin:/usr/bin:/bin', TMPDIR: '/tmp'};
export function initTempRoot() {
  return process.env.PAPPAI_TEMP_ROOT ||= mkdtempSync(join(tmpdir(), 'pappai-apps-'));
}
export function sandboxPrivateTmp(id:string) {
  if (id !== '~' && !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid temporary directory owner');
  const root=initTempRoot();
  mkdirSync(root,{recursive:true,mode:0o700});
  const path=join(root,id);
  mkdirSync(path,{recursive:true,mode:0o700});
  checkPath(path);
  if (!lstatSync(path).isDirectory()) throw Error('Invalid private temporary directory');
  return path;
}
export function removePrivateTmp(id:string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw Error('Invalid temporary directory owner');
  const root=initTempRoot();
  checkPath(root);
  rmSync(join(root,id),{recursive:true,force:true});
}
function checkPath(path: string) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path ||
      realpathSync(path) !== path) throw new Error('expected an existing absolute path without symlinks: ' + path);
  const stat = lstatSync(path);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('unsupported mount type: ' + path);
}

// Build the complete mount list before spawning. Neither validation failure nor a
// bubblewrap setup error may fall back to a launch on the host.
type SandboxJob = Pick<Assignment<ProcessSettings>, 'appId' | 'sandbox' | 'settings'|'runtimeMounts'>;
type TerminalMounts = {
  syntheticCwd?:boolean;
  socket?: string;
  modelSocket?: string;
  mcpSocket?: string;
  mcpRequirements?: boolean;
  expectedSources?: NonNullable<Assignment['sandbox']>['sources'];
  codexHome?: string;
  files: number;
  scratch?: {source: string; path: string};
  privateTmp?: string;
  sharedCwd?: string;
  sources: Map<string,number>;
  parentSources?: ReadonlyMap<string,number>;
  parentAllowsWrite?: (path:string)=>boolean;
  passFd(fd:number):number;
  // Only used while spawning bwrap. These are controller-owned private mount
  // sources, as distinct from the filesystem grants retained for descendants.
  setupFds:number[];
  verifyMounts: {path:string; mode:string; inode?:string; dev?:string}[];
};

export function sandboxArgs(job: SandboxJob): string[] {
  return buildSandboxArgs(job);
}

// Only the terminal launcher can supply these mounts and inherited file descriptors.
export function terminalSandboxArgs(job: Omit<SandboxJob, 'runtimeMounts'>, terminal: TerminalMounts): string[] {
  return buildSandboxArgs(job, terminal);
}

function buildSandboxArgs(job: SandboxJob, terminal?: TerminalMounts): string[] {
  const {sandbox, settings} = job;
  if (process.platform !== 'linux' || !sandbox || typeof sandbox.network !== 'boolean' ||
      !Array.isArray(sandbox.read) || !Array.isArray(sandbox.write)) throw new Error('unsupported sandbox profile');
  if (!(terminal && job.appId === '~') && !/^[a-zA-Z0-9_-]+$/.test(job.appId)) throw new Error('invalid APP id');
  if (!isAbsolute(settings.cwd)) throw Error('Expected an absolute working directory');
  if (!terminal) checkPath(settings.cwd);
  if (!terminal && !lstatSync(settings.cwd).isDirectory()) throw new Error('working directory must be a directory');
  const mounts = new Map<string, string>();
  for (const path of ['/bin', '/sbin', '/lib', '/usr', '/etc']) mounts.set(path, '--ro-bind');
  const hidden = (sandbox as typeof sandbox & {hide?:string[]}).hide ?? [];
  const links = new Map<string,string>();
  const requested = new Map<string,string>();
  for (const [paths, mode] of [[sandbox.read, '--ro-bind'], [sandbox.write, '--bind'],[hidden,'hide']] as const) {
    for (const path of paths) {
      requested.set(path,mode);
    }
  }
  for (const [path, mode] of [...requested].sort(([a],[b])=>a.length-b.length)) {
      if (!terminal) checkPath(path);
      if (path === '/') {
        if (mode !== 'hide') for (const item of readdirSync('/',{withFileTypes:true})) {
          if (['proc','dev','sys','tmp','run'].includes(item.name)) continue;
          const target='/'+item.name;
          if (item.isSymbolicLink()) {
            links.set(target, readlinkSync(target));
            if (terminal) mounts.delete(target);
          }
          else if (item.isFile() || item.isDirectory()) mounts.set(target,mode);
        }
        continue;
      }
      if (['/proc','/dev','/sys','/tmp','/run'].some(dir =>
        path === dir || path.startsWith(dir + '/'))) throw new Error('unsupported reserved mount: ' + path);
      mounts.set(path, mode);
  }
  const privateTmp = terminal?.privateTmp ?? sandboxPrivateTmp(job.appId);
  const args = ['--unshare-all', '--unshare-user', '--cap-drop', 'ALL', '--die-with-parent',
    '--new-session', '--as-pid-1', '--json-status-fd', '4'];
  if (sandbox.network) args.push('--share-net');
  // A cwd does not confer a filesystem grant. Create its visible location in
  // the synthetic root before applying the actual mounts.
  if ((!terminal || terminal.syntheticCwd) && settings.cwd !== '/') args.push('--dir', settings.cwd);
  // The mount list is ordered so that a more specific grant takes effect last.
  for (const [path,target] of links) args.push('--symlink',target,path);
  const maskedDirs:string[]=[];
  const applied = new Map<string,string>();
  for (const [path, mode] of [...mounts].sort(([a], [b]) => a.length - b.length)) {
    let source = path;
    let directory: boolean;
    if (terminal) {
      // Minimal system directories may be distribution-provided symlinks.
      // Resolve only those fixed defaults. Every caller-selected component
      // must be opened without following links.
      const fixedSystem = !requested.has(path) && ['/bin','/sbin','/lib','/usr','/etc'].includes(path);
      if (terminal.sources.size >= 256) throw Error('Too many terminal filesystem mounts');
      const fd = openMountSource(fixedSystem ? realpathSync(path) : path);
      terminal.sources.set(path,fd);
      const info = fstatSync(fd,{bigint:true});
      directory = info.isDirectory();
      if (!directory && !info.isFile()) throw Error('Expected a regular mount file or directory');
      const expected=terminal.expectedSources?.[path];
      if (expected && (expected.dev!==String(info.dev) || expected.ino!==String(info.ino)))
        throw Error('MCP mount source changed');
      if (terminal.parentSources) {
        let name = path;
        let parent = enclosingMount(terminal.parentSources,name);
        if (!parent && fixedSystem) {
          name = realpathSync(path);
          parent = enclosingMount(terminal.parentSources,name);
        }
        if (!parent) throw Error('Terminal mount source changed');
        const inherited = openMountSource(name.slice(parent.name.length) || '/',parent.fd);
        try {
          const original = fstatSync(inherited,{bigint:true});
          if (info.dev !== original.dev || info.ino !== original.ino) throw Error('Terminal mount source changed');
        } finally { closeSync(inherited); }
      }
      // A mutable directory cannot enforce a restrictive child overlay:
      // another holder can rename the destination while setting up the namespace.
      const enclosing = [...applied.keys()].filter(anchor => path.startsWith(anchor + '/')).at(-1);
      if (enclosing && applied.get(enclosing) !== 'hide') {
        if (applied.get(enclosing) === '--bind') throw Error('Unsafe nested mount below writable directory');
        let component = enclosing;
        for (const name of path.slice(enclosing.length + 1).split('/')) {
          if (terminal.parentAllowsWrite?.(component)) throw Error('Nested mount destination is writable by the caller');
          component += '/' + name;
        }
      }
      if (enclosing || mode === 'hide')
        terminal.verifyMounts.push({path,mode:mode === 'hide' ? (directory ? 'mask-dir' : 'mask-file') : mode === '--bind' ? 'rw' : 'ro',
          ...(mode !== 'hide' && {inode:String(info.ino),dev:String(info.dev)})});
      applied.set(path,mode);
      if (mode !== 'hide') source = String(terminal.passFd(fd));
    } else directory = mode === 'hide' && lstatSync(path).isDirectory();
    if (mode!=='hide') args.push(terminal ? mode + '-fd' : mode, source, path);
    else if (directory) { args.push('--tmpfs',path); maskedDirs.push(path); }
    else args.push('--ro-bind','/dev/null',path);
  }
  for (const dir of maskedDirs) args.push('--remount-ro',dir);
  for (const mount of job.runtimeMounts ?? []) {
    const generatedImages = mount.target === '/state/codex/generated_images' && mount.readonly &&
      mount.source.startsWith('/run/pappai/private/') && /\/run-[a-zA-Z0-9]{6}\/generated_images$/.test(mount.source) &&
      lstatSync(mount.source).isDirectory();
    if ((!generatedImages && !['/run/pappai/http','/run/pappai/files','/run/pappai/terminal.sock','/run/pappai/exec-server','/run/pappai/process.sock'].includes(mount.target)) ||
      !isAbsolute(mount.source) || realpathSync(mount.source)!==mount.source) throw Error('Invalid runtime mount');
    args.push(mount.readonly?'--ro-bind':'--bind',mount.source,mount.target);
  }
  args.push('--dev', '/dev', '--proc', '/proc');
  if (terminal) {
    const bind = (source:string,target:string,readonly=false,socket=false) => {
      const fd = openMountSource(source);
      terminal.setupFds.push(fd);
      const info = fstatSync(fd);
      if (!(socket ? info.isSocket() : info.isDirectory())) throw Error('Unexpected terminal mount type');
      args.push(readonly ? '--ro-bind-fd' : '--bind-fd',String(terminal.passFd(fd)),target);
    };
    bind(privateTmp,'/tmp');
    if (terminal.socket) bind(terminal.socket,'/run/pappai/terminal.sock',true,true);
    if (terminal.modelSocket) bind(terminal.modelSocket,'/run/pappai/model.sock',true,true);
    if (terminal.mcpSocket) bind(terminal.mcpSocket,'/run/pappai/mcp.sock',true,true);
    if (terminal.codexHome) bind(terminal.codexHome,'/run/pappai/codex-home');
    for (let i = 0; i < terminal.files; i++) {
      // Native Codex resolves its code-mode helper beside the executable.
      const name=terminal.codexHome && i===2 ? 'codex-code-mode-host' : String(i);
      const target=terminal.mcpRequirements && i===4 ? '/etc/codex/requirements.toml' : '/run/pappai/cli/'+name;
      args.push('--ro-bind-fd',String(5+i),target);
    }
    if (terminal.scratch) bind(terminal.scratch.source, terminal.scratch.path);
    if (terminal.sharedCwd) args.push('--bind-fd', String(5 + terminal.files), terminal.sharedCwd);
  } else args.push('--bind', privateTmp, '/tmp');
  args.push('--remount-ro', '/',
    '--chdir', settings.cwd, '--clearenv');
  for (const [key, value] of Object.entries({...baseEnvironment, ...settings.env})) {
    if (!key || key.includes('=') || key.includes('\0') || typeof value !== 'string' ||
        value.includes('\0')) throw new Error('invalid environment entry');
    args.push('--setenv', key, value);
  }
  return args;
}

// Pin caller-selected paths before handing them to bubblewrap. Working directory
// lookup takes place inside the final namespace, including the APP-private /tmp.
export function pinProfileMcpPolicy(policy:NonNullable<Assignment['sandbox']>,parent?:ReadonlyMap<string,number>) {
  if (!parent) return policy;
  const expand=(paths:string[])=>[...new Set(paths.flatMap(path=>path==='/'
    ? [...parent.keys()].filter(name=>name.split('/').length===2) : [path]))];
  const read=expand(policy.read),write=expand(policy.write),hide=expand(policy.hide ?? []);
  const sources:NonNullable<NonNullable<Assignment['sandbox']>['sources']>=Object.create(null);
  for (const path of new Set([...read,...write,...hide])) {
    const source=enclosingMount(parent,path);
    if (!source) throw Error('MCP path is outside the terminal file view');
    const fd=openMountSource(path.slice(source.name.length) || '/',source.fd);
    try {
      const info=fstatSync(fd,{bigint:true});
      sources[path]={dev:String(info.dev),ino:String(info.ino)};
    } finally { closeSync(fd); }
  }
  return {...policy,read,write,hide,sources};
}

export function spawnProfileMcp(policy:NonNullable<Assignment['sandbox']>,settings:ProcessSettings) {
  const {cwd,command,args,env}=settings;
  if (!isAbsolute(command) || !isAbsolute(cwd)) throw Error('Invalid MCP process settings');
  const root=initTempRoot();
  const scratch=mkdtempSync(join(root,'mcp-'));
  // Mounts at a parent can otherwise expose the controller's persistent storage.
  const protectedPaths=[...new Set(['/var/lib/pappai','/opt/pappai',root])].filter(path=>
    !['/run','/tmp'].some(parent=>path===parent || path.startsWith(parent+'/')) && fileExists(path));
  const belowProtected=(path:string)=>protectedPaths.some(parent=>path===parent || path.startsWith(parent+'/'));
  const read=policy.read.filter(path=>!belowProtected(path)), write=policy.write.filter(path=>!belowProtected(path));
  const hide=[...new Set([...(policy.hide ?? []).filter(path=>!belowProtected(path)),...protectedPaths.filter(path=>
    [...read,...write].some(grant=>grant==='/' || path.startsWith(grant+'/')))])];
  const cleanup=()=>rmSync(scratch,{recursive:true,force:true});
  try {
    const child=spawnAppCommand({appId:'mcp',sandbox:{...policy,read,write,hide},settings:{cwd,command,args,env:{HOME:'/tmp',...env}}},false,scratch);
    (child.stdio[4] as Readable | null)?.resume();
    child.once('close',cleanup);
    return child;
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function spawnAppCommand(job:SandboxJob,syntheticCwd=false,privateTmp?:string) {
  if (!job.sandbox) throw Error('APP sandbox required');
  const fds:number[]=[];
  const sources=new Map<string,number>();
  const setupFds:number[]=[];
  try {
    const verifyMounts:TerminalMounts['verifyMounts']=[];
    const args=buildSandboxArgs(job,{
      files:0,syntheticCwd,privateTmp,sources,expectedSources:job.sandbox.sources,setupFds,verifyMounts,passFd:fd=>4+fds.push(fd),
    });
    const target=[job.settings.command,...(job.settings.args ?? [])];
    const command=privateTmp && verifyMounts.length ? ['/usr/bin/python3','-I','-c',
      verifyMountsCode+'import json,sys\nverify_mounts(json.loads(sys.argv[1]))\nos.execv(sys.argv[2],sys.argv[2:])\n',
      JSON.stringify(verifyMounts),...target] : target;
    const child=spawn('/usr/bin/bwrap',['--args','3','--',...command],{
      stdio:['pipe','pipe','pipe','pipe','pipe',...fds],env:{PATH:'/usr/bin:/bin'},
    });
    const config=child.stdio[3] as Writable;
    config.on('error',()=>{});
    config.end(Buffer.from(args.join('\0')+'\0'));
    return child;
  } finally { for (const fd of new Set([...sources.values(),...setupFds])) closeSync(fd); }
}
