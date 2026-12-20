// File keys across the tree: what every node receives from its parent and groups, what it opens and what it creates.
// The result is the least fixpoint, computed from empty sets; grant sets only grow, so iteration terminates.
import { activeMemberships } from './authorize.ts';
import type { KeyDef, Mode } from './files-format.ts';
import { cap, covers, intersect, modeAt, normalizeGrants, rank, shift, type Grant } from './grants.ts';
import { selects } from './selectors.ts';
import type { Snapshot } from './tree.ts';

export type KeyId = {origin: string; key: string};
export type Receipt = KeyId & {via: string; mode: Mode; root: string; grants: Grant[]};
export type Opened = KeyId & {mode: Mode; root: string; grants: Grant[]; own: boolean; rule?: number};
export type OwnKey = {root: string | null; grants: Grant[]; sourceMode: Mode | null; error?: 'source_missing' | 'cycle'};
export type NodeKeys = {received: Receipt[]; opened: Opened[]; own: Record<string, OwnKey>; decisions: {mode: Mode | null; rule: number | null}[]};

const idOf = (k: KeyId) => `${k.origin}\u0000${k.key}`;
const maxMode = (a: Mode, b: Mode): Mode => rank[a] >= rank[b] ? a : b;
const noReadOnly = () => false;

function resolveOrigin(snap: Snapshot, node: string, origin: string): string | null {
  if (origin === '.') return node;
  if (origin === '..') return snap.nodes.get(node)?.parentId ?? null;
  return origin;
}

// Own keys of a node, given the keys it received.
function ownKeys(snap: Snapshot, node: string, received: Receipt[]): Record<string, OwnKey> {
  const defs = snap.nodes.get(node)!.files.keys ?? {};
  const isWorkspace = snap.nodes.get(node)!.type === 'workspace';
  const m = normalizeGrants(received.flatMap(r => cap(r.grants, r.mode)));
  const out: Record<string, OwnKey> = {};
  const visiting = new Set<string>();
  const build = (name: string): OwnKey => {
    if (out[name]) return out[name];
    const def: KeyDef | undefined = defs[name];
    if (!def) return {root: null, grants: [], sourceMode: null, error: 'source_missing'};
    if (visiting.has(name)) return {root: null, grants: [], sourceMode: null, error: 'cycle'};
    visiting.add(name);
    let result: OwnKey;
    if (def.origin === undefined) {
      const grants = isWorkspace
        ? [{path: def.path, mode: def.access, exclude: (def.exclude ?? []).map(x => def.path === '/' ? x : def.path + x)}]
        : intersect(def.path, def.access, def.exclude ?? [], m);
      result = {root: def.path, grants: normalizeGrants(grants), sourceMode: null};
    } else {
      const origin = resolveOrigin(snap, node, def.origin);
      let source: {root: string; grants: Grant[]; mode: Mode} | null = null;
      if (origin === node) {
        const inner = build(def.key!);
        if (inner.error === 'cycle') { visiting.delete(name); return out[name] = {root: null, grants: [], sourceMode: null, error: 'cycle'}; }
        if (!inner.error && inner.root !== null) source = {root: inner.root, grants: inner.grants, mode: defs[def.key!].access};
      } else if (origin) {
        const receipts = received.filter(r => r.origin === origin && r.key === def.key);
        if (receipts.length) source = {
          root: receipts[0].root,
          grants: normalizeGrants(receipts.flatMap(r => cap(r.grants, r.mode))),
          mode: receipts.map(r => r.mode).reduce(maxMode),
        };
      }
      result = source
        ? {root: source.root === '/' ? (def.path || '/') : source.root + def.path, grants: normalizeGrants(shift(source.root, source.grants, def.path, def.access, def.exclude ?? [])), sourceMode: source.mode}
        : {root: null, grants: [], sourceMode: null, error: 'source_missing'};
    }
    visiting.delete(name);
    return out[name] = result;
  };
  for (const name of Object.keys(defs)) build(name);
  return out;
}

export function computeKeys(snap: Snapshot): Map<string, NodeKeys> {
  const order: string[] = [];
  const walk = (id: string) => { order.push(id); for (const c of snap.children.get(id) ?? []) walk(c); };
  if (snap.nodes.has('~')) walk('~');
  const groups = new Map(order.map(n => [n, activeMemberships(snap, n, noReadOnly)]));
  const state = new Map<string, NodeKeys>(order.map(n => [n, {received: [], opened: [], own: {}, decisions: []}]));
  const signature = (k: NodeKeys) => JSON.stringify(k.opened.map(o => [o.origin, o.key, o.mode, o.grants]));
  for (let changed = true, rounds = 0; changed && rounds < 10_000; rounds++) {
    changed = false;
    for (const node of order) {
      const n = snap.nodes.get(node)!;
      const givers = [...(n.parentId ? [n.parentId] : []), ...groups.get(node)!];
      const received: Receipt[] = givers.flatMap(via => (state.get(via)?.opened ?? []).map(o => ({origin: o.origin, key: o.key, via, mode: o.mode, root: o.root, grants: o.grants})));
      const own = ownKeys(snap, node, received);
      const opened = new Map<string, Opened>();
      for (const [name, k] of Object.entries(own)) {
        if (k.error || k.root === null) continue;
        opened.set(idOf({origin: node, key: name}), {origin: node, key: name, mode: n.files.keys![name].access, root: k.root, grants: k.grants, own: true});
      }
      const decisions = received.map(r => decide(snap, node, r));
      received.forEach((r, i) => {
        const d = decisions[i];
        if (!d.mode) return;
        const id = idOf(r);
        const prev = opened.get(id);
        if (prev?.own) return;
        const grants = cap(r.grants, d.mode);
        opened.set(id, prev
          ? {...prev, mode: maxMode(prev.mode, d.mode), grants: normalizeGrants([...prev.grants, ...grants]), rule: prev.rule ?? d.rule ?? undefined}
          : {origin: r.origin, key: r.key, mode: d.mode, root: r.root, grants: normalizeGrants(grants), own: false, rule: d.rule ?? undefined});
      });
      const next: NodeKeys = {received, opened: [...opened.values()].sort((a, b) => idOf(a).localeCompare(idOf(b))), own, decisions};
      if (signature(next) !== signature(state.get(node)!)) changed = true;
      state.set(node, next);
    }
  }
  return state;
}

// The first open rule matching a receipt decides how it is opened; no match means not opened.
function decide(snap: Snapshot, node: string, r: Receipt): {mode: Mode | null; rule: number | null} {
  const rules = snap.nodes.get(node)!.files.open;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.via !== undefined && !selects(snap, rule.via, node, r.via)) continue;
    if (rule.origin !== undefined && !selects(snap, rule.origin, node, r.origin)) continue;
    if (rule.key !== undefined && rule.key !== r.key) continue;
    if (rule.action === 'ignore') return {mode: null, rule: i};
    return {mode: rule.action === 'open-r' ? 'R' : r.mode, rule: i};
  }
  return {mode: null, rule: null};
}

export function accessOf(keys: NodeKeys, path: string): {mode: Mode | 'none'; sources: {origin: string; key: string; via?: string}[]; masked: boolean} {
  const flat = keys.opened.flatMap(o => o.grants.map(g => ({g, o})));
  const {mode, grants} = modeAt(flat.map(f => f.g), path);
  const sources = [...new Map(grants.map(i => flat[i].o).map(o => [idOf(o), {origin: o.origin, key: o.key}])).values()];
  const masked = mode === 'none' && flat.some(({g}) => covers(g.path, path) && g.exclude.some(x => covers(x, path)));
  return {mode, sources, masked};
}
