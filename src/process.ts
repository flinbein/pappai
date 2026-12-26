// Launching a node's process: its cgroup, a bubblewrap sandbox from its open keys, optional RPC socket and forwards.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Duplex, Readable, Writable } from 'node:stream';
import { authorize } from './authorize.ts';
import type { Context, Identity, Op } from './connection.ts';
import { computeEnv } from './env.ts';
import { isAbsolutePath } from './files-format.ts';
import { covers, modeAt, normalizeGrants, cap } from './grants.ts';
import { accessOf, computeKeys } from './keys.ts';
import { mountPlan } from './mount-plan.ts';
import { openProcessSocket } from './process-sockets.ts';
import { PappaiError } from './protocol.ts';
import { bwrapArgs, checkForwardSource, createWithin, pinPath, prepareMounts, privateTmp, removeTmp, sandboxEnv, userNamespaceFilter, type ExclusionRecords, type SandboxSpec } from './sandbox.ts';
import type { Mount } from './mount-plan.ts';
import type { TmpSource } from './leases.ts';

// source "holder": src is a path of the holder's view, given to a process of a lease by the holder's connection.
export type Forward = {src: string; dst: string; mode: 'ro' | 'rw'; source?: 'holder'};
export type LaunchOptions = {cwd?: string; env?: Record<string, string>; rpc?: boolean; forward?: Forward[];
  stdio: {stdin?: Readable; stdout?: Writable; stderr?: Writable}; signal?: AbortSignal;
  network?: boolean;            // overrides the network permit (only to remove it)
  trustedForward?: Forward[];   // controller-provided host paths, not checked against the identity's view
  callOps?: Map<string, Op>;    // extra operations on the process's RPC socket (return, throw, fail)
  channel?: (socket: Duplex) => void;   // a controller channel on the process's descriptor 3
  onSpawn?: (stop: () => void) => void; // lets the owner stop the process later
  onHandle?: (handle: object) => void;  // the handle that the process's RPC socket connections carry as identity.process
  inheritEnv?: false | string[];        // which node variables the process receives (default: all)
  tmpDir?: string;                      // a private /tmp for this process instead of the node's shared one
  fileHelper?: boolean;                 // the controller's file helper: through a lease it needs no exec
  httpDir?: string;                     // see SandboxSpec.httpDir
  cwdFallback?: boolean;                // cwd is a hint (the CLI's current directory): unseen, it gives HOME or /tmp
};
export type LaunchResult = {exitCode: number | null; signal: string | null; reason?: string};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const tmpRoot = (ctx: Context) => ctx.config?.paths.tmp ?? join(tmpdir(), 'pappai-tmp');
const socketDir = (ctx: Context) => ctx.config?.paths.sockets ?? join(tmpdir(), 'pappai-sockets');
const denied = (message: string) => new PappaiError('pappai.permission_denied', message);

// Translates a forward source from the caller's view to a host path and checks that the caller may reach it.
// The host path must contain no symbolic link, so that bubblewrap cannot be led outside what was checked.
function hostSource(ctx: Context, identity: Identity, f: Forward, keys: ReturnType<typeof computeKeys>, leaseTmp?: string | null): string {
  if (!isAbsolutePath(f.src) || !isAbsolutePath(f.dst)) throw new PappaiError('pappai.invalid_input', 'Forward paths must be absolute');
  if (f.dst === '/run/pappai/rpc.sock') throw new PappaiError('pappai.invalid_input', 'That destination is reserved');
  if (identity.owner) return f.src;
  let host = f.src;
  if (f.src === '/tmp' || f.src.startsWith('/tmp/')) {
    if (leaseTmp === null) throw denied(`No access to ${f.src}`);
    const tmp = leaseTmp ?? privateTmp(tmpRoot(ctx), identity.nodeId);
    host = tmp + f.src.slice(4);
    checkForwardSource(host);
    if (host !== tmp && !host.startsWith(tmp + '/')) throw denied(`No access to ${f.src}`);
    return host;
  }
  const own = keys.get(identity.nodeId)!;
  const reaches = (path: string) => { const {mode} = accessOf(own, path); return mode === 'RW' || (mode === 'R' && f.mode !== 'rw'); };
  if (!reaches(f.src)) throw denied(`No access to ${f.src}`);
  // The whole directory is bound, so nothing a key excludes may be inside it, unless another key gives the same access.
  const hidden = own.opened.flatMap(o => o.grants.flatMap(g => g.exclude)).find(x => covers(f.src, x) && !reaches(x));
  if (hidden) throw denied(`No access to ${hidden}, which ${f.src} contains`);
  checkForwardSource(host);
  return host;
}

