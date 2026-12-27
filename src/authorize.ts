// Authorization along permission paths: the structural path and paths through active group memberships.
import { levelDecision, type Action, type Decision, type Rules } from './rules.ts';
export { level as levelOf };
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
// A lease's rules are relative to its lessor.
const ruleOwner = (snap: Snapshot, id: string): string => snap.nodes.get(id)?.type === 'lease' ? snap.nodes.get(id)!.parentId! : id;

// One level of a permission path. A lease with rpc: true (null) still does not reach the lessor's secrets.
function level(snap: Snapshot, id: string, action: Action, opts: Parameters<typeof levelDecision>[4]): Decision {
  const rules = rulesOf(snap, id);
  if (rules === null && action.type === 'call' && action.method.startsWith('$.secrets.') && snap.nodes.get(id)?.type === 'lease') return 'denied';
  return levelDecision(snap, rules, ruleOwner(snap, id), action, opts);
}

// Whether every level of the member's structural path accepts membership in the group (group paths do not count).
export function acceptsMembership(snap: Snapshot, member: string, group: string, isReadOnly: ReadOnly): boolean {
  if (!snap.nodes.has(member)) return false;
  return structural(snap, member).every(n => level(snap, n, {type: 'membership', node: group}, {isReadOnly}) === 'allowed');
}

// A membership is active when the group lists the member and every level of the member's structural path accepts it.
export function activeMemberships(snap: Snapshot, member: string, isReadOnly: ReadOnly): string[] {
  return (snap.groupsOf.get(member) ?? []).filter(group =>
    snap.nodes.get(group)?.type === 'team' && acceptsMembership(snap, member, group, isReadOnly));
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
  const levels = new Map(reach.map(n => [n, level(snap, n, action, levelOpts)]));
  // An APP always may call its own application methods and read its own help, whatever the levels above say; a lease of
  // the APP still needs its own rule, because only the lessor's result is replaced.
  const self = (action.type === 'help' || (action.type === 'call' && !action.method.startsWith('$.'))) && snap.nodes.get(action.node)?.type === 'app' ? action.node : null;
  const f = new Map<string, Decision>(reach.map(n => [n, n === self ? 'allowed' : 'denied']));
  for (let changed = true; changed;) {
    changed = false;
    for (const n of reach) {
      if (n === self) continue;
      const parent = snap.nodes.get(n)?.parentId;
      let value = parent ? worse(levels.get(n)!, f.get(parent)!) : levels.get(n)!;
      for (const g of groups.get(n)!) value = better(value, f.get(g)!);
      if (value !== f.get(n)) { f.set(n, value); changed = true; }
    }
  }
  return f.get(subject)!;
}
