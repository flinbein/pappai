// Node selectors: true | path | ordered array of paths with "!" exclusions and true as "everything else".
// A path applies slash-separated steps to a set of nodes, starting from an ID, "~", "@" (the initiator) or the rule owner.
import type { Snapshot } from './tree.ts';

export type Selector = true | string | (string | true)[];

const STEPS = new Set(['.', '..', '*', '**', '...', '+', '&', '^']);
const ID = /^[A-Za-z0-9_-]+$/;
const PLUS = '/+';
const hasPlus = (type: string | undefined) => type === 'workspace' || type === 'team' || type === 'app' || type === 'user';

function validPath(path: string): boolean {
  const parts = path.split('/');
  return parts.every((p, i) => STEPS.has(p) || (i === 0 && (p === '~' || p === '@' || ID.test(p))));
}

export function validateSelector(value: unknown): string | null {
  if (value === true) return null;
  if (typeof value === 'string') {
    if (value.startsWith('!')) return 'A single selector cannot be an exclusion';
    return validPath(value) ? null : `Invalid selector path: ${value}`;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === true) continue;
      if (typeof item !== 'string') return 'Selector array entries must be strings or true';
      const path = item.startsWith('!') ? item.slice(1) : item;
      if (!validPath(path)) return `Invalid selector path: ${item}`;
    }
    return null;
  }
  return 'A selector is true, a path or an array of paths';
}

function step(snap: Snapshot, current: Set<string>, op: string): Set<string> {
  const out = new Set<string>();
  const real = (id: string) => id.endsWith(PLUS) ? undefined : snap.nodes.get(id);
  const addPlus = (id: string) => { if (hasPlus(snap.nodes.get(id)?.type)) out.add(id + PLUS); };
  for (const id of current) {
    const base = id.endsWith(PLUS) ? id.slice(0, -PLUS.length) : undefined;
    const node = real(id);
    switch (op) {
      case '.': out.add(id); break;
      case '..': if (base) out.add(base); else if (node?.parentId) out.add(node.parentId); break;
      case '...': {
        let p = base ?? node?.parentId ?? null;
        if (base) { out.add(base); p = snap.nodes.get(base)?.parentId ?? null; }
        for (; p; p = snap.nodes.get(p)?.parentId ?? null) out.add(p);
        break;
      }
      case '*': if (node) { for (const c of snap.children.get(id) ?? []) out.add(c); addPlus(id); } break;
      case '**': if (node) {
        addPlus(id);
        const stack = [...(snap.children.get(id) ?? [])];
        while (stack.length) {
          const c = stack.pop()!;
          out.add(c);
          addPlus(c);
          stack.push(...(snap.children.get(c) ?? []));
        }
      } break;
      case '+': if (node) addPlus(id); break;
      case '&': if (node) for (const m of snap.members.get(id) ?? []) out.add(m); break;
      case '^': if (node) for (const g of snap.groupsOf.get(id) ?? []) out.add(g); break;
    }
  }
  return out;
}

export function evaluate(snap: Snapshot, path: string, owner: string, initiator?: string): Set<string> {
  const parts = path.split('/');
  let current: Set<string>;
  let rest = parts;
  if (STEPS.has(parts[0])) current = new Set([owner]);
  else {
    const start = parts[0] === '@' ? initiator : parts[0];
    current = new Set(start && (snap.nodes.has(start)) ? [start] : []);
    rest = parts.slice(1);
  }
  for (const op of rest) current = step(snap, current, op);
  return current;
}

export function selects(snap: Snapshot, selector: Selector, owner: string, target: string, initiator?: string): boolean {
  for (const item of Array.isArray(selector) ? selector : [selector]) {
    if (item === true) return true;
    const negative = item.startsWith('!');
    if (evaluate(snap, negative ? item.slice(1) : item, owner, initiator).has(target)) return !negative;
  }
  return false;
}
