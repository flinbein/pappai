// The file access state of one node, as the panel shows it.
import type { Mode } from './files-format.ts';
import { rank } from './grants.ts';
import { accessOf, type NodeKeys } from './keys.ts';
import type { Snapshot } from './tree.ts';

export type FilesState = {
  received: {origin: string; key: string; via: string; mode: Mode; paths: string[]; exclude: boolean; opened: Mode | null; rule: number | null}[];
  own: {name: string; paths: string[]; mode: Mode | null; error?: 'source_missing' | 'cycle' | 'wider_than_source'}[];
  tree: {path: string; mode: Mode | 'none'; source: {origin: string; key: string} | null}[];
  warnings: {code: 'rule_unreceived' | 'source_missing' | 'wider_than_source' | 'exclude_overridden'; key?: string; rule?: number; path?: string}[];
};

export function filesState(snap: Snapshot, all: Map<string, NodeKeys>, node: string): FilesState {
  const keys = all.get(node)!;
  const settings = snap.nodes.get(node)!.files;
  const warnings: FilesState['warnings'] = [];
  const received = keys.received.map((r, i) => ({
    origin: r.origin, key: r.key, via: r.via, mode: r.mode, paths: [...new Set(r.grants.map(g => g.path))],
    exclude: r.grants.some(g => g.exclude.length > 0), opened: keys.decisions[i]?.mode ?? null, rule: keys.decisions[i]?.rule ?? null,
  }));
  const own: FilesState['own'] = Object.entries(keys.own).map(([name, k]) => {
    const access = settings.keys![name].access;
    let error: FilesState['own'][number]['error'] = k.error;
    if (!error && k.sourceMode && rank[access] > rank[k.sourceMode]) error = 'wider_than_source';
    if (error === 'source_missing' || error === 'wider_than_source') warnings.push({code: error, key: name});
    return {name, paths: [...new Set(k.grants.map(g => g.path))], mode: k.error ? null : access, ...(error ? {error} : {})};
  });
  settings.open.forEach((rule, i) => {
    if (rule.key === undefined || typeof rule.origin !== 'string') return;
    const origin = rule.origin === '..' ? snap.nodes.get(node)?.parentId : rule.origin;
    if (!keys.received.some(r => r.origin === origin && r.key === rule.key)) warnings.push({code: 'rule_unreceived', rule: i, key: rule.key});
  });
  const points = new Set<string>();
  for (const o of keys.opened) for (const g of o.grants) { points.add(g.path); for (const x of g.exclude) points.add(x); }
  for (const o of keys.opened) for (const g of o.grants) for (const x of g.exclude) {
    if (accessOf(keys, x).mode !== 'none') warnings.push({code: 'exclude_overridden', key: o.key, path: x});
  }
  const tree = [...points].sort().map(path => {
    const a = accessOf(keys, path);
    return {path, mode: a.mode, source: a.sources[0] ?? null};
  });
  return {received, own, tree, warnings};
}
