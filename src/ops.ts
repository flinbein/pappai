// Built-in operations of a pappai connection.
import type { Connection, Op } from './connection.ts';
import type { Socket } from 'node:net';
import { getNode } from './db.ts';
import { validateSubscriptions } from './events.ts';
import { validatorFor } from './apps.ts';
import { leaseNotAccepted, PappaiError } from './protocol.ts';
import { validateSelector } from './selectors.ts';
import { acceptsMembership, authorize, levelOf } from './authorize.ts';
import { isAbsolutePath } from './files-format.ts';
import { computeEnv } from './env.ts';
import { appUrl, httpAllowed } from './app-host.ts';
import { accessOf, computeKeys } from './keys.ts';
import { validateTag } from './leases.ts';
import { matchesName, validPattern, type Action, type NameSelector } from './rules.ts';
import { FILE_OPS, fileOperation } from './files-api.ts';
import { attachBatch, cancelBatch, planBatch, startBatch } from './files-batch.ts';
import { launch, type Forward } from './process.ts';
import { decideNeed, lend as lendNeeds, mayCheck, restrictions } from './access.ts';
import { callSystem, isReadOnly, mayCall, requireCall, systemCatalog, versionMismatch, type CatalogEntry } from './system.ts';
import { ACCOUNT_OPS } from './account-ops.ts';
import { contractOf, validateManifest } from './manifest.ts';
import { listSecrets, setSecret } from './secrets.ts';
import { PTY_FORWARD, terminalArgv, terminalControl, terminalSize } from './terminal.ts';
import { lendTerminal, terminalTransfers, transferOps, type TerminalTransfers } from './transfers.ts';

const object = (params: unknown): Record<string, unknown> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new PappaiError('pappai.invalid_input', 'Parameters must be an object');
  return params as Record<string, unknown>;
};

// Through a lease the connection acts as the lessor; me names the lessor and the lease. An APP learns its public URL here,
// as $.app.http.get would need a rule for the APP itself.
const me: Op = (_params, conn) => {
  const lease = conn.identity.lease;
  const node = getNode(conn.ctx.db, lease ? lease.lessor : conn.identity.nodeId);
  if (!node) throw new PappaiError('pappai.not_found', 'The connection identity no longer exists');
  const url = !lease && node.type === 'app' && httpAllowed(conn.ctx, node.id) ? appUrl(conn.ctx, node.id) : null;
  return {id: node.id, type: node.type, name: node.name, ...(url ? {url} : {}), ...(lease ? {lease: lease.id, holder: lease.holder, ...(lease.tag ? {tag: lease.tag} : {})} : {})};
};

const isOwnerAction = (conn: Parameters<Op>[1]) => conn.identity.owner;

const discover: Op = (params, conn) => {
  const {node: root = '~', description, home} = object(params);
  if (typeof root !== 'string') throw new PappaiError('pappai.invalid_input', 'node must be a string');
  const snap = conn.ctx.tree.snapshot();
  const missing = () => new PappaiError('pappai.not_found', `No node ${root}`);
  if (!snap.nodes.has(root)) throw missing();
  const inTree: string[] = [root];
  for (let i = 0; i < inTree.length; i++) inTree.push(...(snap.children.get(inTree[i]) ?? []));
  // Discoverable nodes are shown with their ancestors; descriptions only of the discoverable ones.
  const visible = new Set<string>();
  const discoverable = new Set<string>();
  // A lease is visible to its lessor and holders as well as to whoever may discover it.
  const party = (id: string) => {
    if (conn.identity.lease || snap.nodes.get(id)?.type !== 'lease') return false;
    const row = conn.ctx.leases.get(id);
    return !!row && !row.ephemeral && (row.lessor === conn.identity.nodeId || row.holders.some(h => h.node === conn.identity.nodeId));
  };
  for (const id of inTree) {
    if (snap.nodes.get(id)?.type === 'lease' && conn.ctx.leases.get(id)?.ephemeral) continue;
    if (!isOwnerAction(conn) && !party(id) && authorize(snap, conn.identity.nodeId, {type: 'discover', node: id}, {isReadOnly}) !== 'allowed') continue;
    discoverable.add(id);
    for (let p: string | null = id; p && !visible.has(p); p = snap.nodes.get(p)?.parentId ?? null) visible.add(p);
  }
  // A root the caller cannot see answers as a missing node, so discover is not an existence oracle.
  if (root !== '~' && !visible.has(root)) throw missing();
  const keys = home ? computeKeys(snap) : undefined;
  const nodes = [...snap.nodes.values()].filter(n => visible.has(n.id)).map(n => ({
    id: n.id, parentId: n.parentId, type: n.type, name: n.name, icon: n.icon,
    ...(description && discoverable.has(n.id) ? {description: n.description} : {}),
    ...(keys && discoverable.has(n.id) && n.type !== 'lease' ? {home: computeEnv(snap, keys, n.id).vars.HOME ?? null} : {}),
  }));
  return {nodes};
};

