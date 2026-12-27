// The one decision about a call: may this subject make it? It runs before the method; handlers of system methods never
// look at permissions. checkPermissions asks the same function, so its answer is what the call will do.
import { authorize } from './authorize.ts';
import type { Context } from './connection.ts';
import { getAccount } from './accounts.ts';
import { PappaiError } from './protocol.ts';
import type { Action, Decision } from './rules.ts';
import type { Snapshot } from './tree.ts';

// owner: an owner connection acting as the workspace. A connection through a lease is its LEASE node.
export type Subject = {id: string; owner: boolean};
type ReadOnly = (node: string, method: string) => boolean;
// A question about a system method. node is the real node (without "/+"); permit() is the answer of the rules alone.
export type Ask = {ctx: Context; snap: Snapshot; who: Subject; through: boolean; node: string; input: any; withoutData: boolean;
  permit(): Decision; deny(message: string): 'denied'};
// Rights that no rule gives and prohibitions that no rule lifts; undefined leaves the decision to the rules.
export type Access = (ask: Ask) => Decision | undefined;
// Actions a method consists of besides itself. subject: whose right it is, when not the caller's.
export type Need = {action: Action; subject?: string; message: string};
export type Needs = {of(ask: Ask): Need[]};
export type Verdict = {decision: Decision; message?: string};

const RANK: Record<Decision, number> = {denied: 0, dependsOnData: 1, allowed: 2};
const worse = (a: Decision, b: Decision) => RANK[a] <= RANK[b] ? a : b;

type Role = 'lessor' | 'holder';
export function party(ask: Ask, ...roles: Role[]): boolean {
  const row = ask.through ? undefined : ask.ctx.leases.get(ask.node);
  return !!row && ((roles.includes('lessor') && row.lessor === ask.who.id) || (roles.includes('holder') && row.holders.some(h => h.node === ask.who.id)));
}
// The parties of a lease (its lessor and its holders) reach it as themselves, not through a lease.
export const byParties = (...roles: Role[]): Access => ask => party(ask, ...roles) ? 'allowed' : undefined;
export const notThroughLease: Access = ask => ask.through ? 'denied' : undefined;

// $.accounts: only a USER (under its permits) or an owner; never an APP, a LEASE or a TEAM.
export const accountsCaller: Access = ask => ask.snap.nodes.get(ask.who.id)?.type === 'user' ? undefined : 'denied';
export const ownersOnly: Access = () => 'denied';
// The rules decide, except for inputs that refuse says no to.
export const unlessInput = (first: Access, refuse: (ask: Ask) => boolean): Access => ask => {
  const decided = first(ask);
  if (decided) return decided;
  if (ask.withoutData) return worse(ask.permit(), 'dependsOnData');
  return refuse(ask) ? 'denied' : undefined;
};
// An owner account is deleted or revoked only by an owner.
export const ownerProtected = unlessInput(accountsCaller, ask => !!getAccount(ask.ctx, ask.input?.account)?.owner);

export const leaseSet: Access = ask => {
  if (party(ask, 'lessor')) return 'allowed';
  if (party(ask, 'holder')) return ask.withoutData ? 'dependsOnData' : ask.ctx.leases.holderMaySet(ask.node, ask.input) ? 'allowed' : ask.deny('A holder may only bring the expiry of a lease earlier');
  // delegate is set by the lessor only (spec 7.1): administrators' permits do not reach it; an owner may.
  return unlessInput(() => undefined, a => typeof a.input === 'object' && a.input !== null && 'delegate' in a.input)(ask);
};
export const newLease: Access = ask => ask.through ? 'denied' : ask.who.id === ask.node ? 'allowed' : undefined;
// A holder adds others within delegate; nobody else but an owner does.
export const addHolder: Access = ask => {
  const refused = () => ask.deny('The lease does not let you add holders');
  if (!party(ask, 'holder')) return refused();
  if (ask.withoutData) return ask.ctx.leases.get(ask.node)!.delegate === false ? refused() : 'dependsOnData';
  return ask.ctx.leases.mayAddHolder(ask.snap, ask.node, ask.who.id, ask.input?.node) ? 'allowed' : refused();
};

