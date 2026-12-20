// Launching a node's process: its cgroup, a bubblewrap sandbox from its open keys, optional RPC socket and forwards.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { closeSync, existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import type { Duplex, Readable, Writable } from 'node:stream';
import { authorize } from './authorize.ts';
import type { Context, Identity, Op } from './connection.ts';
import { computeEnv } from './env.ts';
import { isAbsolutePath } from './files-format.ts';
import { modeAt, normalizeGrants, cap } from './grants.ts';
import { accessOf, computeKeys } from './keys.ts';
import { mountPlan } from './mount-plan.ts';
import { openProcessSocket } from './process-sockets.ts';
import { PappaiError } from './protocol.ts';
import { parseSize } from './cgroups.ts';
import { bwrapArgs, checkForwardSource, pinPath, prepareMounts, privateTmp, sandboxEnv, type ExclusionRecords, type SandboxSpec } from './sandbox.ts';

export type Forward = {src: string; dst: string; mode: 'ro' | 'rw'};
export type LaunchOptions = {cwd?: string; env?: Record<string, string>; rpc?: boolean; forward?: Forward[];
  stdio: {stdin?: Readable; stdout?: Writable; stderr?: Writable}; signal?: AbortSignal;
  network?: boolean;            // overrides the network permit (only to remove it)
  trustedForward?: Forward[];   // controller-provided host paths, not checked against the identity's view
  callOps?: Map<string, Op>;    // extra operations on the process's RPC socket (return, throw, fail)
  channel?: (socket: Duplex) => void;   // a controller channel on the process's descriptor 3
  onSpawn?: (stop: () => void) => void; // lets the owner stop the process later
  inheritEnv?: false | string[];        // which node variables the process receives (default: all)
  tmpDir?: string;                      // a private /tmp for this process instead of the node's shared one
  fileHelper?: boolean;                 // the controller's file helper: through a lease it needs no exec
  httpDir?: string;                     // see SandboxSpec.httpDir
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
  const mode = accessOf(keys.get(identity.nodeId)!, f.src).mode;
  if (mode === 'none' || (f.mode === 'rw' && mode !== 'RW')) throw denied(`No access to ${f.src}`);
  checkForwardSource(host);
  return host;
}

// The node's /tmp size: its own tmp limit or the nearest ancestor's.
function tmpSize(ctx: Context, chain: string[]): number | undefined {
  for (const id of [...chain].reverse()) {
    const t = (ctx.tree.limits(id).limits as {tmp?: string}).tmp ?? (id === '~' ? ctx.config?.limits?.tmp : undefined);
    if (t) return parseSize(t);
  }
  return undefined;
}

