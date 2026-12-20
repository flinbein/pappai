// One protocol connection: an identity, a line reader and the dispatch of built-in operations.
import type { Context } from './context.ts';
import { encode, LineReader, PappaiError, parseMessage, type Id, type Message } from './protocol.ts';

export type Identity = {nodeId: string; owner: boolean};
export type { Context };
export type Op = (params: unknown, conn: Connection) => unknown | Promise<unknown>;

export class Connection {
  readonly ctx: Context;
  readonly identity: Identity;
  #write: (line: string) => void;
  #ops: Map<string, Op>;
  #reader: LineReader;
  #closed = false;

  constructor(ctx: Context, identity: Identity, write: (line: string) => void, ops: Map<string, Op> = new Map()) {
    this.ctx = ctx;
    this.identity = identity;
    this.#write = write;
    this.#ops = ops;
    this.#reader = new LineReader(line => this.#onLine(line));
  }

  get closed() { return this.#closed; }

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
  }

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
      const op = this.#ops.get(method);
      if (!op) throw new PappaiError('pappai.not_found', `Unknown operation: ${method}`);
      const value = op(params ?? {}, this);
      const result = value instanceof Promise ? await value : value;
      if (id !== undefined) this.#send({id, result: result ?? {}});
    } catch (e) {
      if (id !== undefined) this.#send({id, error: toError(e)});
    }
  }
}

export function toError(e: unknown) {
  if (e instanceof PappaiError) return e.toJSON();
  console.error('[pappai] operation failed:', e);
  return {code: 'pappai.failed', message: 'Internal error'};
}