// A forward from the holder: a path of the holder's own keys, or of the /tmp of the holder's process (or its shared
// one). The owner as a holder names host paths. Directories with the controller's sockets are never forwarded: a socket
// carries the identity of its node.
function holderSource(ctx: Context, identity: Identity, f: Forward, keys: ReturnType<typeof computeKeys>): string {
  const lease = identity.lease;
  if (!lease?.entered) throw denied('Forwarding from the holder needs the holder\'s own connection to a lease');
  const holder: Identity = {nodeId: lease.holder, owner: lease.holder === '~'};
  const inTmp = f.src === '/tmp' || String(f.src).startsWith('/tmp/');
  const host = hostSource(ctx, holder, f, keys, inTmp ? lease.entered.tmp : undefined);
  if ([socketDir(ctx), ...(ctx.adminSocket ? [ctx.adminSocket] : [])].some(p => covers(p, host) || covers(host, p))) throw denied('pappai sockets cannot be forwarded');
  if (holder.owner) checkForwardSource(host);
  return host;
}

// Private /tmp directories of single processes that a controller left behind when it was killed.
export function removeStaleTmp(ctx: Context): void {
  const runs = join(tmpRoot(ctx), '.runs');
  if (existsSync(runs)) for (const id of readdirSync(runs)) removeTmp(join(runs, id));
}

// The node's /tmp size: its own tmp limit or the nearest ancestor's.
function tmpSize(ctx: Context, chain: string[]): number | undefined {
  for (const id of [...chain].reverse()) {
    const t = (ctx.tree.limits(id).limits as {tmp?: number}).tmp ?? (id === '~' ? ctx.config?.limits?.tmp : undefined);
    if (t) return t;
  }
  return undefined;
}

function exclusionRecords(ctx: Context, node: string): ExclusionRecords {
  return {
    get: path => ctx.db.prepare('SELECT dev, ino FROM exclusions WHERE node_id = ? AND path = ?').get(node, path) as {dev: string; ino: string} | undefined,
    set: (path, dev, ino) => { ctx.db.prepare('INSERT OR REPLACE INTO exclusions (node_id, path, dev, ino) VALUES (?, ?, ?, ?)').run(node, path, dev, ino); },
  };
}

// The seccomp program that keeps sandboxes from creating user namespaces, written once per controller.
const filters = new Set<string>();
function filterFile(ctx: Context): string {
  const path = join(tmpRoot(ctx), '.userns.bpf');
  if (!filters.has(path)) {
    mkdirSync(tmpRoot(ctx), {recursive: true, mode: 0o700});
    const next = mkdtempSync(join(tmpRoot(ctx), '.userns-'));
    writeFileSync(join(next, 'f'), userNamespaceFilter(), {mode: 0o600});
    renameSync(join(next, 'f'), path);
    rmSync(next, {recursive: true, force: true});
    filters.add(path);
  }
  return path;
}