// help: the node's catalog keyed by feature name, mixing system interfaces ($.… documents with their methods and
// events) and the APP contract. Without `features` only entries without a listed ancestor (the compact index); a
// hidden or missing node answers {} like an empty selection, so help is not an existence oracle.
const HELP_PARAMS = new Set(['node', 'features', 'schema', 'doc', 'description']);
const validFeatures = (f: unknown) => f === true || (typeof f === 'string' && validPattern(f)) ||
  (Array.isArray(f) && f.every(t => t === true || (typeof t === 'string' && validPattern(t.startsWith('!') ? t.slice(1) : t))));
const mayHelp = (conn: Connection, node: string): boolean =>
  isOwnerAction(conn) || authorize(conn.ctx.tree.snapshot(), conn.identity.nodeId, {type: 'help', node}, {isReadOnly}) === 'allowed';
const help: Op = (params, conn) => {
  const p = object(params);
  for (const k of Object.keys(p)) if (!HELP_PARAMS.has(k)) throw new PappaiError('pappai.invalid_input', `Unknown help parameter: ${k}`, {path: `/${k}`});
  const {node, features, schema = false, doc = false, description = true} = p;
  if (typeof node !== 'string') throw new PappaiError('pappai.invalid_input', 'help requires a node', {path: '/node'});
  if (features !== undefined && !validFeatures(features)) throw new PappaiError('pappai.invalid_input', 'features is true, a name pattern or a list of them', {path: '/features'});
  for (const [k, v] of Object.entries({schema, doc, description})) if (typeof v !== 'boolean') throw new PappaiError('pappai.invalid_input', `${k} must be a boolean`, {path: `/${k}`});
  const virtual = node.endsWith('/+');
  const base = conn.ctx.tree.get(virtual ? node.slice(0, -2) : node);
  if (!base) return {};
  if (!mayHelp(conn, node)) return {};
  const entries = systemCatalog(base.type, virtual);
  if (!virtual && base.type === 'app') for (const [name, f] of Object.entries(conn.ctx.tree.app(base.id).contract)) entries.set(name, f as CatalogEntry);
  // provides: descendants of a listed entry by type; an entry with a listed ancestor is nested.
  const provides = new Map<string, Record<string, number>>();
  const nested = new Set<string>();
  for (const [name, entry] of entries) {
    for (let parent = name; parent.includes('.');) {
      parent = parent.slice(0, parent.lastIndexOf('.'));
      if (!entries.has(parent)) continue;
      nested.add(name);
      const counts = provides.get(parent) ?? {};
      counts[entry.type + 's'] = (counts[entry.type + 's'] ?? 0) + 1;
      provides.set(parent, counts);
    }
  }
  const result: Record<string, object> = Object.create(null);
  for (const [name, e] of entries) {
    if (features === undefined ? nested.has(name) : !matchesName(features as NameSelector, name)) continue;
    result[name] = {
      type: e.type, version: e.version ?? '1',
      ...(description && e.description !== undefined ? {description: e.description} : {}),
      ...(e.type === 'method' && e.readOnly ? {readOnly: true} : {}),
      ...(e.type === 'method' && e.streams ? {streams: e.streams} : {}),
      ...(e.type === 'method' && e.lease !== undefined ? {lease: e.lease} : {}),
      ...(provides.has(name) ? {provides: provides.get(name)} : {}),
      ...(schema && e.type !== 'document' && e.schema ? {schema: e.schema} : {}),
      ...(schema && e.type !== 'document' && e.hints ? {hints: e.hints} : {}),
      ...(doc && e.doc !== undefined ? {doc: e.doc} : {}),
    };
  }
  return result;
};

