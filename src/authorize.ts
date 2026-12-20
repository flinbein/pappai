// Authorization along permission paths: the structural path and paths through active group memberships.
import { levelDecision, type Action, type Decision, type Rules } from './rules.ts';
import type { Snapshot } from './tree.ts';

type ReadOnly = (node: string, method: string) => boolean;

function structural(snap: Snapshot, id: string): string[] {
  const out: string[] = [];
  for (let n: string | null = id; n; n = snap.nodes.get(n)?.parentId ?? null) out.push(n);
  return out;
}

// null means the level does not restrict; a missing node grants nothing.
const rulesOf = (snap: Snapshot, id: string): Rules => {
  const node = snap.nodes.get(id);
  return node ? node.permissions as Rules : [];
};

// A membership is active when the group lists the member and every level of the member's structural path accepts it.
export function activeMemberships(snap: Snapshot, member: string, isReadOnly: ReadOnly): string[] {
  const path = structural(snap, member);
  return (snap.groupsOf.get(member) ?? []).filter(group =>
    snap.nodes.get(group)?.type === 'team' &&
    path.every(level => levelDecision(snap, rulesOf(snap, level), level, {type: 'membership', node: group}, {isReadOnly}) === 'allowed'));
}

const RANK: Record<Decision, number> = {denied: 0, dependsOnData: 1, allowed: 2};
const better = (a: Decision, b: Decision) => RANK[a] >= RANK[b] ? a : b;
const worse = (a: Decision, b: Decision) => RANK[a] <= RANK[b] ? a : b;

// A node's result f(N) is the best of: its own level combined with its parent's result (the structural path),
// and the result of each active group (a path where the group chain replaces N and its ancestors).
// The least fixpoint over the nodes reachable from the subject gives the same answer as enumerating every path
// with each group at most once, because a repeated group only adds levels; it is linear in nodes plus edges.
export function authorize(snap: Snapshot, subject: string, action: Action,
  opts: {owner?: boolean; withoutData?: boolean; initiator?: string; isReadOnly: ReadOnly}): Decision {
  if (opts.owner) return 'allowed';
  if (!snap.nodes.has(subject)) return 'denied';
  const levelOpts = {isReadOnly: opts.isReadOnly, withoutData: opts.withoutData, initiator: opts.initiator ?? subject};
  const reach: string[] = [subject];
  const seen = new Set(reach);
  const groups = new Map<string, string[]>();
  for (let i = 0; i < reach.length; i++) {
    const n = reach[i];
    const g = activeMemberships(snap, n, opts.isReadOnly);
    groups.set(n, g);
    const parent = snap.nodes.get(n)?.parentId;
    for (const next of [...(parent ? [parent] : []), ...g]) if (!seen.has(next)) { seen.add(next); reach.push(next); }
  }
  const level = new Map(reach.map(n => [n, levelDecision(snap, rulesOf(snap, n), n, action, levelOpts)]));
  const f = new Map<string, Decision>(reach.map(n => [n, 'denied']));
  for (let changed = true; changed;) {
    changed = false;
    for (const n of reach) {
      const parent = snap.nodes.get(n)?.parentId;
      let value = parent ? worse(level.get(n)!, f.get(parent)!) : level.get(n)!;
      for (const g of groups.get(n)!) value = better(value, f.get(g)!);
      if (value !== f.get(n)) { f.set(n, value); changed = true; }
    }
  }
  return f.get(subject)!;
}
