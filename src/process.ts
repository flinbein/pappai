// Launching a node's process: its cgroup, a bubblewrap sandbox from its open keys, optional RPC socket and forwards.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { bwrapArgs, checkForwardSource, prepareMounts, privateTmp, sandboxEnv, type ExclusionRecords, type SandboxSpec } from './sandbox.ts';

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
};
export type LaunchResult = {exitCode: number | null; signal: string | null; reason?: string};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const tmpRoot = (ctx: Context) => ctx.config?.paths.tmp ?? join(tmpdir(), 'pappai-tmp');
const socketDir = (ctx: Context) => ctx.config?.paths.sockets ?? join(tmpdir(), 'pappai-sockets');
const denied = (message: string) => new PappaiError('pappai.permission_denied', message);

// Translates a forward source from the caller's view to a host path and checks that the caller may reach it.
// The host path must contain no symbolic link, so that bubblewrap cannot be led outside what was checked.
function hostSource(ctx: Context, identity: Identity, f: Forward, keys: ReturnType<typeof computeKeys>): string {
  if (!isAbsolutePath(f.src) || !isAbsolutePath(f.dst)) throw new PappaiError('pappai.invalid_input', 'Forward paths must be absolute');
  if (f.dst === '/run/pappai/rpc.sock') throw new PappaiError('pappai.invalid_input', 'That destination is reserved');
  if (identity.owner) return f.src;
  let host = f.src;
  if (f.src === '/tmp' || f.src.startsWith('/tmp/')) {
    const tmp = privateTmp(tmpRoot(ctx), identity.nodeId);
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
  const snap = ctx.tree.snapshot();
  const all = computeKeys(snap);
  const keys = all.get(node);
  if (!keys) throw new PappaiError('pappai.not_found', `No node ${node}`);
  const nodeEnv = computeEnv(snap, all, node);
  if (nodeEnv.errors.length) throw new PappaiError('pappai.failed', `Cannot launch: broken environment variables ${nodeEnv.errors.map(e => e.name).join(', ')}`, {reason: 'env', errors: nodeEnv.errors});
  const forward = (opts.forward ?? []).map(f => ({...f, src: hostSource(ctx, identity, f, all)}));
  const plan = mountPlan(keys.opened);
  const received = normalizeGrants(keys.received.flatMap(r => cap(r.grants, r.mode)));
  prepareMounts(plan, dir => identity.owner || modeAt(received, dir).mode === 'RW', exclusionRecords(ctx, node));
  const network = opts.network !== false && authorize(snap, node, {type: 'network'}, {owner: identity.owner, isReadOnly: () => false}) === 'allowed';
  const wanted = opts.cwd ?? nodeEnv.vars.HOME;
  const cwd = wanted && isAbsolutePath(wanted) && (wanted === '/tmp' || wanted.startsWith('/tmp/') || accessOf(keys, wanted).mode !== 'none') ? wanted : '/tmp';
  const chain = [...ctx.tree.ancestors(node).reverse(), node];
  const tmp = privateTmp(tmpRoot(ctx), node, tmpSize(ctx, chain));
  let rpc: Awaited<ReturnType<typeof openProcessSocket>> | undefined;
  let leaf: string | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  try {
    rpc = opts.rpc ? await openProcessSocket(ctx, identity, socketDir(ctx), opts.callOps) : undefined;
    if (ctx.cgroups) {
      for (let i = 1; i <= chain.length; i++) {
        const own = ctx.tree.limits(chain[i - 1]).limits;
        ctx.cgroups.apply(chain.slice(0, i), chain[i - 1] === '~' ? {...(ctx.config?.limits ?? {}), ...own} : own);
      }
      leaf = ctx.cgroups.runPath(chain, randomUUID());
    }
    if (opts.signal?.aborted) throw cancelled();
    const inherited = opts.inheritEnv === false ? {} : Array.isArray(opts.inheritEnv)
      ? Object.fromEntries(Object.entries(nodeEnv.vars).filter(([k]) => (opts.inheritEnv as string[]).includes(k))) : nodeEnv.vars;
    const spec: SandboxSpec = {node, plan, tmp: opts.tmpDir ?? tmp, network, cwd, env: {...inherited, ...env}, socket: rpc?.path, forward: [...forward, ...(opts.trustedForward ?? [])]};
    const bwrap = ['bwrap', ...bwrapArgs(spec), '--', ...argv];
    const command = leaf ? ['sh', '-c', 'echo $$ > "$1/cgroup.procs" || exit 125; shift; exec "$@"', 'sh', leaf, ...bwrap] : bwrap;
    let child;
    try {
      child = spawn(command[0], command.slice(1), {env: sandboxEnv(spec), stdio: [opts.stdio.stdin ? 'pipe' : 'ignore', opts.stdio.stdout ? 'pipe' : 'ignore', opts.stdio.stderr ? 'pipe' : 'ignore', ...(opts.channel ? ['pipe' as const] : [])]});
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
    if (leaf) ctx.cgroups?.removeRun(leaf);
  }
}
