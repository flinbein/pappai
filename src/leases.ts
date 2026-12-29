// Leases: LEASE nodes under an APP or USER lessor, their holders, state and lifecycle.
// A lease's rpc rules are the permissions of its node, so its structural path (LEASE → lessor → …) gives the
// intersection with the lessor's rights; its files are the open rules of its node over the keys the lessor opened.
import type { Connection, Context, Tag } from './connection.ts';
import { validateFiles, type FilesSettings, type Mode } from './files-format.ts';
import { covers, modeAt, rank } from './grants.ts';
import { computeKeys } from './keys.ts';
import { atField, PappaiError } from './protocol.ts';
import { validateRules, type Rules } from './rules.ts';
import { selects, validateSelector, type Selector } from './selectors.ts';
import type { Snapshot } from './tree.ts';

export type Exec = true | {network: false};
export type Delegate = boolean | number | Selector;
export type Holder = {node: string; depth: number};
export type LeaseRow = {id: string; lessor: string; holders: Holder[]; exec: Exec | null; delegate: Delegate; expires: number | null;
  bind: 'process' | 'app' | null; createdBy: string; clientHost: string | null; suspended: boolean; tmp: boolean; ephemeral: boolean; setup: boolean;
  tmpDir: string | null;    // the host /tmp of the process that created the lease, if it had its own
  parentLease: string | null};   // for a lease for one call: the lease through which it was made
// Where a /tmp path that a lease names lives: the host directory that is /tmp (null: the lessor's shared one), the
// highest access and the paths hidden below it.
export type TmpSource = {dir: string | null; mode: Mode; exclude: string[]};
// What works through a lease: connections through it, its processes, streams of requests through it, and calls
// that were given it by ID.
type Kind = 'connection' | 'process' | 'stream' | 'call';
const NARROWED: Kind[] = ['process', 'stream'];
const SUSPENDED: Kind[] = ['connection', 'process', 'stream'];

const invalid = (message: string, path?: string) => new PappaiError('pappai.invalid_input', message, path ? {path} : undefined);
const denied = (message: string) => new PappaiError('pappai.permission_denied', message);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateExec(value: unknown): Exec | null {
  if (value === undefined || value === null || value === false) return null;
  if (value === true) return true;
  if (isObject(value) && Object.keys(value).length === 1 && value.network === false) return {network: false};
  throw invalid('exec is true, false or {"network": false}', '/exec');
}

export function validateDelegate(value: unknown): Delegate {
  if (value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (Number.isInteger(value) && (value as number) >= 0) return value as number;
  if (!validateSelector(value)) return value as Selector;
  throw invalid('delegate is a boolean, a depth or a selector', '/delegate');
}

export function parseExpires(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(t)) throw invalid('expires is an ISO time', '/expires');
  return t;
}

// A holder's mark on its connection: up to 8 short strings.
export function validateTag(value: unknown): Tag {
  const entries = isObject(value) ? Object.entries(value) : [];
  if (!entries.length || entries.length > 8 || !entries.every(([k, v]) => /^[a-z][a-z0-9_-]{0,31}$/.test(k) && typeof v === 'string' && !v.includes('\0') && Buffer.byteLength(v) <= 256))
    throw invalid('tag is an object of 1-8 strings of at most 256 bytes; names are lowercase letters, digits, - and _', '/tag');
  return value as Tag;
}

// The rank of exec, for deciding whether a change narrows it: none < without network < with network.
const execRank = (e: Exec | null) => e === null ? 0 : e === true ? 2 : 1;

export class LeasesRuntime {
  readonly ctx: Context;
  #open = new Map<string, Set<{kind: Kind; close: () => void}>>();
  #lessorsDown = new Set<string>();
  #timer: NodeJS.Timeout;