const ACTION_TYPES = new Set(['call', 'event', 'discover', 'help', 'checkPermissions', 'membership', 'lease', 'network', 'http', 'read', 'write']);

const checkPermissions: Op = (params, conn) => {
  const {action, mode = 'exact', as} = object(params);
  const a = action as Action;
  if (typeof a !== 'object' || a === null || !ACTION_TYPES.has((a as any).type)) throw new PappaiError('pappai.invalid_input', 'Unknown action type');
  const fileAction = (a as any).type === 'read' || (a as any).type === 'write';
  if (fileAction && !isAbsolutePath((a as any).path)) throw new PappaiError('pappai.invalid_input', 'A file action needs an absolute path');
  if (!fileAction && a.type !== 'network' && a.type !== 'http' && typeof (a as any).node !== 'string') throw new PappaiError('pappai.invalid_input', 'The action needs a node');
  if ((a.type === 'call' && typeof a.method !== 'string') || (a.type === 'event' && typeof a.event !== 'string')) throw new PappaiError('pappai.invalid_input', 'The action needs a name');
  if (mode !== 'exact' && mode !== 'withoutData') throw new PappaiError('pappai.invalid_input', 'mode is exact or withoutData');
  const snap = conn.ctx.tree.snapshot();
  let subject = conn.identity.nodeId, owner = conn.identity.owner;
  if (as !== undefined && as !== subject) {
    const denied = new PappaiError('pappai.permission_denied', 'Not allowed to check permissions of this node');
    if (typeof as !== 'string' || !snap.nodes.has(as)) throw denied;
    if (!mayCheck(snap, {id: subject, owner}, as, isReadOnly)) throw denied;
    subject = as;
    owner = false;
  }
  let decision;
  if (fileAction) {
    const fileMode = owner ? 'RW' : accessOf(computeKeys(snap).get(subject)!, (a as any).path).mode;
    decision = (a as any).type === 'read' ? (fileMode !== 'none' ? 'allowed' : 'denied') : (fileMode === 'RW' ? 'allowed' : 'denied');
  } else if (a.type === 'membership' && !owner) {
    // As for active memberships: every level of the structural path must accept the group.
    decision = acceptsMembership(snap, subject, (a as any).node, isReadOnly) ? 'allowed' : 'denied';
  } else if (a.type === 'call') decision = mayCall(conn.ctx, snap, {id: subject, owner}, a, mode === 'withoutData').decision;
  else decision = authorize(snap, subject, a, {owner, withoutData: mode === 'withoutData', isReadOnly});
  return mode === 'exact' ? {allowed: decision === 'allowed'} : {decision};
};

// as: the owner switches to any node once; a holder (or the owner) switches to a lease, after which the connection
// works through it and cannot switch again.
const as: Op = (params, conn) => {
  const {node, tag} = object(params);
  if (typeof node !== 'string' || !conn.ctx.tree.get(node)) throw new PappaiError('pappai.not_found', `No node ${node}`);
  if (conn.ctx.tree.get(node)!.type === 'lease') {
    const denied = new PappaiError('pappai.permission_denied', 'Not a holder of this lease');
    if (conn.identity.lease) throw new PappaiError('pappai.permission_denied', 'A connection through a lease cannot switch again');
    const row = conn.ctx.leases.get(node);
    if (!row) throw new PappaiError('pappai.not_found', `No node ${node}`);
    if (!conn.identity.owner && !row.holders.some(h => h.node === conn.identity.nodeId)) throw denied;
    conn.ctx.leases.check(node);
    conn.enterLease({id: node, lessor: row.lessor, holder: conn.identity.owner ? '~' : conn.identity.nodeId, ...(tag !== undefined ? {tag: validateTag(tag)} : {})});
    return me({}, conn);
  }
  if (tag !== undefined) throw new PappaiError('pappai.invalid_input', 'A tag applies to a lease', {path: '/tag'});
  if (!conn.identity.owner) throw new PappaiError('pappai.permission_denied', 'Only an owner connection can switch its identity, once');
  conn.ctx.users.check({nodeId: node, owner: false});
  conn.become(node);
  return me({}, conn);
};

