// The sandbox mount plan for a set of opened keys: binds with their effective mode and empty tmpfs over exclusions,
// from outer to inner paths. A point is skipped when it changes nothing relative to the nearest mount above it.
import type { Mode } from './files-format.ts';
import { covers, modeAt } from './grants.ts';
import type { Opened } from './keys.ts';

export type Mount = {type: 'bind'; path: string; mode: Mode} | {type: 'tmpfs'; path: string};

const depth = (p: string) => p === '/' ? 0 : p.split('/').length - 1;

export function mountPlan(opened: Opened[]): Mount[] {
  const grants = opened.flatMap(o => o.grants);
  const points = new Set<string>();
  for (const g of grants) { points.add(g.path); for (const x of g.exclude) points.add(x); }
  const sorted = [...points].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
  const plan: Mount[] = [];
  for (const path of sorted) {
    const mode = modeAt(grants, path).mode;
    let above: Mount | undefined;
    for (const m of plan) if (m.path !== path && covers(m.path, path) && (!above || depth(m.path) > depth(above.path))) above = m;
    if (mode === 'none') {
      if (above && above.type === 'bind') plan.push({type: 'tmpfs', path});
      continue;
    }
    if (above && above.type === 'bind' && above.mode === mode) continue;
    plan.push({type: 'bind', path, mode});
  }
  return plan;
}
