// Batches of file operations for the panel (spec 12): a plan first (paths, conflicts, access, moves into themselves),
// then one start with every resolution. Items run one by one through the file helper in the identity's sandbox; an
// item's error never stops the batch, and a conflict that appears after the plan is that item's error. A batch belongs
// to its identity, not to a connection: a reloaded tab attaches again, and a batch left without a connection for
// 30 seconds is cancelled. Progress and the result are notifications on the attached connection.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Connection, Identity } from './connection.ts';
import type { Context } from './context.ts';
import { isAbsolutePath } from './files-format.ts';
import { runHelper } from './files-api.ts';
import { accessOf, computeKeys } from './keys.ts';
import { PappaiError } from './protocol.ts';

type Op = 'move' | 'copy' | 'remove' | 'upload';
type Resolution = 'skip' | 'replace' | 'keep-both' | 'merge';
type Entry = {type: string; size: number; mtime: number; bytes: number};
// holdsSource: the existing target is the source or one of its parents (/a/x/x to /a, a folder copied into its own
// folder); replacing or merging it would destroy the source, so only skip and keep-both are accepted.
type Item = {path: string; target?: string; type?: string; noop?: boolean; conflict?: {kind: 'file' | 'directory'; existing: Entry; holdsSource?: boolean}};
type Failure = {path: string; code: string; message: string};
type Batch = {
  id: string; owner: string; identity: Identity; op: Op; to?: string; items: Item[];
  status: 'planned' | 'running' | 'done' | 'cancelled'; done: number; skipped: number; failed: Failure[]; touched: Set<string>;
  conn?: Connection; release?: () => void; detachTimer?: NodeJS.Timeout; expireTimer?: NodeJS.Timeout; cancelled: boolean;
};

const MAX_ITEMS = 10_000;
const PLAN_TTL_MS = 10 * 60_000;
const RESULT_TTL_MS = 5 * 60_000;
const RESOLUTIONS = new Set(['skip', 'replace', 'keep-both', 'merge']);
const batches = new WeakMap<Context, Map<string, Batch>>();

function registry(ctx: Context) {
  let m = batches.get(ctx);
  if (!m) batches.set(ctx, m = new Map());
  return m;
}

// The identity a batch belongs to: the account (if any), the node, owner rights and the lease.
function ownerKey(id: Identity) {
  return JSON.stringify([id.account ?? null, id.nodeId, id.owner, id.lease?.id ?? null]);
}