// A name that the contract lacks: the caller learns no more than help would tell it.
function wrongName(conn: Connection, node: string, method: string): {near: string} | undefined {
  if (conn.ctx.tree.get(node)?.type !== 'app' || !mayHelp(conn, node)) return;
  const {contract} = conn.ctx.tree.app(node);
  if (Object.hasOwn(contract, method)) return;
  const near = Object.keys(contract).filter(name => (contract[name] as CatalogEntry).type === 'method' && name.endsWith('.' + method));
  return {near: near.length && near.length <= 3 ? `; did you mean ${near.join(' or ')}?` : ''};
}

const CALL_PARAMS = new Set(['node', 'method', 'input', 'version', 'streamKey', 'streams', 'terminal', 'lease', 'timeoutMs', 'restrictPermissions', 'transfers']);
const MAX_RESTRICTIONS = 16;
const call: Op = async (params, conn) => {
  const p = object(params);
  for (const k of Object.keys(p)) if (!CALL_PARAMS.has(k)) throw new PappaiError('pappai.invalid_input', `Unknown call parameter: ${k}`, {path: `/${k}`});
  const {node, method, input, streamKey, streams = [], lease: lend, terminal: wanted, version, timeoutMs, transfers: answers, restrictPermissions: restrict = []} = p;
  if (typeof node !== 'string' || typeof method !== 'string') throw new PappaiError('pappai.invalid_input', 'call requires string node and method');
  if (version !== undefined && typeof version !== 'string') throw new PappaiError('pappai.invalid_input', 'version is a string', {path: '/version'});
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && (timeoutMs as number) > 0 && (timeoutMs as number) < 2 ** 31)) throw new PappaiError('pappai.invalid_input', 'timeoutMs is a positive integer', {path: '/timeoutMs'});
  if (!Array.isArray(restrict) || restrict.length > MAX_RESTRICTIONS || !restrict.every(r => typeof r === 'string'))
    throw new PappaiError('pappai.invalid_input', `restrictPermissions lists at most ${MAX_RESTRICTIONS} node IDs`, {path: '/restrictPermissions'});
  if (restrict.length && lend !== undefined) throw new PappaiError('pappai.invalid_input', 'restrictPermissions cannot be combined with lease', {path: '/restrictPermissions'});
  const restrictedBy = !restrict.length ? [] : restrictions(conn.ctx, conn.ctx.tree.snapshot(), {id: conn.identity.nodeId, owner: conn.identity.owner}, restrict as string[], isReadOnly);
  if (method.startsWith('$.')) {
    if (lend !== undefined) throw leaseNotAccepted();
    // System methods answer at once, so timeoutMs has nothing to shorten.
    return callSystem(conn, node, method, input ?? {}, version, restrictedBy);
  }
  const data = input ?? {};
  // Permissions first, so that a caller without them learns nothing about the node (whether it exists, its type).
  try { requireCall(conn, {type: 'call', node, method, data}, restrictedBy); }
  catch (e) {
    const wrong = e instanceof PappaiError && e.code === 'pappai.permission_denied' ? wrongName(conn, node, method) : undefined;
    if (wrong) (e as PappaiError).message += `. It has no such method${wrong.near}`;
    throw e;
  }
  const target = conn.ctx.tree.get(node);
  const unknown = () => new PappaiError('pappai.not_found', `Unknown method ${method} on ${node}${wrongName(conn, node, method)?.near ?? ''}`);
  if (!target || target.type !== 'app' || !conn.ctx.apps) throw unknown();
  // An early answer before waiting for streams; apps.call checks again against the manifest the call runs with.
  const feature = conn.ctx.tree.snapshot().nodes.get(node)?.contract[method];
  if (!feature) throw unknown();
  if (version !== undefined && feature?.type === 'method' && (feature.version ?? '1') !== version) throw versionMismatch(method, version, String(feature.version ?? '1'));
  if (lend !== undefined && feature?.type === 'method' && feature.lease === undefined) throw leaseNotAccepted();
  if (!Array.isArray(streams) || !streams.every(c => c === 'stdin' || c === 'stdout' || c === 'terminal')) throw new PappaiError('pappai.invalid_input', 'streams lists stdin, stdout and terminal');
  const size = wanted === undefined ? undefined : terminalSize(wanted);
  if (!!size !== streams.includes('terminal')) throw new PappaiError('pappai.invalid_input', 'A terminal needs terminal: {rows, cols} and the terminal stream');
  if (answers !== undefined && typeof answers !== 'boolean') throw new PappaiError('pappai.invalid_input', 'transfers is true or false', {path: '/transfers'});
  if (answers && (!size || conn.identity.account === undefined)) throw new PappaiError('pappai.invalid_input', 'Only the panel answers transfers, for a call with a terminal', {path: '/transfers'});
  // A lease for this call: it lives with the call. Files alone need only the right to call; rpc, exec and
  // delegate (the target may add holders) need the lend permit.
  let lent: string | null = null;
  if (lend !== undefined) {
    const parent = conn.identity.lease && conn.ctx.leases.check(conn.identity.lease.id);
    if (parent && !conn.ctx.leases.mayLendFiles(conn.ctx.tree.snapshot(), parent.id, node)) throw new PappaiError('pappai.permission_denied', 'A lease for one call lends files only when it has `delegate`, and only to nodes that `delegate` selects');
    const lessor = parent?.lessor ?? conn.identity.nodeId;
    const kind = conn.ctx.tree.get(lessor)?.type;
    if (kind !== 'app' && kind !== 'user') throw new PappaiError('pappai.invalid_input', 'Only an app or a user can lend for a call');
    if (typeof lend !== 'object' || lend === null || Array.isArray(lend)) throw new PappaiError('pappai.invalid_input', 'lease is an object {files?, rpc?, exec?, delegate?}', {path: '/lease'});
    const spec = lend as Record<string, unknown>;
    for (const k of Object.keys(spec)) if (!['rpc', 'files', 'exec', 'delegate'].includes(k)) throw new PappaiError('pappai.invalid_input', `Unknown lease field: ${k}`, {path: `/lease/${k}`});
    const withRpc = (spec.rpc !== undefined && !(Array.isArray(spec.rpc) && spec.rpc.length === 0)) || (spec.exec !== undefined && spec.exec !== false && spec.exec !== null) ||
      (spec.delegate !== undefined && spec.delegate !== false);
    // Through a lease: files within that lease, and nothing else.
    if (parent && withRpc) throw new PappaiError('pappai.permission_denied', 'A connection through a lease lends only files');
    const lease = {name: `call ${method}`, to: [node], ...spec};
    if (withRpc) for (const need of lendNeeds(lessor, [node], lease))
      if (decideNeed(conn.ctx.tree.snapshot(), {id: lessor, owner: false}, need, isReadOnly) !== 'allowed') throw new PappaiError('pappai.permission_denied', need.message);
    lent = conn.ctx.leases.create(conn, lessor, lease, {ephemeral: true, parentLease: parent?.id}).id;
  }
  const requestId = conn.currentRequestId;
  const abort = new AbortController();
  conn.onCancel(requestId, () => abort.abort(new PappaiError('pappai.cancelled', 'The call was cancelled')));
  const released = conn.onClose(() => abort.abort(new PappaiError('pappai.cancelled', 'The connection closed')));
  // The caller's own limit. The method's one runs beside it, so this can only make the call shorter.
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => abort.abort(new PappaiError('pappai.timeout', 'The call took longer than the caller\'s timeoutMs')), timeoutMs as number);
  // Revoking a lease given to the call cancels it; revoking or narrowing the lease the request goes through (or the
  // lease given to it) closes its streams.
  const unregister: (() => void)[] = [];
  // Before the wait for the streams: the caller may send a new size at once.
  const control = terminalControl();
  if (size) resizers(conn).set(requestId, control.resize);
  // The panel answers transfers itself; a program in a terminal gives on the one it runs in.
  const transfers = answers ? terminalTransfers(conn.ctx, conn.identity, frame => conn.notify('terminal.transfer', {request: requestId, ...frame}), abort.signal)
    : conn.identity.terminal;
  if (answers) answerers(conn).set(requestId, transfers!);
  if (lent && size && transfers) unregister.push(lendTerminal(conn.ctx, lent, transfers));
  if (lent) unregister.push(conn.ctx.leases.register(lent, 'call', () => abort.abort(new PappaiError('pappai.lease_revoked', 'The lease was revoked'))));
  try {
  const sockets = streams.length
    ? await conn.ctx.streams.expect(streamKey as string, streamOwners(conn), streams as string[], conn.ctx.streamTimeoutMs ?? 10_000, abort.signal)
    : new Map();
  const through = conn.identity.lease?.id ?? lent;
  if (through) for (const s of sockets.values()) unregister.push(conn.ctx.leases.register(through, 'stream', () => s.destroy()));
  try {
    const lease = conn.identity.lease;
    const result = await conn.ctx.apps.call(node, method, data, {
      ...(size ? {terminal: {stream: sockets.get('terminal')!, size: control.size ?? size, control, transfers}} : {}), from: lease ? lease.lessor : conn.identity.nodeId, version, lease: lease?.id ?? null, holder: lease?.holder ?? null, lent, tag: lease?.tag ?? null, restrictedBy, signal: abort.signal,
      stdio: {stdin: sockets.get('stdin'), stdout: sockets.get('stdout')}});
    const out = sockets.get('stdout');
    if (out) await written(out);
    return result;
  } finally {
    for (const s of sockets.values()) s.destroy();
  }
  } finally {
    clearTimeout(timer);
    released();
    resizers(conn).delete(requestId);
    answerers(conn).delete(requestId);
    for (const u of unregister) u();
    if (lent) conn.ctx.leases.revoke(lent, 'callEnded');
  }
};

