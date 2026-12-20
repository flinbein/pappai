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

// Every candidate path from the subject upwards. A path through a group replaces the member and its ancestors
// with the group and its ancestors; each group appears at most once per path, so cycles terminate.
export function candidatePaths(snap: Snapshot, subject: string, isReadOnly: ReadOnly): string[][] {
  const active = new Map<string, string[]>();
  const groupsOf = (id: string) => active.get(id) ?? active.set(id, activeMemberships(snap, id, isReadOnly)).get(id)!;
  const paths: string[][] = [];
  const expand = (prefix: string[], chain: string[], used: Set<string>) => {
    paths.push([...prefix, ...chain]);
    chain.forEach((node, i) => {
      for (const group of groupsOf(node)) {
        if (used.has(group)) continue;
        expand([...prefix, ...chain.slice(0, i)], structural(snap, group), new Set([...used, group]));
      }
    });
  };
  expand([], structural(snap, subject), new Set());
  return paths;
}

export function authorize(snap: Snapshot, subject: string, action: Action,
  opts: {owner?: boolean; withoutData?: boolean; initiator?: string; isReadOnly: ReadOnly}): Decision {
  if (opts.owner) return 'allowed';
  if (!snap.nodes.has(subject)) return 'denied';
  let dependsOnData = false;
  for (const path of candidatePaths(snap, subject, opts.isReadOnly)) {
    let pathDecision: Decision = 'allowed';
    for (const level of path) {
      const d = levelDecision(snap, rulesOf(snap, level), level, action, {isReadOnly: opts.isReadOnly, withoutData: opts.withoutData, initiator: opts.initiator ?? subject});
      if (d === 'denied') { pathDecision = 'denied'; break; }
      if (d === 'dependsOnData') pathDecision = 'dependsOnData';
    }
    if (pathDecision === 'allowed') return 'allowed';
    if (pathDecision === 'dependsOnData') dependsOnData = true;
  }
  return dependsOnData ? 'dependsOnData' : 'denied';
}
