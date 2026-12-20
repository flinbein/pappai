// File grants: a key expands into grants {path, mode, exclude}. Each grant masks its own exclusions only.
import type { Mode } from './files-format.ts';

export type Grant = {path: string; mode: Mode; exclude: string[]};
export const rank = {none: 0, R: 1, RW: 2} as const;

export const covers = (root: string, path: string) => root === '/' || path === root || path.startsWith(root + '/');
const minMode = (a: Mode, b: Mode): Mode => rank[a] <= rank[b] ? a : b;
const join = (root: string, sub: string) => sub === '' ? root : (root === '/' ? sub : root + sub);

export function cap(grants: Grant[], mode: Mode): Grant[] {
  return grants.map(gr => ({...gr, mode: minMode(gr.mode, mode)}));
}

// A key with an origin: the source key's grants seen from the sub-directory `sub` of the source root, capped by access.
export function shift(srcRoot: string, src: Grant[], sub: string, access: Mode, exclude: string[]): Grant[] {
  const target = join(srcRoot, sub);
  const own = exclude.map(x => join(target, x));
  const out: Grant[] = [];
  for (const gr of src) {
    if (covers(gr.path, target)) {
      if (gr.exclude.some(x => covers(x, target))) continue;   // the target lies inside this grant's exclusion
      out.push({path: target, mode: minMode(gr.mode, access), exclude: [...gr.exclude, ...own]});
    }
    else if (covers(target, gr.path)) out.push({path: gr.path, mode: minMode(gr.mode, access), exclude: [...gr.exclude, ...own]});
  }
  return out;
}

// An absolute key: {path, access} intersected with the grants the node received (M). Exclusions are relative to path.
export function intersect(path: string, access: Mode, exclude: string[], m: Grant[]): Grant[] {
  return shift(path, m, '', access, exclude);
}

export function modeAt(grants: Grant[], path: string): {mode: Mode | 'none'; grants: number[]} {
  let best: Mode | 'none' = 'none';
  let from: number[] = [];
  grants.forEach((gr, i) => {
    if (!covers(gr.path, path) || gr.exclude.some(x => covers(x, path))) return;
    if (rank[gr.mode] > rank[best]) { best = gr.mode; from = [i]; }
    else if (gr.mode === best) from.push(i);
  });
  return {mode: best, grants: from};
}

// Drops exclusions outside the grant and duplicates; a stable order makes grant sets comparable.
export function normalizeGrants(grants: Grant[]): Grant[] {
  const seen = new Map<string, Grant>();
  for (const gr of grants) {
    const exclude = [...new Set(gr.exclude.filter(x => covers(gr.path, x)))].sort();
    const n = {path: gr.path, mode: gr.mode, exclude};
    seen.set(JSON.stringify(n), n);
  }
  return [...seen.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : rank[a.mode] - rank[b.mode] || a.exclude.join().localeCompare(b.exclude.join()));
}