// Ends an output stream and waits until the client's socket has taken it all. The client may keep its side open until it has
// the answer, so the end of the connection would never come.
const written = (s: Socket) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, 2000), done = () => { clearTimeout(timer); resolve(); };
  s.once('close', done);
  s.end(done);
});

// Terminal sizes for the outstanding requests of a connection: resize({id, rows, cols}).
const RESIZERS = new WeakMap<object, Map<unknown, (size: {rows: number; cols: number}) => void>>();
const resizers = (conn: object) => { let m = RESIZERS.get(conn); if (!m) RESIZERS.set(conn, m = new Map()); return m; };
const resize: Op = (params, conn) => {
  const {id, ...size} = object(params);
  const fn = resizers(conn).get(id);
  if (!fn) throw new PappaiError('pappai.not_found', 'No terminal request with that ID');
  fn(terminalSize(size));
  return {};
};

// The panel's answers to the transfers of its calls: terminal.transfer.answer({request, …a frame of transfers.ts}).
const ANSWERERS = new WeakMap<object, Map<unknown, TerminalTransfers>>();
const answerers = (conn: object) => { let m = ANSWERERS.get(conn); if (!m) ANSWERERS.set(conn, m = new Map()); return m; };
const answerTransfer: Op = (params, conn) => {
  const {request, ...frame} = object(params);
  const terminal = answerers(conn).get(request);
  if (!terminal) throw new PappaiError('pappai.not_found', 'No terminal request with that ID');
  if (!terminal.frame(frame)) throw new PappaiError('pappai.invalid_input', 'The answer is transferFiles or transferCancel');
  return {};
};

