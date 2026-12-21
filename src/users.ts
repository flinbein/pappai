// The lifecycle of USER nodes: running (the default), stopped, error (account deleted). A USER that is not running is
// refused as an identity; a stop or an error closes its connections, those of leases it holds and its processes, and
// suspends the leases it lends (LeasesRuntime listens for $.lifecycle.changed).
import { getAccount } from './accounts.ts';
import type { Connection, Context, Identity } from './connection.ts';
import { PappaiError } from './protocol.ts';

export type UserStatus = 'running' | 'stopped' | 'error';
export const userStopped = () => new PappaiError('pappai.permission_denied', 'This user is stopped');

export class UsersRuntime {
  readonly ctx: Context;
  #processes = new Map<string, Set<() => void>>();

  constructor(ctx: Context) { this.ctx = ctx; }

  #row(id: string) {
    return this.ctx.db.prepare("SELECT status, status_reason, account FROM nodes WHERE id = ? AND type = 'user'").get(id) as
      {status: string | null; status_reason: string | null; account: string | null} | undefined;
  }

  isUser(id: string): boolean { return !!this.#row(id); }

  status(id: string): {status: UserStatus; reason: string | null} {
    const r = this.#row(id);
    if (!r) throw new PappaiError('pappai.not_found', `No user ${id}`);
    const status = (r.status === 'stopped' || r.status === 'error' ? r.status : 'running') as UserStatus;
    return {status, reason: status === 'running' ? null : r.status_reason};
  }

  // The USERs an identity acts as: itself, and the holder of the lease it goes through.
  actors(identity: Identity): string[] {
    if (identity.owner) return [];
    const ids = identity.lease ? [identity.lease.holder] : [identity.nodeId];
    return ids.filter(id => this.isUser(id));
  }

  // Throws unless every USER the identity acts as is running.
  check(identity: Identity): void {
    for (const id of this.actors(identity)) if (this.status(id).status !== 'running') throw userStopped();
  }

  // A process acting as the USER; stopped when the USER stops.
  register(user: string, stop: () => void): () => void {
    let set = this.#processes.get(user);
    if (!set) this.#processes.set(user, set = new Set());
    set.add(stop);
    return () => { set!.delete(stop); if (!set!.size) this.#processes.delete(user); };
  }

  start(id: string): {status: UserStatus} {
    const {status} = this.status(id);
    if (status === 'running') return {status};
    if (status === 'error') {
      const account = this.#row(id)!.account;
      if (!account || !getAccount(this.ctx, account)) throw new PappaiError('pappai.failed', 'The account of this user was deleted; the user cannot start', {reason: 'account'});
    }
    this.ctx.tree.setStatus(id, 'running');
    this.ctx.bus.emit(id, '$.lifecycle.changed', {status: 'running'});
    return {status: 'running'};
  }

  stop(id: string): {status: UserStatus} {
    const {status} = this.status(id);
    if (status !== 'running') return {status};
    this.ctx.tree.setStatus(id, 'stopped');
    this.ctx.bus.emit(id, '$.lifecycle.changed', {status: 'stopped'});
    this.closeAll(id);
    return {status: 'stopped'};
  }

  // Ends what acts as the USER. Processes get SIGINT (SIGKILL after 10 s) now; connections close on the next turn, so
  // that a USER stopping itself still gets its reply.
  closeAll(id: string): void {
    for (const stop of [...this.#processes.get(id) ?? []]) { try { stop(); } catch { /* already stopped */ } }
    const conns = this.ctx.bus.connections().filter((c: Connection) => !c.identity.owner && (c.identity.lease ? c.identity.lease.holder : c.identity.nodeId) === id);
    setImmediate(() => { for (const c of conns) c.close(); });
  }
}