function exclusionRecords(ctx: Context, node: string): ExclusionRecords {
  return {
    get: path => ctx.db.prepare('SELECT dev, ino FROM exclusions WHERE node_id = ? AND path = ?').get(node, path) as {dev: string; ino: string} | undefined,
    set: (path, dev, ino) => { ctx.db.prepare('INSERT OR REPLACE INTO exclusions (node_id, path, dev, ino) VALUES (?, ?, ?, ?)').run(node, path, dev, ino); },
  };
}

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
  let lessorTmp: string | undefined;
  if (lease?.tmpDir) {
    if (!existsSync(lease.tmpDir)) throw new PappaiError('pappai.failed', 'Cannot launch: the /tmp this lease lends is gone', {reason: 'tmp_gone'});
    lessorTmp = lease.tmpDir;
  } else if (lease) lessorTmp = privateTmp(tmpRoot(ctx), lease.lessor, tmpSize(ctx, [...ctx.tree.ancestors(lease.lessor).reverse(), lease.lessor]));
  const forward = (opts.forward ?? []).map(f => ({...f, src: hostSource(ctx, identity, f, all, lease ? (lease.tmp ? lessorTmp : null) : undefined)}));
  const leaseForward: Forward[] = [];
  const masks: {path: string; file: boolean}[] = [];
  if (lease && !lease.tmp) {
    for (const def of Object.values(snap.nodes.get(node)!.files.keys ?? {})) {
      if (def.origin !== undefined || !def.path.startsWith('/tmp/')) continue;
      const host = lessorTmp + def.path.slice(4);
      // A path that does not exist yet: an RW key creates an empty file in a real directory of the lessor's /tmp,
      // an R key shows nothing.
      if (!existsSync(host)) {
        if (def.access !== 'RW') continue;
        checkForwardSource(dirname(host));
        try { writeFileSync(host, '', {flag: 'wx', mode: 0o600}); } catch { throw denied(`Cannot create ${def.path}`); }
      }
      checkForwardSource(host);
      leaseForward.push({src: host, dst: def.path, mode: def.access === 'RW' ? 'rw' : 'ro'});
      // Exclusions of the key hide their paths: an empty tmpfs over a directory (created when missing, as the lessor
      // may write its own /tmp), /dev/null over a file.
      for (const x of def.exclude ?? []) {
        const hx = host + x;
        let st = existsSync(hx) ? lstatSync(hx) : undefined;
        if (!st) {
          if (!lstatSync(host).isDirectory()) continue;
          checkForwardSource(host);
          mkdirSync(hx, {recursive: true, mode: 0o700});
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
  const wanted = opts.cwd ?? nodeEnv.vars.HOME;
  const cwd = wanted && isAbsolutePath(wanted) && (wanted === '/tmp' || wanted.startsWith('/tmp/') || accessOf(keys, wanted).mode !== 'none') ? wanted : '/tmp';
  // A process through a lease without the lessor's whole /tmp gets a fresh tmpfs, sized by the lease's tmp limit.
  const tmp: SandboxSpec['tmp'] = lease ? (lease.tmp ? lessorTmp! : {size: tmpSize(ctx, chain)}) : privateTmp(tmpRoot(ctx), node, tmpSize(ctx, chain));
  const exitFns: (() => void)[] = [];
  const handle = {onExit: (fn: () => void) => { exitFns.push(fn); }, tmp: opts.tmpDir ?? (typeof tmp === 'string' ? tmp : undefined)};
  let unregister: (() => void) | undefined;
  let rpc: Awaited<ReturnType<typeof openProcessSocket>> | undefined;
  let leaf: string | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  const pinned: number[] = [];
  // Registered before the first await: a revocation or narrowing from now on stops the process, or keeps it from starting.
  let closedByLease = false;
  if (lease) unregister = ctx.leases.register(lease.id, 'process', () => { closedByLease = true; stop?.(); });
  try {
    rpc = opts.rpc ? await openProcessSocket(ctx, {...identity, owner: false, process: handle}, socketDir(ctx), opts.callOps) : undefined;
    if (ctx.cgroups) {
      for (let i = 1; i <= chain.length; i++) {
        const own = ctx.tree.limits(chain[i - 1]).limits;
        ctx.cgroups.apply(chain.slice(0, i), chain[i - 1] === '~' ? {...(ctx.config?.limits ?? {}), ...own} : own);
      }
      leaf = ctx.cgroups.runPath(chain, randomUUID());
    }
    if (opts.signal?.aborted) throw cancelled();
    // The lease again, as it is now: it may have been narrowed or revoked between the first check and the registration.
    if (lease) {
      const now = ctx.leases.check(lease.id);
      if (closedByLease || (!now.exec && !opts.fileHelper) || (network && now.exec !== true) || (lease.tmp && !now.tmp))
        throw new PappaiError('pappai.cancelled', 'The lease changed before the process started');
    }
    const inherited = opts.inheritEnv === false ? {} : Array.isArray(opts.inheritEnv)
      ? Object.fromEntries(Object.entries(nodeEnv.vars).filter(([k]) => (opts.inheritEnv as string[]).includes(k))) : nodeEnv.vars;
    // Checked forwards are bound from descriptors opened now (pinPath), so that nothing renamed after the checks changes
    // what the sandbox sees. They follow the standard descriptors and the channel in the sandbox process.
    const firstFd = 3 + (opts.channel ? 1 : 0);
    const pin = (f: Forward) => { pinned.push(pinPath(f.src)); return {...f, fd: firstFd + pinned.length - 1}; };
    const checked = [...(identity.owner ? forward : forward.map(pin)), ...leaseForward.map(pin)];
    const spec: SandboxSpec = {node, plan, tmp: opts.tmpDir ?? tmp, network, cwd, env: {...inherited, ...env}, socket: rpc?.path, httpDir: opts.httpDir, forward: [...checked, ...(opts.trustedForward ?? [])], masks};
    const bwrap = ['bwrap', ...bwrapArgs(spec), '--', ...argv];
    const command = leaf ? ['sh', '-c', 'echo $$ > "$1/cgroup.procs" || exit 125; shift; exec "$@"', 'sh', leaf, ...bwrap] : bwrap;
    let child;
    try {
      child = spawn(command[0], command.slice(1), {env: sandboxEnv(spec), stdio: [opts.stdio.stdin ? 'pipe' : 'ignore', opts.stdio.stdout ? 'pipe' : 'ignore', opts.stdio.stderr ? 'pipe' : 'ignore', ...(opts.channel ? ['pipe' as const] : []), ...pinned]});
    } catch (e: any) {
      throw new PappaiError('pappai.failed', `Cannot start the sandbox: ${e.message}`, {reason: 'sandbox'});
    }
    if (opts.stdio.stdin && child.stdin) { opts.stdio.stdin.pipe(child.stdin); child.stdin.on('error', () => {}); }
    if (opts.stdio.stdout && child.stdout) child.stdout.pipe(opts.stdio.stdout);
    if (opts.stdio.stderr && child.stderr) child.stderr.pipe(opts.stdio.stderr);
    stop = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 10_000);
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
    if (leaf) ctx.cgroups?.removeRun(leaf);
    for (const fd of pinned) closeSync(fd);
    for (const fn of exitFns) { try { fn(); } catch (e) { console.error('[pappai] exit handler failed:', e); } }
  }
}