// Streams of a request through a lease may come from the lease's sockets or the holder's own.
const streamOwners = (conn: Parameters<Op>[1]) => conn.identity.lease ? [conn.identity.nodeId, conn.identity.lease.holder] : [conn.identity.nodeId];

const STREAM_CHANNELS = new Set(['stdin', 'stdout', 'stderr', 'terminal']);

// run: a sandboxed process with the connection's identity. Streams are separate connections with a stream header;
// the reply comes when the process exits. Closing the connection stops the process.
const run: Op = async (params, conn) => {
  const {argv, cwd, env, rpc, forward, streamKey, streams = [], terminal: wanted} = object(params);
  // Read before the first await: the connection knows the request only while the operation starts.
  const requestId = conn.currentRequestId;
  if (!Array.isArray(streams) || !streams.every(c => typeof c === 'string' && STREAM_CHANNELS.has(c))) throw new PappaiError('pappai.invalid_input', 'streams lists stdin, stdout and stderr');
  if (env !== undefined && (typeof env !== 'object' || env === null || Array.isArray(env))) throw new PappaiError('pappai.invalid_input', 'env must be an object');
  if (forward !== undefined && (!Array.isArray(forward) || !forward.every(f => f && typeof f.src === 'string' && typeof f.dst === 'string' && (f.mode ?? 'ro') in {ro: 1, rw: 1} && (f.source === undefined || f.source === 'holder'))))
    throw new PappaiError('pappai.invalid_input', 'forward lists {src, dst, mode, source}; source is "holder" or absent');
  const forwards = (forward as Forward[] | undefined)?.map(f => ({src: f.src, dst: f.dst, mode: f.mode ?? 'ro', ...(f.source ? {source: f.source} : {})}));
  const size = wanted === undefined ? undefined : terminalSize(wanted);
  if (!!size !== streams.includes('terminal')) throw new PappaiError('pappai.invalid_input', 'A terminal needs terminal: {rows, cols} and the terminal stream');
  const abort = new AbortController();
  const released = conn.onClose(() => abort.abort());
  conn.onCancel(requestId, () => abort.abort());
  let sockets = new Map<string, Socket>();
  const lease = conn.identity.lease?.id;
  const unregister: (() => void)[] = [];
  // Before the wait for the streams: the caller may send a new size at once.
  const control = terminalControl();
  if (size) resizers(conn).set(requestId, control.resize);
  try {
    if (streams.length) sockets = await conn.ctx.streams.expect(streamKey as string, streamOwners(conn), streams as string[], conn.ctx.streamTimeoutMs ?? 10_000, abort.signal);
    // Revoking or narrowing the lease the request goes through closes its streams.
    if (lease) for (const s of sockets.values()) unregister.push(conn.ctx.leases.register(lease, 'stream', () => s.destroy()));
    if (size) {
      const term = sockets.get('terminal')!;
      return await launch(conn.ctx, conn.identity, terminalArgv(argv as string[], control.size ?? size), {cwd: cwd as string | undefined, cwdFallback: true,
        env: {TERM: 'xterm-256color', ...(env as Record<string, string> | undefined)}, rpc: rpc === true, forward: forwards, signal: abort.signal,
        stdio: {stdin: term, stdout: term}, trustedForward: [PTY_FORWARD], channel: control.channel, terminal: conn.identity.terminal});
    }
    const result = await launch(conn.ctx, conn.identity, argv as string[], {
      cwd: cwd as string | undefined, cwdFallback: true, env: env as Record<string, string> | undefined, rpc: rpc === true,
      forward: forwards,
      stdio: {stdin: sockets.get('stdin'), stdout: sockets.get('stdout'), stderr: sockets.get('stderr')}, signal: abort.signal,
    });
    await Promise.all(['stdout', 'stderr'].map(c => sockets.get(c)).filter((s): s is Socket => !!s).map(written));
    return result;
  } finally {
    released();
    resizers(conn).delete(requestId);
    for (const u of unregister) u();
    for (const s of sockets.values()) s.destroy();
  }
};

