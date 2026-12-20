// Leases: LEASE nodes under an APP or USER lessor, their holders, state and lifecycle.
// A lease's rpc rules are the permissions of its node, so its structural path (LEASE → lessor → …) gives the
// intersection with the lessor's rights; its files are the open rules of its node over the keys the lessor opened.
import { authorize } from './authorize.ts';
import type { Connection, Context } from './connection.ts';
import { validateFiles, type FilesSettings } from './files-format.ts';
import { atField, PappaiError } from './protocol.ts';
import { validateRules, type Rules } from './rules.ts';
import { selects, validateSelector, type Selector } from './selectors.ts';

export type Exec = true | {network: false};
export type Delegate = boolean | number | Selector;
export type Holder = {node: string; depth: number};
export type LeaseRow = {id: string; lessor: string; holders: Holder[]; exec: Exec | null; delegate: Delegate; expires: number | null;
  bind: 'process' | 'app' | null; createdBy: string; clientHost: string | null; suspended: boolean; tmp: boolean; ephemeral: boolean; setup: boolean};
type Kind = 'connection' | 'process';

const invalid = (message: string, path?: string) => new PappaiError('pappai.invalid_input', message, path ? {path} : undefined);
const denied = (message: string) => new PappaiError('pappai.permission_denied', message);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const noReadOnly = () => false;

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
  }

  close(): void { clearInterval(this.#timer); }

  get(id: string): LeaseRow | undefined {
    const r = this.ctx.db.prepare('SELECT l.*, n.parent_id FROM leases l JOIN nodes n ON n.id = l.node_id WHERE l.node_id = ?').get(id) as any;
    if (!r) return undefined;
    return {id, lessor: r.parent_id, holders: JSON.parse(r.holders), exec: JSON.parse(r.exec), delegate: JSON.parse(r.delegate), expires: r.expires,
      bind: r.bind, createdBy: r.created_by, clientHost: r.client_host, suspended: !!r.suspended, tmp: !!r.tmp, ephemeral: !!r.ephemeral, setup: !!r.setup};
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
    if (row.suspended) throw new PappaiError('pappai.lease_suspended', 'The lease is suspended');
    const lessor = this.ctx.tree.get(row.lessor);
    // A setup lease works while its APP is unconfigured or stopped: configuring it is the point.
    if (lessor?.type === 'app' && !row.setup && this.ctx.tree.app(row.lessor).status !== 'running') throw new PappaiError('pappai.lease_suspended', 'The lessor is not running');
    // A USER of a deleted account stays in error and lends nothing.
    if (lessor?.type === 'user' && this.ctx.tree.app(row.lessor).status === 'error') throw new PappaiError('pappai.lease_suspended', 'The lessor is unavailable');
    return row;
  }

  // Connections and processes working through a lease, closed when it is suspended, revoked or narrowed.
  register(id: string, kind: Kind, close: () => void): () => void {
    let set = this.#open.get(id);
    if (!set) this.#open.set(id, set = new Set());
    const entry = {kind, close};
    set.add(entry);
    return () => { set!.delete(entry); };
  }

  #closeAll(id: string, kinds: Kind[] = ['connection', 'process']) {
    for (const e of [...this.#open.get(id) ?? []]) if (kinds.includes(e.kind)) { this.#open.get(id)!.delete(e); try { e.close(); } catch { /* already closed */ } }
  }

  // System events of a lease go to its holders without a subscription: to their own connections and to the persistent
  // handlers of a holder APP.
  #notify(row: LeaseRow, name: string, data: object) {
    if (row.ephemeral) return;
    for (const h of row.holders) this.ctx.bus.direct(h.node, row.id, name, {lease: row.id, ...data});
  }

  // $.new.lease on LESSOR/+.
  // opts.ephemeral: a lease for the duration of one call, hidden from the tree; with files only it needs no lend permit.
  create(conn: Connection, lessor: string, input: any, opts: {ephemeral?: boolean; noPermit?: boolean} = {}): {id: string} {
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
      // Lending to oneself (a saved sandbox profile, an MCP client of one's own) needs no permit.
      if (!conn.identity.owner && !opts.noPermit && h !== lessor && authorize(snap, lessor, {type: 'lease', node: h, data: input}, {isReadOnly: noReadOnly}) !== 'allowed')
        throw denied(`The lessor may not lend to ${h}`);
    }
    const node = this.ctx.tree.create(lessor, 'lease', {name: input.name, icon: input.icon, description: input.description, permissions: rpc, files});
    this.ctx.db.prepare('INSERT INTO leases (node_id, holders, exec, delegate, expires, bind, created_by, tmp, ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(node.id, JSON.stringify(to.map(n => ({node: n, depth: 0}))), JSON.stringify(exec), JSON.stringify(delegate), expires, bind,
        conn.identity.owner ? '~' : conn.identity.nodeId, tmp ? 1 : 0, opts.ephemeral ? 1 : 0);
    if (bind === 'process') conn.identity.process!.onExit(() => this.revoke(node.id, 'processExited'));
    if (!opts.ephemeral) this.ctx.bus.emit(node.id, '$.node.created', {parentId: lessor});
    this.#notify(this.get(node.id)!, 'pappai.lease.added', {});
    return {id: node.id};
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

  // $.lease.holders.add: a holder, from its own connection, within delegate and its own lend permit.
  addHolder(conn: Connection, id: string, node: string) {
    const row = this.get(id)!;
    const snap = this.ctx.tree.snapshot();
    const n = snap.nodes.get(node);
    if (!n) throw new PappaiError('pappai.not_found', `No node ${node}`);
    if (n.type !== 'app' && n.type !== 'user') throw invalid('Holders are apps and users', '/node');
    let depth = 0;
    if (!conn.identity.owner) {
      const adder = row.holders.find(h => h.node === conn.identity.nodeId);
      const d = row.delegate;
      const allowed = !!adder && (d === true || (typeof d === 'number' ? adder.depth < d : d !== false && selects(snap, d as Selector, row.lessor, node)));
      if (!allowed) throw denied('The lease does not let you add holders');
      if (authorize(snap, conn.identity.nodeId, {type: 'lease', node}, {isReadOnly: noReadOnly}) !== 'allowed') throw denied(`You may not lend to ${node}`);
      depth = adder!.depth + 1;
    }
    if (row.holders.some(h => h.node === node)) return {};
    const holders = [...row.holders, {node, depth}];
    this.ctx.db.prepare('UPDATE leases SET holders = ? WHERE node_id = ?').run(JSON.stringify(holders), id);
    this.ctx.bus.emit(id, '$.lease.changed', {});
    this.ctx.bus.direct(node, id, 'pappai.lease.added', {lease: id});
    return {};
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
    if (execRank(exec) < execRank(row.exec)) this.#closeAll(id, ['process']);
    this.ctx.bus.emit(id, '$.lease.changed', {});
    return {};
  }

  // A holder may only bring the expiry earlier.
  holderMaySet(id: string, input: Record<string, unknown>): boolean {
    const row = this.get(id)!;
    const keys = Object.keys(input);
    if (keys.length !== 1 || keys[0] !== 'expires') return false;
    const next = parseExpires(input.expires);
    return next !== null && (row.expires === null || next <= row.expires);
  }

  // $.files.set on a lease replaces what it lends; true lends every key and the whole /tmp again.
  filesChanged(id: string, wholeTmp: boolean) {
    this.ctx.db.prepare('UPDATE leases SET tmp = ? WHERE node_id = ?').run(wholeTmp ? 1 : 0, id);
    this.#closeAll(id, ['process']);
  }

  status(id: string) {
    const row = this.get(id)!;
    try { this.check(id); return {status: 'running'}; } catch { return {status: row.suspended ? 'stopped' : 'suspended'}; }
  }

  suspend(id: string) {
    const row = this.get(id)!;
    if (row.suspended) return {status: 'stopped'};
    this.ctx.db.prepare('UPDATE leases SET suspended = 1 WHERE node_id = ?').run(id);
    this.#closeAll(id);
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
    if (!leases.length && status !== 'running') { this.#lessorsDown.add(lessor); return; }
    if (status === 'running') {
      if (!this.#lessorsDown.delete(lessor)) return;
      for (const row of leases) if (!row.suspended) this.#notify(row, 'pappai.lease.resumed', {});
      return;
    }
    if (this.#lessorsDown.has(lessor)) return;
    this.#lessorsDown.add(lessor);
    for (const row of leases) {
      if (row.bind === 'app') { this.revoke(row.id, 'lessorStopped'); continue; }
      this.#closeAll(row.id);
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
      this.#closeAll(row.id);
      this.#open.delete(row.id);
      this.#notify(row, 'pappai.lease.revoked', row.id === deletedRoot ? {reason: 'revoked', ...(by ? {by} : {})} : {reason: 'lessorDeleted'});
    }
  }

  revoke(id: string, reason: string) {
    const row = this.get(id);
    if (!row) return;
    const before = this.ctx.tree.snapshot();
    this.ctx.tree.remove(id);
    if (!row.ephemeral) this.ctx.bus.emit(id, '$.node.deleted', {}, before);
    this.#closeAll(id);
    this.#open.delete(id);
    this.#notify(row, 'pappai.lease.revoked', {reason});
  }
}
