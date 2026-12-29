// One protocol connection: an identity, a line reader and the dispatch of built-in operations.
import type { Context } from './context.ts';
import type { TerminalTransfers } from './transfers.ts';
import { encode, LineReader, PappaiError, parseMessage, type Id, type Message } from './protocol.ts';

// Through a lease, nodeId is the LEASE node: rights are the lessor's narrowed by the lease.
// tag: set by the holder when it enters the lease; processes of the lease inherit it and cannot change it.
export type Tag = Record<string, string>;
export type LeaseIdentity = {id: string; lessor: string; holder: string; tag?: Tag;
  // Only on the connection that itself entered the lease, never on its processes: the /tmp of the holder's process.
  entered?: {tmp?: string}};
export type ProcessHandle = {onExit(fn: () => void): void; tmp?: string};   // tmp: the host directory that is its /tmp
// account: the signed-in account of a web connection (absent on sockets).
// terminal: the process runs in a terminal whose browser answers `upload` and `download` (transfers.ts).
export type Identity = {nodeId: string; owner: boolean; lease?: LeaseIdentity; process?: ProcessHandle; account?: string; session?: string; terminal?: TerminalTransfers};
// Operations of an app on itself; never through a lease.
const SELF_OPS = new Set(['fail', 'update', 'secret.set', 'secret.list', 'handler.sleep', ...['add', 'set', 'delete', 'get'].map(n => `handler.subscriptions.${n}`)]);
export type { Context };
export type Op = (params: unknown, conn: Connection) => unknown | Promise<unknown>;

export class Connection {
  readonly ctx: Context;
  #identity: Identity;
  #switched = false;
  #write: (line: string) => void;
  #ops: Map<string, Op>;
  #reader: LineReader;
  #closed = false;
  #onClose: (() => void)[] = [];
  #cancels = new Map<Id, () => void>();
  #current: Id | undefined;

  constructor(ctx: Context, identity: Identity, write: (line: string) => void, ops: Map<string, Op> = new Map()) {
    this.ctx = ctx;
    this.#identity = identity;
    this.#write = write;
    this.#ops = ops;
    this.#reader = new LineReader(line => this.#onLine(line));
  }

  get closed() { return this.#closed; }
  get identity(): Identity { return this.#identity; }

  // The owner may switch a connection to another identity once; the new identity has no owner rights.
  become(nodeId: string): void {
    if (!this.#identity.owner || this.#switched) throw new PappaiError('pappai.permission_denied', 'Only an owner connection can switch its identity, once');
    this.#identity = {nodeId, owner: false};
    this.#switched = true;
  }

  // A holder (or the owner) works through a lease from here on; the switch is final.
  enterLease(lease: LeaseIdentity): void {
    if (this.#identity.lease) throw new PappaiError('pappai.permission_denied', 'A connection through a lease cannot switch again');
    // The holder's process keeps its handle, but its /tmp is the holder's own and is not part of the lease.
    const process = this.#identity.process;
    this.#identity = {nodeId: lease.id, owner: false, lease: {...lease, entered: {tmp: process?.tmp}}, process: process && {onExit: fn => process.onExit(fn)},
      ...(this.#identity.terminal ? {terminal: this.#identity.terminal} : {})};
    this.#switched = true;
    const unregister = this.ctx.leases.register(lease.id, 'connection', () => this.close());
    this.onClose(unregister);
  }

  receive(chunk: Buffer): void {
    if (this.#closed) return;
    try {
      this.#reader.push(chunk);
    } catch (e) {
      this.#send({id: null, error: toError(e)});
      this.close();
    }
  }

  notify(method: string, params?: unknown): void {
    this.#send(params === undefined ? {method} : {method, params});
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.ctx.bus?.detach(this);
    for (const fn of this.#onClose.splice(0)) fn();
  }

  // The ID of the request whose operation is starting; read it synchronously at the start of an operation.
  get currentRequestId(): Id | undefined { return this.#current; }

  // Lets the client cancel an outstanding request with the cancel operation.
  onCancel(id: Id | undefined, fn: () => void): void { if (id !== undefined) this.#cancels.set(id, fn); }

  cancel(id: Id): boolean {
    const fn = this.#cancels.get(id);
    if (!fn) return false;
    this.#cancels.delete(id);
    fn();
    return true;
  }

  // Runs when the connection closes, for work bound to it (running processes, pending streams). Work that ends
  // earlier calls the returned function, so a long connection does not keep its closures.
  onClose(fn: () => void): () => void {
    if (this.#closed) { fn(); return () => {}; }
    this.#onClose.push(fn);
    return () => { const i = this.#onClose.indexOf(fn); if (i >= 0) this.#onClose.splice(i, 1); };
  }

  // How many closures wait for the connection to close (for tests).
  get closeHandlers(): number { return this.#onClose.length; }

  #send(message: Message) {
    if (this.#closed) return;
    try { this.#write(encode(message)); } catch { this.close(); }
  }

  #onLine(line: string) {
    if (!line.trim()) return;
    let message: Message;
    try { message = parseMessage(line); } catch (e) {
      this.#send({id: null, error: toError(e)});
      return;
    }
    if (!('method' in message)) return;
    const id: Id | undefined = 'id' in message ? message.id : undefined;
    void this.#dispatch(message.method, message.params, id);
  }

  async #dispatch(method: string, params: unknown, id: Id | undefined) {
    try {
      // Through a lease an APP's own operations are refused, except the secret writes of a setup lease.
      const setupSecret = method.startsWith('secret.') && !!this.#identity.lease && !!this.ctx.leases.get(this.#identity.lease.id)?.setup;
      const op = this.#identity.lease && SELF_OPS.has(method) && !setupSecret ? undefined : this.#ops.get(method);
      if (!op) throw new PappaiError('pappai.not_found', `Unknown operation: ${method}`);
      // A stopped USER (or a lease held by one) does nothing, whatever connection still acts as it.
      this.ctx.users?.check(this.#identity);
      if (this.#identity.lease) this.ctx.leases.check(this.#identity.lease.id);
      this.#current = id;
      let value;
      try { value = op(params ?? {}, this); } finally { this.#current = undefined; }
      const result = value instanceof Promise ? await value : value;
      if (id !== undefined) this.#send({id, result: result === undefined ? {} : result});
    } catch (e) {
      if (id !== undefined) this.#send({id, error: toError(e)});
    } finally {
      if (id !== undefined) this.#cancels.delete(id);
    }
  }
}

export function toError(e: unknown) {
  if (e instanceof PappaiError) return e.toJSON();
  console.error('[pappai] operation failed:', e);
  return {code: 'pappai.failed', message: 'Internal error'};
}