// Operations of a setup session, through its lease: secrets of the APP and submit({manifest}), which configures the
// APP and ends the session. On an APP's own sockets the APP's own secret operations take their place.
function setupLease(conn: Parameters<Op>[1]) {
  const row = conn.identity.lease ? conn.ctx.leases.get(conn.identity.lease.id) : undefined;
  if (!row?.setup) throw new PappaiError('pappai.permission_denied', 'Only an APP or its setup session manages its secrets');
  conn.ctx.leases.check(row.id);
  return row;
}
const setupOps: [string, Op][] = [
  ['secret.set', (params, conn) => {
    const row = setupLease(conn);
    const {key, value} = object(params);
    setSecret(conn.ctx.db, row.lessor, key as string, value as string | null);
    conn.ctx.bus.emit(row.lessor, '$.secrets.changed', {key});
    return {};
  }],
  ['secret.list', (_params, conn) => ({secrets: listSecrets(conn.ctx.db, setupLease(conn).lessor)})],
  ['submit', (params, conn) => {
    const row = setupLease(conn);
    const m = validateManifest(object(params).manifest);
    const before = conn.ctx.tree.app(row.lessor).status;
    const v = conn.ctx.tree.setManifest(row.lessor, m, contractOf(m));
    conn.ctx.bus.emit(row.lessor, '$.app.manifest.changed', {version: v});
    conn.ctx.bus.emit(row.lessor, '$.app.contract.changed', {});
    if (before === 'unconfigured') conn.ctx.bus.emit(row.lessor, '$.lifecycle.changed', {status: 'stopped'});
    conn.ctx.apps?.reconfigured(row.lessor);
    setImmediate(() => conn.ctx.leases.revoke(row.id, 'submitted'));
    return {version: v};
  }],
];