const invalid = (message: string) => new PappaiError('pappai.invalid_input', message);
const parent = (p: string) => posix.dirname(p);
const join = (dir: string, name: string) => dir === '/' ? `/${name}` : `${dir}/${name}`;
const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`);

function find(conn: Connection, id: unknown): Batch {
  const b = typeof id === 'string' ? registry(conn.ctx).get(id) : undefined;
  if (!b || b.owner !== ownerKey(conn.identity)) throw new PappaiError('pappai.not_found', 'No such batch');
  return b;
}

function state(b: Batch) {
  return {id: b.id, op: b.op, status: b.status, total: b.items.length, done: b.done, skipped: b.skipped, failed: b.failed, touched: [...b.touched]};
}

function notify(b: Batch, method: string, params: object) {
  if (b.conn && !b.conn.closed) b.conn.notify(method, params);
}

// Binds the batch to a connection; when it closes, the batch has the grace time to be attached again.
function attachTo(b: Batch, conn: Connection) {
  b.release?.();
  clearTimeout(b.detachTimer);
  b.conn = conn;
  b.release = conn.onClose(() => {
    if (b.conn !== conn) return;
    b.conn = undefined;
    if (b.status === 'running' || b.status === 'planned') {
      b.detachTimer = setTimeout(() => { if (!b.conn) cancel(conn.ctx, b); }, conn.ctx.batchDetachMs ?? 30_000);
      b.detachTimer.unref?.();
    }
  });
}

function cancel(ctx: Context, b: Batch) {
  b.cancelled = true;
  if (b.status === 'planned') finish(ctx, b, 'cancelled');
}

function finish(ctx: Context, b: Batch, status: 'done' | 'cancelled') {
  b.status = status;
  clearTimeout(b.expireTimer);
  notify(b, '$.files.batch.done', state(b));
  b.release?.();
  clearTimeout(b.detachTimer);
  const t = setTimeout(() => registry(ctx).delete(b.id), RESULT_TTL_MS);
  t.unref?.();
}

// Checks an identity's view before the helper runs: no path inside an exclusion, sources readable, the folders that
// change writable. The owner on the administrator socket works on the real filesystem.
function viewCheck(conn: Connection) {
  if (conn.identity.owner) return () => null;
  const keys = computeKeys(conn.ctx.tree.snapshot()).get(conn.identity.nodeId);
  if (!keys) throw new PappaiError('pappai.not_found', 'The connection identity no longer exists');
  return (path: string, need: 'R' | 'RW'): Failure | null => {
    const a = accessOf(keys, path);
    if (a.masked || a.mode === 'none' || (need === 'RW' && a.mode !== 'RW')) return {path, code: 'pappai.permission_denied', message: 'Permission denied'};
    return null;
  };
}

async function probe(conn: Connection, paths: string[]): Promise<({error: Failure} | Entry)[]> {
  if (!paths.length) return [];
  const r = await runHelper(conn, {op: 'probe', paths});
  return r.entries.map((e: any, i: number) => e.error ? {error: {path: paths[i], ...e.error}} : e);
}

export async function planBatch(conn: Connection, params: Record<string, unknown>) {
  const {op, items, to} = params;
  if (!['move', 'copy', 'remove', 'upload'].includes(op as string)) throw invalid('op is move, copy, remove or upload');
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) throw invalid(`items lists 1 to ${MAX_ITEMS} entries`);
  if (op !== 'remove' && !isAbsolutePath(to)) throw invalid('to must be an absolute path');
  if (op === 'remove' && to !== undefined) throw invalid('remove takes no to');
  const check = viewCheck(conn);
  const errors: Failure[] = [];
  const planned: Item[] = [];
  let bytes = 0;
  const dest = to as string | undefined;
  if (dest) {
    const denied = check(dest, 'RW');
    if (denied) return {planId: null, items: [], bytes: 0, conflicts: [], errors: items.map(i => ({...denied, path: typeof i === 'string' ? i : String(i?.path)}))};
  }

  if (op === 'upload') {
    // Items are relative paths from the browser (folders included); the panel uploads each file with PUT.
    const accepted: {path: string; target: string; size: number}[] = [];
    for (const it of items) {
      const rel = typeof it === 'object' && it ? (it as any).path : undefined;
      const size = typeof it === 'object' && it ? (it as any).size ?? 0 : 0;
      const segs = typeof rel === 'string' ? rel.split('/') : [];
      if (!segs.length || segs.some(s => !s || s === '.' || s === '..' || s.includes('\0')) || !Number.isSafeInteger(size) || size < 0) {
        errors.push({path: String(rel), code: 'pappai.invalid_input', message: 'An upload is a relative path without . or .. and a size'});
        continue;
      }
      accepted.push({path: rel, target: join(dest!, rel), size});
    }
    const found = await probe(conn, accepted.map(a => a.target));
    accepted.forEach((a, i) => {
      const e = found[i];
      const item: Item = {path: a.path, target: a.target, type: 'file'};
      if (!('error' in e)) item.conflict = {kind: e.type === 'directory' ? 'directory' : 'file', existing: e};
      else if (e.error.code !== 'pappai.not_found') { errors.push({...e.error, path: a.path}); return; }
      bytes += a.size;
      planned.push(item);
    });
  } else {
    const paths: string[] = [];
    for (const it of items) {
      if (!isAbsolutePath(it)) { errors.push({path: String(it), code: 'pappai.invalid_input', message: 'An item is an absolute path'}); continue; }
      const p = it as string;
      if (p === '/') { errors.push({path: p, code: 'pappai.invalid_input', message: 'The root cannot be an item'}); continue; }
      const denied = check(p, op === 'copy' ? 'R' : 'R') ?? (op !== 'copy' ? check(parent(p), 'RW') : null);
      if (denied) { errors.push({...denied, path: p}); continue; }
      if (dest && op === 'move' && within(dest, p)) { errors.push({path: p, code: 'pappai.invalid_input', message: 'A folder cannot move into itself'}); continue; }
      if (dest && op === 'copy' && within(dest, p)) { errors.push({path: p, code: 'pappai.invalid_input', message: 'A folder cannot be copied into itself'}); continue; }
      paths.push(p);
    }
    const targets = dest ? paths.map(p => join(dest, posix.basename(p))) : [];
    const [sources, existing] = await Promise.all([probe(conn, paths), probe(conn, targets)]);
    paths.forEach((p, i) => {
      const s = sources[i];
      if ('error' in s) { errors.push(s.error); return; }
      const item: Item = {path: p, type: s.type};
      if (dest) {
        item.target = targets[i];
        if (op === 'move' && targets[i] === p) item.noop = true;
        else {
          const e = existing[i];
          if (!('error' in e)) item.conflict = {kind: e.type === 'directory' && s.type === 'directory' ? 'directory' : 'file', existing: e,
            ...(within(p, targets[i]) ? {holdsSource: true} : {})};
          else if (e.error.code !== 'pappai.not_found') { errors.push({...e.error, path: p}); return; }
        }
      }
      bytes += s.bytes;
      planned.push(item);
    });
  }

  if (!planned.length) return {planId: null, items: [], bytes, conflicts: [], errors};
  const b: Batch = {id: randomUUID(), owner: ownerKey(conn.identity), identity: conn.identity, op: op as Op, to: dest, items: planned,
    status: 'planned', done: 0, skipped: 0, failed: [], touched: new Set(), cancelled: false};
  registry(conn.ctx).set(b.id, b);
  b.expireTimer = setTimeout(() => { if (b.status === 'planned') { registry(conn.ctx).delete(b.id); b.release?.(); } }, PLAN_TTL_MS);
  b.expireTimer.unref?.();
  attachTo(b, conn);
  return {
    planId: b.id, bytes, errors,
    items: planned.map(i => ({path: i.path, ...(i.target ? {target: i.target} : {}), type: i.type, ...(i.noop ? {noop: true} : {})})),
    conflicts: planned.filter(i => i.conflict).map(i => ({path: i.path, target: i.target, kind: i.conflict!.kind, existing: i.conflict!.existing,
      ...(i.conflict!.holdsSource ? {holdsSource: true} : {})})),
  };
}

function resolutionFor(b: Batch, params: Record<string, unknown>): (item: Item) => Resolution {
  const conflicts = b.items.filter(i => i.conflict);
  const r = params.resolutions as {default?: unknown; byPath?: Record<string, unknown>} | undefined;
  if (r !== undefined && (typeof r !== 'object' || r === null)) throw invalid('resolutions is {default, byPath}');
  const byPath = r?.byPath ?? {};
  if (typeof byPath !== 'object' || byPath === null) throw invalid('resolutions.byPath maps paths to resolutions');
  const pick = (i: Item) => (byPath as Record<string, unknown>)[i.path] ?? r?.default;
  for (const i of conflicts) {
    const choice = pick(i);
    if (choice === undefined) throw invalid(`A resolution is needed for ${i.path}`);
    if (!RESOLUTIONS.has(choice as string)) throw invalid('A resolution is skip, replace, keep-both or merge');
    if (i.conflict!.holdsSource && (choice === 'replace' || choice === 'merge'))
      throw invalid(`The target ${i.target} holds ${i.path}; replace or merge would destroy it, choose skip or keep-both`);
    if (choice === 'merge' && i.conflict!.kind !== 'directory') throw invalid(`merge joins two folders; ${i.path} is not a folder over a folder`);
  }
  return i => pick(i) as Resolution;
}

export async function startBatch(conn: Connection, params: Record<string, unknown>) {
  const b = find(conn, params.planId);
  if (b.status !== 'planned') throw new PappaiError('pappai.conflict', 'This batch has already started');
  const choose = resolutionFor(b, params);
  attachTo(b, conn);
  b.status = 'running';
  clearTimeout(b.expireTimer);
  if (b.op === 'upload') return startUpload(conn, b, choose);
  void execute(conn.ctx, b, choose);
  return {id: b.id};
}

// The helper runs as the identity the batch belongs to.
const as = (ctx: Context, b: Batch) => ({ctx, identity: b.conn?.identity ?? b.identity});

async function startUpload(conn: Connection, b: Batch, choose: (i: Item) => Resolution) {
  const uploads: {path: string; target: string; mode: 'create' | 'replace'}[] = [];
  const folders = new Set<string>();
  for (const i of b.items) {
    let target = i.target!, mode: 'create' | 'replace' = 'create';
    if (i.conflict) {
      const r = choose(i);
      if (r === 'skip') { b.skipped++; continue; }
      if (r === 'replace') mode = 'replace';
      if (r === 'keep-both') target = (await runHelper(as(conn.ctx, b), {op: 'free', path: target})).path;
    }
    if (parent(target) !== b.to) folders.add(parent(target));
    uploads.push({path: i.path, target, mode});
    b.touched.add(parent(target));
  }
  for (const f of [...folders].sort()) {
    try { await runHelper(as(conn.ctx, b), {op: 'mkdir', path: f, parents: true}); }
    catch (e) { if (!(e instanceof PappaiError && e.code === 'pappai.file_exists')) b.failed.push({path: f, ...asFailure(e)}); }
  }
  b.done = uploads.length;
  finish(conn.ctx, b, 'done');
  return {id: b.id, uploads};
}

function asFailure(e: unknown): {code: string; message: string} {
  return e instanceof PappaiError ? {code: e.code, message: e.message} : {code: 'pappai.io', message: String((e as Error)?.message ?? e)};
}

async function execute(ctx: Context, b: Batch, choose: (i: Item) => Resolution) {
  let last = 0;
  for (const [n, i] of b.items.entries()) {
    if (b.cancelled) break;
    try {
      if (await runItem(ctx, b, i, choose)) b.done++; else b.skipped++;
    } catch (e) {
      b.failed.push({path: i.path, ...asFailure(e)});
    }
    if (Date.now() - last > 200 || n === b.items.length - 1) {
      last = Date.now();
      notify(b, '$.files.batch.progress', {id: b.id, total: b.items.length, done: b.done, skipped: b.skipped, failed: b.failed.length, current: i.path});
    }
  }
  finish(ctx, b, b.cancelled ? 'cancelled' : 'done');
}

// One item; false when it was skipped.
async function runItem(ctx: Context, b: Batch, i: Item, choose: (i: Item) => Resolution): Promise<boolean> {
  const helper = (req: object) => runHelper(as(ctx, b), req);
  if (b.op === 'remove') {
    await helper({op: 'remove', path: i.path, recursive: true});
    b.touched.add(parent(i.path));
    return true;
  }
  if (i.noop) return false;
  let target = i.target!;
  let overwrite = false;
  if (i.conflict) {
    const r = choose(i);
    if (r === 'skip') return false;
    if (r === 'merge') {
      await helper({op: 'merge', from: i.path, to: target, move: b.op === 'move'});
      b.touched.add(parent(i.path)); b.touched.add(b.to!);
      return true;
    }
    if (r === 'keep-both') target = (await helper({op: 'free', path: target})).path;
    if (r === 'replace') {
      // A folder (or a different kind) in the way is removed first; a file over a file is replaced in one step. keep:
      // the helper refuses to remove a target that has come to contain the source since the plan.
      if (i.conflict.existing.type === 'directory' || i.type === 'directory') await helper({op: 'remove', path: target, recursive: true, keep: i.path});
      else overwrite = true;
    }
  }
  await helper({op: b.op, from: i.path, to: target, overwrite, recursive: true});
  if (b.op === 'move') b.touched.add(parent(i.path));
  b.touched.add(b.to!);
  return true;
}

export function attachBatch(conn: Connection, params: Record<string, unknown>) {
  const b = find(conn, params.id);
  if (b.status === 'running' || b.status === 'planned') attachTo(b, conn);
  return state(b);
}

export function cancelBatch(conn: Connection, params: Record<string, unknown>) {
  cancel(conn.ctx, find(conn, params.id));
  return {};
}