const onSource = (method: string): Needs => ({of: ({input}) => typeof input?.node === 'string'
  ? [{action: {type: 'call', node: input.node, method}, message: `Not allowed to call ${method} on ${input.node}`}] : []});
export const moveSource = onSource('$.node.move');
export const cloneSource = onSource('$.node.clone');
// Lending to oneself (a saved sandbox profile, an MCP client of one's own) needs no permit.
export const lend = (lessor: string, to: string[], data: unknown): Need[] => to.filter(h => h !== lessor)
  .map(h => ({subject: lessor, action: {type: 'lease', node: h, data}, message: `The lessor may not lend to ${h}`}));
export const lendToHolders: Needs = {of: ({node, input}) => Array.isArray(input?.to) ? lend(node, [...new Set<string>(input.to.filter((h: unknown) => typeof h === 'string'))], input) : []};
// The lend permit sees the lease object, so that a JSON Schema permit can match it.
export const lendToNewHolder: Needs = {of: ({ctx, node, input}) => typeof input?.node === 'string' && ctx.leases.get(node)
  ? [{action: {type: 'lease', node: input.node, data: ctx.leases.object(node)}, message: `You may not lend to ${input.node}`}] : []};

export function decideNeed(snap: Snapshot, who: Subject, need: Need, isReadOnly: ReadOnly): Decision {
  return authorize(snap, need.subject ?? who.id, need.action, {owner: who.owner, isReadOnly});
}

export function decideCall(ctx: Context, snap: Snapshot, who: Subject, action: Extract<Action, {type: 'call'}>, spec: {access?: Access; needs?: Needs; readOnly: boolean} | undefined,
  isReadOnly: ReadOnly, withoutData = false): Verdict {
  if (who.owner) return {decision: 'allowed'};
  const refused = `Not allowed to call ${action.method} on ${action.node}`;
  const permit = () => authorize(snap, who.id, action, {withoutData, isReadOnly});
  const plain = (decision: Decision): Verdict => decision === 'denied' ? {decision, message: refused} : {decision};
  if (!spec) return plain(permit());
  const node = action.node.replace(/\/\+$/, '');
  const through = snap.nodes.get(who.id)?.type === 'lease';
  let message = refused;
  const ask: Ask = {ctx, snap, who, through, node, input: action.data, withoutData, permit, deny: m => { message = m; return 'denied'; }};
  // Through a lease one reads leases but never changes one, whatever the lessor's permits say.
  if (through && !spec.readOnly && snap.nodes.get(node)?.type === 'lease') return {decision: 'denied', message: `${refused} through a lease`};
  let decision = spec.access?.(ask) ?? permit();
  if (decision === 'denied') return {decision, message};
  if (spec.needs) {
    if (withoutData) return {decision: 'dependsOnData'};
    for (const need of spec.needs.of(ask)) {
      const d = decideNeed(snap, who, need, isReadOnly);
      if (d === 'denied') return {decision: d, message: need.message};
      decision = worse(decision, d);
    }
  }
  return {decision};
}

// Nodes that restrict a call besides its caller (restrictPermissions): the caller may check their permissions, and
// they could act now. A refusal does not tell a missing node from a hidden one.
export type Restriction = {id: string; type: string; lessor?: string};
export function restrictions(ctx: Context, snap: Snapshot, who: Subject, ids: string[], isReadOnly: ReadOnly): Restriction[] {
  return [...new Set(ids)].map(id => {
    if (!mayCheck(snap, who, id, isReadOnly)) throw new PappaiError('pappai.permission_denied', `Not allowed to check permissions of ${id}`);
    const n = snap.nodes.get(id)!;
    if (n.type === 'user') ctx.users.check({nodeId: id, owner: false});
    if (n.type !== 'lease') return {id, type: n.type};
    return {id, type: n.type, lessor: ctx.leases.check(id).lessor};
  });
}

// Whether the caller may ask about another node's permissions: itself, a lease it lends, or by its rules.
export function mayCheck(snap: Snapshot, who: Subject, node: string, isReadOnly: ReadOnly): boolean {
  const n = snap.nodes.get(node);
  if (!n) return false;
  return who.owner || node === who.id || (n.type === 'lease' && n.parentId === who.id) ||
    authorize(snap, who.id, {type: 'checkPermissions', node}, {isReadOnly}) === 'allowed';
}
