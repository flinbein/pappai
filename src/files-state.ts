// The file access state of one node, as the panel shows it.
import type { Mode } from './files-format.ts';
import { covers, rank } from './grants.ts';
import { accessOf, type NodeKeys } from './keys.ts';
import { selects } from './selectors.ts';
import type { Snapshot } from './tree.ts';

export type FilesState = {
  received: {origin: string; key: string; via: string; mode: Mode; root: string; paths: string[]; exclude: boolean; opened: Mode | null; rule: number | null}[];
  own: {name: string; root: string | null; paths: string[]; mode: Mode | null; error?: 'source_missing' | 'cycle' | 'wider_than_source'}[];
  tree: {path: string; mode: Mode | 'none'; source: {origin: string; key: string} | null}[];
  warnings: {code: 'rule_unreceived' | 'source_missing' | 'wider_than_source' | 'exclude_overridden'; key?: string; rule?: number; path?: string}[];
};

// What a lease lends of the lessor's /tmp, which no received key covers: all of it, or the paths its own keys name.
// source gives the access and exclusions its giver leaves on such a path, undefined when it gives none.
export type LeaseTmp = {whole: boolean; source: (path: string) => {mode: Mode; exclude: string[]} | undefined};

export function filesState(snap: Snapshot, all: Map<string, NodeKeys>, node: string, tmp?: LeaseTmp): FilesState {
  const keys = all.get(node)!;
  const settings = snap.nodes.get(node)!.files;
  const warnings: FilesState['warnings'] = [];
  const received = keys.received.map((r, i) => ({
    origin: r.origin, key: r.key, via: r.via, mode: r.mode, root: r.root, paths: [...new Set(r.grants.map(g => g.path))],
    exclude: r.grants.some(g => g.exclude.length > 0), opened: keys.decisions[i]?.mode ?? null, rule: keys.decisions[i]?.rule ?? null,
  }));
  const isWorkspace = snap.nodes.get(node)!.type === 'workspace';
  const lent: FilesState['tree'] = tmp?.whole ? [{path: '/tmp', mode: 'RW', source: null}] : [];
  const own: FilesState['own'] = Object.entries(keys.own).map(([name, k]) => {
    const def = settings.keys![name];
    const access = def.access;
    if (tmp && def.origin === undefined && def.path.startsWith('/tmp/')) {
      const given = tmp.source(def.path);
      const error = !given ? 'source_missing' as const : rank[access] > rank[given.mode] ? 'wider_than_source' as const : undefined;
      if (error) warnings.push({code: error, key: name});
      if (!given) return {name, root: null, paths: [], mode: null, error};
      const source = {origin: node, key: name};
      if (!tmp.whole) lent.push({path: def.path, mode: error ? given.mode : access, source},
        ...[...new Set([...def.exclude ?? [], ...given.exclude])].map(x => ({path: def.path + x, mode: 'none' as const, source: null})));
      return {name, root: def.path, paths: [def.path], mode: access, ...(error ? {error} : {})};
    }
    let error: FilesState['own'][number]['error'] = k.error;
    // An absolute key is capped by what the node received on its path: nothing there means no source at all.
    const absolute = def.origin === undefined && !isWorkspace;
    const cap = absolute ? (k.grants.length ? k.grants.map(g => g.mode).reduce((a, b) => rank[a] >= rank[b] ? a : b) : null) : k.sourceMode;
    if (!error && absolute && !k.grants.length) error = 'source_missing';
    if (!error && cap && rank[access] > rank[cap]) error = 'wider_than_source';
    if (error === 'source_missing' || error === 'wider_than_source') warnings.push({code: error, key: name});
    return {name, root: k.root, paths: [...new Set(k.grants.map(g => g.path))], mode: k.error || (absolute && !k.grants.length) ? null : access, ...(error ? {error} : {})};
  });
  // A rule that names a key warns when no received key matches it, with the same selectors the decision uses.
  settings.open.forEach((rule, i) => {
    if (rule.key === undefined || rule.origin === undefined) return;
    const matches = keys.received.some(r => r.key === rule.key && selects(snap, rule.origin!, node, r.origin) && (rule.via === undefined || selects(snap, rule.via, node, r.via)));
    if (!matches) warnings.push({code: 'rule_unreceived', rule: i, key: rule.key});
  });
  const points = new Set<string>();
  for (const o of keys.opened) for (const g of o.grants) { points.add(g.path); for (const x of g.exclude) points.add(x); }
  // An exclusion is overridden when its path, or a path inside it opened by another received key, is accessible.
  // The node's own keys inside an exclusion are a deliberate carve-out and do not count.
  const reported = new Set<string>();
  for (const o of keys.opened) for (const g of o.grants) for (const x of g.exclude) {
    const id = `${o.origin}\0${o.key}\0${x}`;
    if (reported.has(id)) continue;
    const inside = keys.opened.some(p => p !== o && !p.own && p.grants.some(h => covers(x, h.path) && accessOf(keys, h.path).mode !== 'none'));
    if (accessOf(keys, x).mode !== 'none' || inside) {
      reported.add(id);
      warnings.push({code: 'exclude_overridden', key: o.key, path: x});
    }
  }
  const tree = [...lent, ...[...points].map(path => {
    const a = accessOf(keys, path);
    return {path, mode: a.mode, source: a.sources[0] ?? null};
  })].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {received, own, tree, warnings};
}
