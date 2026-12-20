// Launching a node's process: its cgroup, a bubblewrap sandbox from its open keys, optional RPC socket and forwards.
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { authorize } from './authorize.ts';
import type { Context, Identity } from './connection.ts';
import { isAbsolutePath } from './files-format.ts';
import { modeAt, normalizeGrants, cap } from './grants.ts';
import { accessOf, computeKeys } from './keys.ts';
import { mountPlan } from './mount-plan.ts';
import { openProcessSocket } from './process-sockets.ts';
import { PappaiError } from './protocol.ts';
import { bwrapArgs, prepareMounts, privateTmp, type SandboxSpec } from './sandbox.ts';

export type Forward = {src: string; dst: string; mode: 'ro' | 'rw'};
export type LaunchOptions = {cwd?: string; env?: Record<string, string>; rpc?: boolean; forward?: Forward[];
  stdio: {stdin?: Readable; stdout?: Writable; stderr?: Writable}; signal?: AbortSignal;
  network?: boolean;            // overrides the network permit (only to remove it)
  trustedForward?: Forward[];   // controller-provided host paths, not checked against the identity's view
};
export type LaunchResult = {exitCode: number | null; signal: string | null; reason?: string};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const tmpRoot = (ctx: Context) => ctx.config?.paths.tmp ?? join(tmpdir(), 'pappai-tmp');
const socketDir = (ctx: Context) => ctx.config?.paths.sockets ?? join(tmpdir(), 'pappai-sockets');
const denied = (message: string) => new PappaiError('pappai.permission_denied', message);

// Translates a forward source from the caller's view to a host path and checks that the caller may reach it.
function hostSource(ctx: Context, identity: Identity, f: Forward, keys: ReturnType<typeof computeKeys>): string {
  if (!isAbsolutePath(f.src) || !isAbsolutePath(f.dst)) throw new PappaiError('pappai.invalid_input', 'Forward paths must be absolute');
  if (f.dst === '/run/pappai/rpc.sock') throw new PappaiError('pappai.invalid_input', 'That destination is reserved');
  if (identity.owner) return f.src;
  if (f.src === '/tmp' || f.src.startsWith('/tmp/')) return join(privateTmp(tmpRoot(ctx), identity.nodeId), f.src.slice(4));
  const mode = accessOf(keys.get(identity.nodeId)!, f.src).mode;
  if (mode === 'none' || (f.mode === 'rw' && mode !== 'RW')) throw denied(`No access to ${f.src}`);
  return f.src;
}

export async function launch(ctx: Context, identity: Identity, argv: string[], opts: LaunchOptions): Promise<LaunchResult> {
  if (!Array.isArray(argv) || !argv.length || !argv.every(a => typeof a === 'string')) throw new PappaiError('pappai.invalid_input', 'argv must be a non-empty array of strings');
  const env = opts.env ?? {};
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k) || k.startsWith('PAPPAI_') || typeof v !== 'string') throw new PappaiError('pappai.invalid_input', `Invalid environment variable ${k}`);
  }
  const node = identity.nodeId;
  const snap = ctx.tree.snapshot();
  const all = computeKeys(snap);
  const keys = all.get(node);
  if (!keys) throw new PappaiError('pappai.not_found', `No node ${node}`);
  const forward = (opts.forward ?? []).map(f => ({...f, src: hostSource(ctx, identity, f, all)}));
  for (const f of forward) {
    try { lstatSync(f.src); } catch { throw new PappaiError('pappai.not_found', `No such path: ${f.src}`); }
  }
  const plan = mountPlan(keys.opened);
  const received = normalizeGrants(keys.received.flatMap(r => cap(r.grants, r.mode)));
  prepareMounts(plan, dir => identity.owner || modeAt(received, dir).mode === 'RW');
  const network = opts.network !== false && authorize(snap, node, {type: 'network'}, {owner: identity.owner, isReadOnly: () => false}) === 'allowed';
  const cwd = opts.cwd && isAbsolutePath(opts.cwd) && (opts.cwd === '/tmp' || opts.cwd.startsWith('/tmp/') || accessOf(keys, opts.cwd).mode !== 'none') ? opts.cwd : '/tmp';
  const rpc = opts.rpc ? await openProcessSocket(ctx, identity, socketDir(ctx)) : undefined;
  const spec: SandboxSpec = {node, plan, tmp: privateTmp(tmpRoot(ctx), node), network, cwd, env, socket: rpc?.path, forward: [...forward, ...(opts.trustedForward ?? [])]};
  const chain = [...ctx.tree.ancestors(node).reverse(), node];
  let procs: string | undefined;
  if (ctx.cgroups) {
    for (let i = 1; i <= chain.length; i++) ctx.cgroups.apply(chain.slice(0, i), ctx.tree.limits(chain[i - 1]).limits);
    procs = ctx.cgroups.procPath(chain);
  }
  const oomBefore = ctx.cgroups?.oomKills(chain) ?? 0;
  const bwrap = ['bwrap', ...bwrapArgs(spec), '--', ...argv];
  const command = procs ? ['sh', '-c', 'echo $$ > "$1/cgroup.procs" && shift && exec "$@"', 'sh', procs, ...bwrap] : bwrap;
  const child = spawn(command[0], command.slice(1), {stdio: [opts.stdio.stdin ? 'pipe' : 'ignore', opts.stdio.stdout ? 'pipe' : 'ignore', opts.stdio.stderr ? 'pipe' : 'ignore']});
  if (opts.stdio.stdin && child.stdin) { opts.stdio.stdin.pipe(child.stdin); child.stdin.on('error', () => {}); }
  if (opts.stdio.stdout && child.stdout) child.stdout.pipe(opts.stdio.stdout);
  if (opts.stdio.stderr && child.stderr) child.stderr.pipe(opts.stdio.stderr);
  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  };
  opts.signal?.addEventListener('abort', stop, {once: true});
  try {
    return await new Promise<LaunchResult>((resolve, reject) => {
      child.once('error', e => reject(new PappaiError('pappai.failed', `Cannot start the sandbox: ${e.message}`, {reason: 'sandbox'})));
      child.once('close', (exitCode, signal) => {
        const oom = signal === 'SIGKILL' && (ctx.cgroups?.oomKills(chain) ?? 0) > oomBefore;
        resolve({exitCode, signal, ...(oom ? {reason: 'memory'} : {})});
      });
    });
  } finally {
    clearTimeout(killTimer);
    opts.signal?.removeEventListener('abort', stop);
    rpc?.close();
  }
}
