// Byte streams: a separate connection to a pappai socket whose first line is {"stream": {"key", "channel"}}.
// A request names an unguessable key; the hub pairs the incoming connections with it.
import type { Socket } from 'node:net';
import { PappaiError } from './protocol.ts';

type Pending = {owner: (channel: string) => string[]; channels: Set<string>; sockets: Map<string, Socket>; resolve: (m: Map<string, Socket>) => void; timer: NodeJS.Timeout};

export class StreamHub {
  #pending = new Map<string, Pending>();

  // owner: the identities whose sockets may connect the streams (a lease connection: the lease and its holder).
  // An object gives each channel its own ones.
  // signal: the request ended (its connection closed or it was cancelled); the expectation and its sockets go at once.
  expect(key: string, owner: string | string[] | Record<string, string[]>, channels: string[], timeoutMs: number, signal?: AbortSignal): Promise<Map<string, Socket>> {
    if (typeof key !== 'string' || key.length < 16) throw new PappaiError('pappai.invalid_input', 'streamKey must be at least 16 characters');
    if (this.#pending.has(key)) throw new PappaiError('pappai.invalid_input', 'streamKey is already in use');
    if (!channels.length) return Promise.resolve(new Map());
    if (signal?.aborted) return Promise.reject(new PappaiError('pappai.cancelled', 'The request ended'));
    return new Promise((resolve, reject) => {
      const drop = (error: PappaiError) => {
        const p = this.#pending.get(key);
        if (!p || p.timer !== timer) return;
        clearTimeout(timer);
        this.#pending.delete(key);
        signal?.removeEventListener('abort', onAbort);
        for (const s of p.sockets.values()) s.destroy();
        reject(error);
      };
      const onAbort = () => drop(new PappaiError('pappai.cancelled', 'The request ended'));
      const timer = setTimeout(() => drop(new PappaiError('pappai.timeout', 'The streams were not connected in time')), timeoutMs);
      signal?.addEventListener('abort', onAbort, {once: true});
      this.#pending.set(key, {owner: channel => typeof owner === 'string' ? [owner] : Array.isArray(owner) ? owner : owner[channel] ?? [], channels: new Set(channels), sockets: new Map(), timer,
        resolve: m => { signal?.removeEventListener('abort', onAbort); resolve(m); }});
    });
  }

  get pending(): number { return this.#pending.size; }

  // Returns false when nothing waits for this stream; the caller then closes the socket. A stream must arrive on a socket
  // of the same identity, or on an owner socket (whose connections may act as any node).
  accept(socket: Socket, listener: {nodeId: string; owner: boolean}, header: {key?: unknown; channel?: unknown}): boolean {
    const p = typeof header.key === 'string' ? this.#pending.get(header.key) : undefined;
    if (!p || typeof header.channel !== 'string' || !p.channels.has(header.channel) || (!p.owner(header.channel).includes(listener.nodeId) && !listener.owner) || p.sockets.has(header.channel)) return false;
    p.sockets.set(header.channel, socket);
    if (p.sockets.size === p.channels.size) {
      clearTimeout(p.timer);
      this.#pending.delete(header.key as string);
      p.resolve(p.sockets);
    }
    return true;
  }
}