const cancel: Op = (params, conn) => {
  const {id} = object(params);
  if ((typeof id !== 'string' && typeof id !== 'number') || !conn.cancel(id)) throw new PappaiError('pappai.not_found', 'No outstanding request with that ID');
  return {};
};

// publish: an application event of the connection's identity, checked against its contract.
const publish: Op = (params, conn) => {
  const {event, data = {}, to, version} = object(params);
  if (typeof event !== 'string') throw new PappaiError('pappai.invalid_input', 'publish requires an event name');
  if (version !== undefined && typeof version !== 'string') throw new PappaiError('pappai.invalid_input', 'version is a string', {path: '/version'});
  // Through a lease the event is the lessor's, when the lease's own rules allow that event.
  const lease = conn.identity.lease;
  const snap = conn.ctx.tree.snapshot();
  const source = lease ? lease.lessor : conn.identity.nodeId;
  if (lease && levelOf(snap, lease.id, {type: 'event', node: source, event}, {isReadOnly}) !== 'allowed')
    throw new PappaiError('pappai.permission_denied', `The lease does not allow publishing ${event}`);
  const contract = snap.nodes.get(source)?.contract ?? {};
  const feature = contract[event] as {type?: string; version?: string; schema?: {data?: object}} | undefined;
  if (!feature || feature.type !== 'event') throw new PappaiError('pappai.invalid_input', `${event} is not an event in the contract`);
  if (version !== undefined && (feature.version ?? '1') !== version) throw versionMismatch(event, version, feature.version ?? '1');
  if (feature.schema?.data) {
    const fn = validatorFor(feature.schema.data);
    if (!fn(data)) throw new PappaiError('pappai.invalid_input', `The event data does not match the schema: ${fn.errors![0].message}`);
  }
  if (to !== undefined && validateSelector(to)) throw new PappaiError('pappai.invalid_input', 'to must be a selector');
  conn.ctx.bus.emit(source, event, data, undefined, to as never);
  return {};
};

const subscriptions: Record<string, Op> = {
  'subscriptions.add': (params, conn) => { conn.ctx.bus.add(conn, validateSubscriptions(object(params).subscriptions)); return {}; },
  'subscriptions.set': (params, conn) => { conn.ctx.bus.set(conn, validateSubscriptions(object(params).subscriptions)); return {}; },
  'subscriptions.delete': (params, conn) => {
    const ids = object(params).ids;
    if (!Array.isArray(ids) || !ids.every(i => typeof i === 'string')) throw new PappaiError('pappai.invalid_input', 'ids must be an array of strings');
    conn.ctx.bus.remove(conn, ids);
    return {};
  },
  'subscriptions.get': (_params, conn) => ({subscriptions: conn.ctx.bus.get(conn)}),
};

export const builtinOps = new Map<string, Op>([['me', me], ['discover', discover], ['help', help], ['checkPermissions', checkPermissions], ['as', as], ['call', call], ['cancel', cancel], ['publish', publish], ['run', run], ['resize', resize], ['terminal.transfer.answer', answerTransfer], ...transferOps,
  ...FILE_OPS.map(op => [`files.${op}`, ((params, conn) => fileOperation(conn, op, object(params))) as Op] as [string, Op]),
  ...([["plan", planBatch], ["start", startBatch], ["attach", attachBatch], ["cancel", cancelBatch]] as const).map(([n, f]) => [`files.batch.${n}`, ((params, conn) => f(conn, object(params))) as Op] as [string, Op]), ...Object.entries(subscriptions), ...ACCOUNT_OPS, ...setupOps]);