  constructor(ctx: Context) {
    this.ctx = ctx;
    ctx.bus.listen((from, name, data) => { if (name === '$.lifecycle.changed') this.#lessorChanged(from, (data as {status: string}).status); });
    this.#timer = setInterval(() => this.#expire(), 250);
    this.#timer.unref();
    // Leases bound to a call or a process cannot outlive the controller that tracked them.
    for (const r of ctx.db.prepare("SELECT node_id, ephemeral FROM leases WHERE ephemeral = 1 OR bind = 'process'").all() as {node_id: string; ephemeral: number}[])
      this.revoke(r.node_id, r.ephemeral ? 'callEnded' : 'processExited');
    // An APP caught stopping by a restart has stopped: its bind: "app" leases go. Every other lessor that is down now
    // is remembered as down, so that its next event is not taken for a stop.
    for (const r of ctx.db.prepare("SELECT l.node_id, l.bind, n.parent_id AS lessor FROM leases l JOIN nodes n ON n.id = l.node_id").all() as {node_id: string; bind: string | null; lessor: string}[]) {
      if (r.bind === 'app' && this.ctx.tree.app(r.lessor).status === 'stopping') this.revoke(r.node_id, 'lessorStopped');
      else if (this.#isDown(r.lessor)) this.#lessorsDown.add(r.lessor);
    }
  }

  // A lessor lends nothing while it is down: an APP or a USER that is not running.
  #isDown(lessor: string): boolean {
    const type = this.ctx.tree.get(lessor)?.type;
    if (type === 'user') return this.ctx.users.status(lessor).status !== 'running';
    return type === 'app' && this.ctx.tree.app(lessor).status !== 'running';
  }

  close(): void { clearInterval(this.#timer); }

  get(id: string): LeaseRow | undefined {
    const r = this.ctx.db.prepare('SELECT l.*, n.parent_id FROM leases l JOIN nodes n ON n.id = l.node_id WHERE l.node_id = ?').get(id) as any;
    if (!r) return undefined;
    return {id, lessor: r.parent_id, holders: JSON.parse(r.holders), exec: JSON.parse(r.exec), delegate: JSON.parse(r.delegate), expires: r.expires,
      bind: r.bind, createdBy: r.created_by, clientHost: r.client_host, suspended: !!r.suspended, tmp: !!r.tmp, ephemeral: !!r.ephemeral, setup: !!r.setup, tmpDir: r.tmp_dir ?? null, parentLease: r.parent_lease ?? null};
  }

  // The source of a /tmp path (or of the whole '/tmp') of a lease; undefined when the lease has no right to it. A lease
  // made through another one has the /tmp paths which that lease names and, when a process of that lease made it, the
  // rest of the process's own /tmp.
  tmpSource(row: LeaseRow, path: string): TmpSource | undefined {
    const parent = row.parentLease ? this.get(row.parentLease) : undefined;
    if (!row.parentLease) return {dir: row.tmpDir, mode: 'RW', exclude: []};
    if (!parent) return undefined;
    if (parent.tmp) return {dir: parent.tmpDir, mode: 'RW', exclude: []};
    const named = Object.values(this.ctx.tree.files(parent.id).files.keys ?? {})
      .filter(k => k.origin === undefined && k.path.startsWith('/tmp/') && covers(k.path, path)).sort((a, b) => b.path.length - a.path.length)[0];
    if (named) {
      const hidden = (named.exclude ?? []).map(x => named.path + x);
      if (hidden.some(x => covers(x, path))) return undefined;
      return {dir: parent.tmpDir, mode: named.access, exclude: hidden.filter(x => covers(path, x)).map(x => x.slice(path.length))};
    }
    return row.tmpDir ? {dir: row.tmpDir, mode: 'RW', exclude: []} : undefined;
  }

  #children(id: string): string[] {
    return (this.ctx.db.prepare('SELECT node_id FROM leases WHERE parent_lease = ?').all(id) as {node_id: string}[]).map(r => r.node_id);
  }

  ofLessor(lessor: string): LeaseRow[] {
    return (this.ctx.db.prepare("SELECT n.id FROM nodes n WHERE n.parent_id = ? AND n.type = 'lease'").all(lessor) as {id: string}[]).map(r => this.get(r.id)!).filter(Boolean);
  }

  isHolder(id: string, node: string): boolean { return !!this.get(id)?.holders.some(h => h.node === node); }

  view(row: LeaseRow) {
    return {to: row.holders.map(h => h.node), exec: row.exec, delegate: row.delegate, expires: row.expires === null ? null : new Date(row.expires).toISOString(),
      bind: row.bind, createdBy: row.createdBy, clientHost: row.clientHost, suspended: row.suspended, tmp: row.tmp};
  }

  // Throws unless actions through the lease may run now.
  check(id: string): LeaseRow {
    const row = this.get(id);
    if (!row) throw new PappaiError('pappai.lease_revoked', 'The lease was revoked');
    // The expiry timer runs every 250 ms; an expired lease is refused at once, not when the timer comes.
    if (row.expires !== null && row.expires <= Date.now()) {
      this.revoke(id, 'expired');
      throw new PappaiError('pappai.lease_revoked', 'The lease expired');
    }
    if (row.suspended) throw new PappaiError('pappai.lease_suspended', 'The lease is suspended');
    const lessor = this.ctx.tree.get(row.lessor);
    // A setup lease works while its APP is unconfigured or stopped: configuring it is the point.
    if (lessor?.type === 'app' && !row.setup && this.ctx.tree.app(row.lessor).status !== 'running') throw new PappaiError('pappai.lease_suspended', 'The lessor is not running');
    // A stopped USER lends nothing until it starts; one of a deleted account stays in error.
    if (lessor?.type === 'user') {
      const s = this.ctx.users.status(row.lessor).status;
      if (s === 'stopped') throw new PappaiError('pappai.lease_suspended', 'The lessor is stopped');
      if (s === 'error') throw new PappaiError('pappai.lease_suspended', 'The lessor is unavailable');
    }
    if (row.parentLease) this.check(row.parentLease);
    return row;
  }

  // What works through a lease: closed when it is revoked (everything), suspended (all but calls given it by ID) or
  // narrowed (processes and streams).
  register(id: string, kind: Kind, close: () => void): () => void {
    let set = this.#open.get(id);
    if (!set) this.#open.set(id, set = new Set());
    const entry = {kind, close};
    set.add(entry);
    return () => { set!.delete(entry); };
  }

  // Leases made through this one follow it.
  #closeAll(id: string, kinds: Kind[] = ['connection', 'process', 'stream', 'call']) {
    for (const child of this.#children(id)) this.#closeAll(child, kinds);
    for (const e of [...this.#open.get(id) ?? []]) if (kinds.includes(e.kind)) { this.#open.get(id)!.delete(e); try { e.close(); } catch { /* already closed */ } }
  }

  // System events of a lease go to its holders without a subscription: to their own connections and to the persistent
  // handlers of a holder APP.
  #notify(row: LeaseRow, name: string, data: object) {
    if (row.ephemeral) return;
    for (const h of row.holders) this.ctx.bus.direct(h.node, row.id, name, {lease: row.id, ...data});
  }

  // $.new.lease on LESSOR/+. Who may lend to whom is decided before (src/access.ts).
  // opts.ephemeral: a lease for the duration of one call, hidden from the tree.
  // opts.parentLease: the lease through which it is made (files only); it bounds what is lent.
  create(conn: Connection, lessor: string, input: any, opts: {ephemeral?: boolean; parentLease?: string} = {}): {id: string} {
    const lessorNode = this.ctx.tree.get(lessor)!;
    const rpc: Rules = input.rpc === undefined ? [] : input.rpc === true ? null : atField('rpc', () => validateRules(input.rpc));
    const tmp = input.files === true;
    const files: FilesSettings = input.files === undefined ? {open: []} : tmp ? {open: [{action: 'open'}]} : atField('files', () => validateFiles(input.files, {lease: true}));
    const exec = validateExec(input.exec);
    if (exec && input.files === undefined) throw invalid('exec requires files', '/exec');
    const delegate = validateDelegate(input.delegate);
    const expires = parseExpires(input.expires);
    const bind = input.bind ?? null;
    if (bind === 'process' && !conn.identity.process) throw invalid('bind: "process" needs a request from a process socket', '/bind');
    if (bind === 'app' && lessorNode.type !== 'app') throw invalid('bind: "app" needs an APP lessor', '/bind');
    const snap = this.ctx.tree.snapshot();
    const to = [...new Set(input.to as string[])];
    for (const h of to) {
      const n = snap.nodes.get(h);
      if (!n) throw new PappaiError('pappai.not_found', `No node ${h}`);
      if (n.type !== 'app' && n.type !== 'user') throw invalid('Holders are apps and users', '/to');
    }
    // A lease made by one of the lessor's processes lends that process's /tmp (a call's private /tmp with its tempFiles),
    // not the lessor's shared one. Through a lease only a process of that lease has a /tmp here (see enterLease).
    const tmpDir = opts.parentLease || conn.identity.nodeId === lessor ? conn.identity.process?.tmp ?? null : null;
    if (this.#isDown(lessor)) this.#lessorsDown.add(lessor);
    const node = this.ctx.tree.create(lessor, 'lease', {name: input.name, icon: input.icon, description: input.description, permissions: rpc, files});
    this.ctx.db.prepare('INSERT INTO leases (node_id, holders, exec, delegate, expires, bind, created_by, tmp, ephemeral, tmp_dir, parent_lease) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(node.id, JSON.stringify(to.map(n => ({node: n, depth: 0}))), JSON.stringify(exec), JSON.stringify(delegate), expires, bind,
        conn.identity.owner ? '~' : conn.identity.nodeId, tmp ? 1 : 0, opts.ephemeral ? 1 : 0, tmpDir, opts.parentLease ?? null);
    if (opts.parentLease) try { this.#checkWithinParent(node.id); } catch (e) { this.ctx.tree.remove(node.id); throw e; }
    if (bind === 'process') conn.identity.process!.onExit(() => this.revoke(node.id, 'processExited'));
    if (!opts.ephemeral) this.ctx.bus.emit(node.id, '$.node.created', {parentId: lessor});
    this.#notify(this.get(node.id)!, 'pappai.lease.added', {});
    return {id: node.id};
  }

  // Refuses named paths that the parent lease does not give, so that the caller learns it before the call runs. Later
  // narrowing of the parent needs no check here: the keys and /tmp sources are computed from it at every use.
  #checkWithinParent(id: string) {
    const row = this.get(id)!;
    if (row.tmp && !this.tmpSource(row, '/tmp')) throw denied('The lease does not give the whole /tmp');
    const keys = this.ctx.tree.files(id).files.keys ?? {};
    const own = computeKeys(this.ctx.tree.snapshot()).get(id)!.own;
    for (const [name, def] of Object.entries(keys)) {
      const inTmp = def.origin === undefined && def.path.startsWith('/tmp/');
      const key = own[name];
      const mode = inTmp ? this.tmpSource(row, def.path)?.mode ?? 'none' : key.error || key.root === null ? 'none' : modeAt(key.grants, key.root).mode;
      if (mode === 'none') throw denied(`No access to ${key.root ?? def.path}`);
      if (rank[mode] < rank[def.access]) throw denied(`The lease gives only read access to ${key.root ?? def.path}`);
    }
  }

  // $.app.setup: a lease of the APP's files and /tmp for its configurator, with secret writes and submit. It lives as
  // long as the connection that opened the session, or until submit.
  createSetup(conn: Connection, app: string): {lease: string} {
    const caller = conn.identity.owner ? null : conn.identity.nodeId;
    const kind = caller ? this.ctx.tree.get(caller)?.type : undefined;
    const node = this.ctx.tree.create(app, 'lease', {name: 'setup', permissions: [], files: {open: [{action: 'open'}]}});
    this.ctx.db.prepare('INSERT INTO leases (node_id, holders, exec, delegate, created_by, tmp, setup) VALUES (?, ?, ?, ?, ?, 1, 1)')
      .run(node.id, JSON.stringify(caller && (kind === 'app' || kind === 'user') ? [{node: caller, depth: 0}] : []), 'null', 'false', caller ?? '~');
    this.ctx.bus.emit(node.id, '$.node.created', {parentId: app});
    conn.onClose(() => this.revoke(node.id, 'sessionEnded'));
    return {lease: node.id};
  }

  // Whether delegate lets this holder add the node (its own lend permit is a separate need of the method).
  mayAddHolder(snap: Snapshot, id: string, holder: string, node: string): boolean {
    const row = this.get(id)!;
    const adder = row.holders.find(h => h.node === holder);
    const d = row.delegate;
    return !!adder && (d === true || (typeof d === 'number' ? adder.depth < d : d !== false && selects(snap, d as Selector, row.lessor, node)));
  }

  // Whether what works through a lease may lend its files to the node for one call. A lease for one call says so with
  // delegate. The depth of the holder does not count: the files come back with the call, the lease itself goes nowhere.
  mayLendFiles(snap: Snapshot, id: string, node: string): boolean {
    const {ephemeral, delegate: d, lessor} = this.get(id)!;
    return !ephemeral || d === true || (typeof d === 'number' ? d > 0 : d !== false && selects(snap, d as Selector, lessor, node));
  }

  // $.lease.holders.add.
  addHolder(conn: Connection, id: string, node: string) {
    const row = this.get(id)!;
    const snap = this.ctx.tree.snapshot();
    const n = snap.nodes.get(node);
    if (!n) throw new PappaiError('pappai.not_found', `No node ${node}`);
    if (n.type !== 'app' && n.type !== 'user') throw invalid('Holders are apps and users', '/node');
    const depth = conn.identity.owner ? 0 : row.holders.find(h => h.node === conn.identity.nodeId)!.depth + 1;
    if (row.holders.some(h => h.node === node)) return {};
    const holders = [...row.holders, {node, depth}];
    this.ctx.db.prepare('UPDATE leases SET holders = ? WHERE node_id = ?').run(JSON.stringify(holders), id);
    this.ctx.bus.emit(id, '$.lease.changed', {});
    this.ctx.bus.direct(node, id, 'pappai.lease.added', {lease: id});
    return {};
  }

  // The lease in the shape of $.new.lease input, for lend permits given as JSON Schema.
  object(id: string) {
    const row = this.get(id)!;
    const node = this.ctx.tree.get(row.id)!;
    const files = this.ctx.tree.files(row.id).files;
    const rules = this.ctx.tree.permissions(row.id).permissions;
    return {name: node.name, to: row.holders.map(h => h.node), rpc: rules === null ? true : rules, files: row.tmp ? true : files,
      exec: row.exec ?? false, delegate: row.delegate, expires: row.expires === null ? null : new Date(row.expires).toISOString(), ...(row.bind ? {bind: row.bind} : {})};
  }

  // $.lease.set: exec, delegate, expires. Narrowing exec closes the lease's processes.
  set(id: string, input: {exec?: unknown; delegate?: unknown; expires?: unknown}) {
    const row = this.get(id)!;
    const exec = 'exec' in input ? validateExec(input.exec) : row.exec;
    const files = this.ctx.tree.files(id).files;
    if (exec && !row.exec && !row.tmp && !files.open.length && !Object.keys(files.keys ?? {}).length) throw invalid('exec requires files', '/exec');
    const delegate = 'delegate' in input ? validateDelegate(input.delegate) : row.delegate;
    const expires = 'expires' in input ? parseExpires(input.expires) : row.expires;
    this.ctx.db.prepare('UPDATE leases SET exec = ?, delegate = ?, expires = ? WHERE node_id = ?').run(JSON.stringify(exec), JSON.stringify(delegate), expires, id);
    if (execRank(exec) < execRank(row.exec)) this.#closeAll(id, NARROWED);
    this.ctx.bus.emit(id, '$.lease.changed', {});
    return {};
  }

  // A holder may only bring the expiry earlier.
  holderMaySet(id: string, input: unknown): boolean {
    const row = this.get(id)!;
    if (!isObject(input)) return false;
    const keys = Object.keys(input);
    if (keys.length !== 1 || keys[0] !== 'expires') return false;
    let next: number | null;
    try { next = parseExpires(input.expires); } catch { return false; }
    return next !== null && (row.expires === null || next <= row.expires);
  }

  // $.files.set on a lease replaces what it lends; true lends every key and the whole /tmp again.
  filesChanged(id: string, wholeTmp: boolean) {
    this.ctx.db.prepare('UPDATE leases SET tmp = ? WHERE node_id = ?').run(wholeTmp ? 1 : 0, id);
    this.#closeAll(id, NARROWED);
  }

  status(id: string) {
    const row = this.get(id)!;
    try { this.check(id); return {status: 'running'}; } catch { return {status: row.suspended ? 'stopped' : 'suspended'}; }
  }

  suspend(id: string) {
    const row = this.get(id)!;
    if (row.suspended) return {status: 'stopped'};
    this.ctx.db.prepare('UPDATE leases SET suspended = 1 WHERE node_id = ?').run(id);
    this.#closeAll(id, SUSPENDED);
    this.#notify(row, 'pappai.lease.suspended', {reason: 'suspended'});
    this.ctx.bus.emit(id, '$.lifecycle.changed', {status: 'stopped'});
    return {status: 'stopped'};
  }

  resume(id: string) {
    const row = this.get(id)!;
    if (!row.suspended) return {status: 'running'};
    this.ctx.db.prepare('UPDATE leases SET suspended = 0 WHERE node_id = ?').run(id);
    this.#notify(row, 'pappai.lease.resumed', {});
    this.ctx.bus.emit(id, '$.lifecycle.changed', {status: 'running'});
    return {status: 'running'};
  }

  #lessorChanged(lessor: string, status: string) {
    const leases = this.ofLessor(lessor);
    // Only lessors with leases are remembered; one whose last lease went is forgotten (see #forget).
    if (!leases.length) { this.#lessorsDown.delete(lessor); return; }
    if (status === 'running') {
      if (!this.#lessorsDown.delete(lessor)) return;
      for (const row of leases) if (!row.suspended) this.#notify(row, 'pappai.lease.resumed', {});
      return;
    }
    if (this.#lessorsDown.has(lessor)) return;
    this.#lessorsDown.add(lessor);
    for (const row of leases) {
      // A setup lease works while its APP is down (see check): its first manifest moving the APP from unconfigured to
      // stopped must not end the session that submitted it.
      if (row.setup) continue;
      if (row.bind === 'app') { this.revoke(row.id, 'lessorStopped'); continue; }
      this.#closeAll(row.id, SUSPENDED);
      if (!row.suspended) this.#notify(row, 'pappai.lease.suspended', {reason: 'lessorStopped'});
    }
  }

  #expire() {
    const due = this.ctx.db.prepare('SELECT node_id FROM leases WHERE expires IS NOT NULL AND expires <= ?').all(Date.now()) as {node_id: string}[];
    for (const r of due) this.revoke(r.node_id, 'expired');
  }

  // Leases in a subtree that is about to be deleted, so that their holders can be told afterwards.
  inSubtree(ids: string[]): LeaseRow[] {
    return ids.map(id => this.get(id)).filter((r): r is LeaseRow => !!r);
  }

  // After a deletion: close what worked through the leases and tell their holders why.
  removed(rows: LeaseRow[], deletedRoot: string, by?: string) {
    for (const row of rows) {
      for (const child of this.#children(row.id)) this.revoke(child, 'parentRevoked');
      this.#closeAll(row.id);
      this.#open.delete(row.id);
      this.#notify(row, 'pappai.lease.revoked', row.id === deletedRoot ? {reason: 'revoked', ...(by ? {by} : {})} : {reason: 'lessorDeleted'});
      this.#forget(row.lessor);
    }
  }

  #forget(lessor: string) {
    if (!this.ofLessor(lessor).length) this.#lessorsDown.delete(lessor);
  }

  revoke(id: string, reason: string) {
    const row = this.get(id);
    if (!row) return;
    for (const child of this.#children(id)) this.revoke(child, 'parentRevoked');
    const before = this.ctx.tree.snapshot();
    this.ctx.tree.remove(id);
    if (!row.ephemeral) this.ctx.bus.emit(id, '$.node.deleted', {}, before);
    this.#closeAll(id);
    this.#open.delete(id);
    this.#notify(row, 'pappai.lease.revoked', {reason});
    this.#forget(row.lessor);
  }

  // For tests: how many lessors are remembered as down.
  get lessorsDown(): number { return this.#lessorsDown.size; }
}
