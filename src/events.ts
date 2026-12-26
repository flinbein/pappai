// Event delivery to connection subscriptions.
import { authorize } from './authorize.ts';
import type { Connection } from './connection.ts';
import { PappaiError } from './protocol.ts';
import { matchesEvent, validateNames, type NameSelector } from './rules.ts';
import { selects, validateSelector, type Selector } from './selectors.ts';
import type { Snapshot, Tree } from './tree.ts';

export type Subscription = {id: string; node?: Selector; events?: NameSelector};

const invalid = (message: string) => new PappaiError('pappai.invalid_input', message);

export function validateSubscriptions(value: unknown): Subscription[] {
  if (!Array.isArray(value)) throw invalid('subscriptions must be an array');
  const ids = new Set<string>();
  return value.map(s => {
    if (typeof s !== 'object' || s === null || typeof s.id !== 'string' || !s.id) throw invalid('A subscription needs a string id');
    for (const key of Object.keys(s)) if (!['id', 'node', 'events'].includes(key)) throw invalid(`Unknown subscription field: ${key}`);
    if ('node' in s) { const err = validateSelector(s.node); if (err) throw invalid(err); }
    if ('events' in s) validateNames(s.events, '/events');
    if (ids.has(s.id)) throw invalid(`Duplicate subscription id: ${s.id}`);
    ids.add(s.id);
    return s as Subscription;
  });
}

export class EventBus {
  #tree: Tree;
  #subs = new Map<Connection, Subscription[]>();
  #listeners: ((from: string, name: string, data: unknown, snap: Snapshot, to?: Selector) => void)[] = [];

  // Controller-side listeners (handler subscriptions of running apps) see every event.
  listen(fn: (from: string, name: string, data: unknown, snap: Snapshot, to?: Selector) => void): void { this.#listeners.push(fn); }
  constructor(tree: Tree) { this.#tree = tree; }

  #direct: ((node: string, event: object) => void)[] = [];
  onDirect(fn: (node: string, event: object) => void): void { this.#direct.push(fn); }

  // An event for one node without a subscription (the system events of its leases): its own connections and
  // the direct listeners (persistent handlers of an APP) receive it.
  direct(node: string, from: string, name: string, data: unknown): void {
    const event = {name, from, data, subscriptionIds: []};
    for (const conn of this.#subs.keys()) if (!conn.closed && conn.identity.nodeId === node && !conn.identity.lease) conn.notify('$.event', event);
    for (const fn of this.#direct) { try { fn(node, event); } catch (e) { console.error('[pappai] event listener failed:', e); } }
  }

  attach(conn: Connection): void { if (!this.#subs.has(conn)) this.#subs.set(conn, []); }
  detach(conn: Connection): void { this.#subs.delete(conn); }
  // The open connections (for closing those of a stopped USER).
  connections(): Connection[] { return [...this.#subs.keys()].filter(c => !c.closed); }

  get(conn: Connection): Subscription[] { return this.#subs.get(conn) ?? []; }
  set(conn: Connection, list: Subscription[]): void { this.#subs.set(conn, list); }

  add(conn: Connection, list: Subscription[]): void {
    const current = this.get(conn);
    for (const s of list) if (current.some(c => c.id === s.id)) throw invalid(`Duplicate subscription id: ${s.id}`);
    this.#subs.set(conn, [...current, ...list]);
  }

  remove(conn: Connection, ids: string[]): void {
    this.#subs.set(conn, this.get(conn).filter(s => !ids.includes(s.id)));
  }

  // The snapshot argument lets a deleted node announce itself with the tree as it was before the deletion.
  // `to` (a selector relative to the publisher) limits who may receive an application event.
  emit(from: string, name: string, data: unknown = {}, snapshot?: Snapshot, to?: Selector): void {
    if (!this.#subs.size && !this.#listeners.length) return;
    const snap = snapshot ?? this.#tree.snapshot();
    for (const fn of this.#listeners) {
      try { fn(from, name, data, snap, to); } catch (e) { console.error('[pappai] event listener failed:', e); }
    }
    for (const [conn, list] of this.#subs) {
      if (conn.closed) { this.#subs.delete(conn); continue; }
      if (to !== undefined && !selects(snap, to, from, conn.identity.nodeId)) continue;
      try { this.#deliver(conn, list, snap, from, name, data); } catch (e) {
        console.error('[pappai] event delivery failed:', e);
      }
    }
  }

  #deliver(conn: Connection, list: Subscription[], snap: Snapshot, from: string, name: string, data: unknown) {
    const me = conn.identity.nodeId;
    const ids = list.filter(s => (s.node === undefined || selects(snap, s.node, me, from, me)) &&
      (s.events === undefined || matchesEvent(s.events, name, data))).map(s => s.id);
    if (!ids.length) return;
    const decision = authorize(snap, me, {type: 'event', node: from, event: name, data}, {owner: conn.identity.owner, isReadOnly: () => false});
    if (decision === 'allowed') conn.notify('$.event', {name, from, data, subscriptionIds: ids});
  }
}