// Sandbox paths are host paths, so bubblewrap creates a missing forward destination inside a bound key on the host.
// The topmost created path is claimed before launch and removed after exit while empty; a count keeps it while
// another running process still uses it.
const mountPoints = new Map<string, number>();
function claimMountPoints(plan: Mount[], dsts: string[]): string[] {
  const claimed: string[] = [];
  for (const dst of dsts) {
    const shared = [...mountPoints.keys()].find(p => dst === p || dst.startsWith(p + '/'));
    if (shared) { mountPoints.set(shared, mountPoints.get(shared)! + 1); claimed.push(shared); continue; }
    const inner = plan.filter(m => dst.startsWith(m.path + '/')).sort((a, b) => b.path.length - a.path.length)[0];
    if (!inner || inner.type !== 'bind') continue;
    let top: string | undefined;
    for (let p = dst; p !== inner.path && !existsSync(p); p = dirname(p)) top = p;
    if (top) { mountPoints.set(top, 1); claimed.push(top); }
  }
  return claimed;
}
function releaseMountPoints(claimed: string[]) {
  for (const p of claimed) {
    const n = (mountPoints.get(p) ?? 1) - 1;
    if (n > 0) { mountPoints.set(p, n); continue; }
    mountPoints.delete(p);
    removeEmpty(p);
  }
}
function removeEmpty(path: string) {
  let stat;
  try { stat = lstatSync(path); } catch { return; }
  try {
    if (stat.isDirectory()) { for (const e of readdirSync(path)) removeEmpty(join(path, e)); rmdirSync(path); }
    else if (stat.isFile() && stat.size === 0) unlinkSync(path);
  } catch { /* not empty: something was written there */ }
}

// The processes below bwrap. bwrap passes no signal on, and its own death kills the sandbox at once; the init of the
// sandbox's PID namespace ignores signals it has no handler for, so a signal sent to all of them reaches the program
// and its children only.
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const e of readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(e)]);
    } catch { /* exited */ }
  }
  const out: number[] = [];
  for (const queue = [pid]; queue.length;) for (const c of children.get(queue.shift()!) ?? []) { out.push(c); queue.push(c); }
  return out;
}
// A stopped process gets SIGINT, then SIGKILL after this long.
export const STOP_GRACE_MS = 10_000;

export async function launch(ctx: Context, identity: Identity, argv: string[], opts: LaunchOptions): Promise<LaunchResult> {
  if (!Array.isArray(argv) || !argv.length || !argv.every(a => typeof a === 'string' && !a.includes('\0'))) throw new PappaiError('pappai.invalid_input', 'argv must be a non-empty array of strings without NUL');
  const env = opts.env ?? {};
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k) || k.startsWith('PAPPAI_') || typeof v !== 'string' || v.includes('\0')) throw new PappaiError('pappai.invalid_input', `Invalid environment variable ${k}`);
  }
  if (opts.cwd !== undefined && (typeof opts.cwd !== 'string' || opts.cwd.includes('\0'))) throw new PappaiError('pappai.invalid_input', 'Invalid working directory');
  const cancelled = () => new PappaiError('pappai.cancelled', 'The connection closed');
  if (opts.signal?.aborted) throw cancelled();
  const node = identity.nodeId;
  // Through a lease: processes need exec (the file helper does not), the network is the lessor's unless exec drops
  // it, and /tmp is the lessor's (files: true) or an empty one with the lessor's /tmp paths the lease names.
  ctx.users.check(identity);
  const lease = identity.lease ? ctx.leases.check(identity.lease.id) : undefined;
  if (lease && !lease.exec && !opts.fileHelper) throw denied('The lease does not allow processes');
  const snap = ctx.tree.snapshot();
  const all = computeKeys(snap);
  const keys = all.get(node);
  if (!keys) throw new PappaiError('pappai.not_found', `No node ${node}`);
  const nodeEnv = computeEnv(snap, all, node);
  // A lease inherits the lessor's variables; one that names a key the lease does not open is left out.
  if (lease) for (const e of nodeEnv.errors) delete nodeEnv.vars[e.name];
  else if (nodeEnv.errors.length) throw new PappaiError('pappai.failed', `Cannot launch: broken environment variables ${nodeEnv.errors.map(e => e.name).join(', ')}`, {reason: 'env', errors: nodeEnv.errors});
  const chain = [...ctx.tree.ancestors(node).reverse(), node];
  // The lessor's /tmp: the one of the lessor's process that made the lease (a call's /tmp with its tempFiles), or the
  // lessor's shared /tmp, sized by the lessor's tmp limit.
  // A lease for one call made through a lease may take single paths from different places (LeasesRuntime.tmpSource).
  const hostTmp = (path: string): {dir: string; source: TmpSource} => {
    const source = ctx.leases.tmpSource(lease!, path);
    if (!source) throw denied(`No access to ${path}`);
    if (source.dir === null) return {source, dir: privateTmp(tmpRoot(ctx), lease!.lessor, tmpSize(ctx, [...ctx.tree.ancestors(lease!.lessor).reverse(), lease!.lessor]))};
    if (!existsSync(source.dir)) throw new PappaiError('pappai.failed', 'Cannot launch: the /tmp this lease lends is gone', {reason: 'tmp_gone'});
    return {source, dir: source.dir};
  };
  const lessorTmp = lease?.tmp ? hostTmp('/tmp').dir : undefined;
  // A TEAM has no /tmp of its own (spec 12): its processes get an empty one that goes away with them.
  const team = snap.nodes.get(node)?.type === 'team';
  const forward = (opts.forward ?? []).map(f => ({...f, src: f.source === 'holder' ? holderSource(ctx, identity, f, all)
    : hostSource(ctx, identity, f, all, lease ? lessorTmp ?? null : team ? null : undefined)}));
  const leaseForward: Forward[] = [];
  const masks: {path: string; file: boolean}[] = [];
  if (lease && !lease.tmp) {
    for (const def of Object.values(snap.nodes.get(node)!.files.keys ?? {})) {
      if (def.origin !== undefined || !def.path.startsWith('/tmp/')) continue;
      const {dir, source} = hostTmp(def.path);
      const access = source.mode === 'R' ? 'R' : def.access;
      const host = dir + def.path.slice(4);
      // A path that does not exist yet: an RW key creates an empty file in a real directory of the lessor's /tmp,
      // an R key shows nothing.
      if (!existsSync(host)) {
        if (access !== 'RW') continue;
        checkForwardSource(dirname(host));
        try { createWithin(dirname(host), host, 'file', 0o600); } catch { throw denied(`Cannot create ${def.path}`); }
      }
      checkForwardSource(host);
      leaseForward.push({src: host, dst: def.path, mode: access === 'RW' ? 'rw' : 'ro'});
      // Exclusions of the key hide their paths: an empty tmpfs over a directory (created when missing, as the lessor
      // may write its own /tmp), /dev/null over a file.
      for (const x of [...def.exclude ?? [], ...source.exclude]) {
        const hx = host + x;
        let st = existsSync(hx) ? lstatSync(hx) : undefined;
        if (!st) {
          if (!lstatSync(host).isDirectory()) continue;
          checkForwardSource(host);
          createWithin(host, hx, 'directory', 0o700);
          st = lstatSync(hx);
        }
        checkForwardSource(hx);
        masks.push({path: def.path + x, file: !st.isDirectory()});
      }
    }
  }
  const plan = mountPlan(keys.opened);
  const received = normalizeGrants(keys.received.flatMap(r => cap(r.grants, r.mode)));
  prepareMounts(plan, dir => identity.owner || modeAt(received, dir).mode === 'RW', exclusionRecords(ctx, node));
  const network = opts.network !== false && (!lease || lease.exec === true) &&
    authorize(snap, lease ? lease.lessor : node, {type: 'network'}, {owner: identity.owner, isReadOnly: () => false}) === 'allowed';
  // A requested working directory must be one the process can see (cwdFallback: the client's current directory,
  // used only when visible). Without one the process starts in HOME when it can see it (HOME is inherited from the
  // workspace, so it often cannot), else in /tmp.
  const visible = (p: string) => isAbsolutePath(p) && (p === '/tmp' || p.startsWith('/tmp/') || accessOf(keys, p).mode !== 'none');
  const home = nodeEnv.vars.HOME;
  const fallback = home && visible(home) ? home : '/tmp';
  if (opts.cwd !== undefined && !opts.cwdFallback) {
    if (!isAbsolutePath(opts.cwd)) throw new PappaiError('pappai.invalid_input', 'The working directory must be an absolute path');
    if (!visible(opts.cwd)) throw denied(`No access to the working directory ${opts.cwd}`);
  }
  const cwd = opts.cwd !== undefined && visible(opts.cwd) ? opts.cwd : fallback;
  // A process through a lease without the lessor's whole /tmp, and a TEAM process, get a fresh tmpfs sized by the tmp limit.
  // One that can call methods through the lease has it as a host directory of its own, so that it can lend paths from it.
  const runTmp = lease && !lease.tmp && opts.rpc ? {root: join(tmpRoot(ctx), '.runs'), id: randomUUID()} : undefined;
  const tmp: SandboxSpec['tmp'] = lease?.tmp ? lessorTmp! : runTmp ? privateTmp(runTmp.root, runTmp.id, tmpSize(ctx, chain)) :
    (lease || team) ? {size: tmpSize(ctx, chain)} : privateTmp(tmpRoot(ctx), node, tmpSize(ctx, chain));
  let points: string[] = [];
  let filterFd: number | undefined;
  const exitFns: (() => void)[] = [];
  const handle = {onExit: (fn: () => void) => { exitFns.push(fn); }, tmp: opts.tmpDir ?? (typeof tmp === 'string' ? tmp : undefined)};
  opts.onHandle?.(handle);
  let unregister: (() => void) | undefined;
  let rpc: Awaited<ReturnType<typeof openProcessSocket>> | undefined;
  let leaf: string | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  const pinned: number[] = [];
  // Registered before the first await: a revocation or narrowing from now on stops the process, or keeps it from starting.
  let closedEarly = false;
  if (lease) unregister = ctx.leases.register(lease.id, 'process', () => { closedEarly = true; stop?.(); });
  // A USER that stops (or whose account is deleted) stops the processes acting as it.
  const unregisterUsers = ctx.users.actors(identity).map(u => ctx.users.register(u, () => { closedEarly = true; stop?.(); }));
  try {
    rpc = opts.rpc ? await openProcessSocket(ctx, {...identity, owner: false, process: handle, ...(identity.lease ? {lease: {...identity.lease, entered: undefined}} : {})}, socketDir(ctx), opts.callOps) : undefined;
    if (ctx.cgroups) {
      for (let i = 1; i <= chain.length; i++) {
        const own = chain[i - 1] === '~' ? {} : ctx.tree.limits(chain[i - 1]).limits;
        ctx.cgroups.apply(chain.slice(0, i), chain[i - 1] === '~' ? ctx.config?.limits ?? {} : own);
      }
      leaf = ctx.cgroups.runPath(chain, randomUUID());
    }
    if (opts.signal?.aborted) throw cancelled();
    // The lease again, as it is now: it may have been narrowed or revoked between the first check and the registration.
    ctx.users.check(identity);
    if (closedEarly && !lease) throw new PappaiError('pappai.cancelled', 'The user stopped before the process started');
    if (lease) {
      const now = ctx.leases.check(lease.id);
      if (closedEarly || (!now.exec && !opts.fileHelper) || (network && now.exec !== true) || (lease.tmp && !now.tmp))
        throw new PappaiError('pappai.cancelled', 'The lease changed before the process started');
    }
    const inherited = opts.inheritEnv === false ? {} : Array.isArray(opts.inheritEnv)
      ? Object.fromEntries(Object.entries(nodeEnv.vars).filter(([k]) => (opts.inheritEnv as string[]).includes(k))) : nodeEnv.vars;
    // Checked forwards are bound from descriptors opened now (pinPath), so that nothing renamed after the checks changes
    // what the sandbox sees. Descriptors: 3 the channel (or nothing), 4 the seccomp filter, then the pinned paths.
    const pin = (f: Forward) => { pinned.push(pinPath(f.src)); return {...f, fd: 5 + pinned.length - 1}; };
    const checked = [...(identity.owner ? forward : forward.map(pin)), ...leaseForward.map(pin)];
    const forwards = [...checked, ...(opts.trustedForward ?? [])];
    filterFd = openSync(filterFile(ctx), 'r');
    const spec: SandboxSpec = {node, plan, tmp: opts.tmpDir ?? tmp, network, cwd, env: {...inherited, ...env}, socket: rpc?.path, httpDir: opts.httpDir, forward: forwards, masks, seccompFd: 4};
    points = claimMountPoints(plan, forwards.map(f => f.dst));
    const bwrap = ['bwrap', ...bwrapArgs(spec), '--', ...argv];
    const command = leaf ? ['sh', '-c', 'echo $$ > "$1/cgroup.procs" || exit 125; shift; exec "$@"', 'sh', leaf, ...bwrap] : bwrap;
    let child;
    try {
      child = spawn(command[0], command.slice(1), {env: sandboxEnv(spec), stdio: [opts.stdio.stdin ? 'pipe' : 'ignore', opts.stdio.stdout ? 'pipe' : 'ignore', opts.stdio.stderr ? 'pipe' : 'ignore', opts.channel ? 'pipe' : 'ignore', filterFd, ...pinned]});
    } catch (e: any) {
      throw new PappaiError('pappai.failed', `Cannot start the sandbox: ${e.message}`, {reason: 'sandbox'});
    }
    if (opts.stdio.stdin && child.stdin) { opts.stdio.stdin.pipe(child.stdin); child.stdin.on('error', () => {}); }
    if (opts.stdio.stdout && child.stdout) child.stdout.pipe(opts.stdio.stdout);
    if (opts.stdio.stderr && child.stderr) child.stderr.pipe(opts.stdio.stderr);
    closeSync(filterFd);
    filterFd = undefined;
    // Soft stop (spec 8.1, 8.3): SIGINT to the sandboxed processes, SIGKILL to the sandbox after the grace period.
    stop = () => {
      if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
      const pids = child.pid ? descendants(child.pid) : [];
      for (const pid of pids) { try { process.kill(pid, 'SIGINT'); } catch { /* exited */ } }
      killTimer = setTimeout(() => child.kill('SIGKILL'), pids.length ? STOP_GRACE_MS : 0);
    };
    opts.signal?.addEventListener('abort', stop, {once: true});
    if (opts.signal?.aborted) stop();
    if (opts.channel && child.stdio[3]) opts.channel(child.stdio[3] as Duplex);
    opts.onSpawn?.(stop);
    return await new Promise<LaunchResult>((resolve, reject) => {
      child.once('error', e => reject(new PappaiError('pappai.failed', `Cannot start the sandbox: ${e.message}`, {reason: 'sandbox'})));
      child.once('close', (exitCode, signal) => {
        if (exitCode === 125 && leaf) return reject(new PappaiError('pappai.failed', 'Cannot place the process in its resource group', {reason: 'limits'}));
        const oom = !!leaf && (ctx.cgroups?.oomKillsAt(leaf) ?? 0) > 0;
        resolve({exitCode, signal, ...(oom ? {reason: 'memory'} : {})});
      });
    });
  } finally {
    clearTimeout(killTimer);
    if (stop) opts.signal?.removeEventListener('abort', stop);
    rpc?.close();
    unregister?.();
    for (const u of unregisterUsers) u();
    if (leaf) {
      ctx.cgroups?.removeRun(leaf);
      // The node (or a node above it) was deleted while this process ran: its group goes with the last process.
      const gone = chain.findIndex(id => !ctx.tree.get(id));
      if (gone >= 0) ctx.cgroups?.remove(chain.slice(0, gone + 1));
    }
    if (filterFd !== undefined) closeSync(filterFd);
    releaseMountPoints(points);
    if (runTmp) removeTmp(join(runTmp.root, runTmp.id));
    for (const fd of pinned) closeSync(fd);
    for (const fn of exitFns) { try { fn(); } catch (e) { console.error('[pappai] exit handler failed:', e); } }
  }
}
