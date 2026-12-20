// Byte streams: a separate connection to a pappai socket whose first line is {"stream": {"key", "channel"}}.
// A request names an unguessable key; the hub pairs the incoming connections with it.
import type { Socket } from 'node:net';
import { PappaiError } from './protocol.ts';

type Pending = {owner: string[]; channels: Set<string>; sockets: Map<string, Socket>; resolve: (m: Map<string, Socket>) => void; timer: NodeJS.Timeout};

export class StreamHub {
  #pending = new Map<string, Pending>();

  // owner: the identities whose sockets may connect the streams (a lease connection: the lease and its holder).
  expect(key: string, owner: string | string[], channels: string[], timeoutMs: number): Promise<Map<string, Socket>> {
    if (typeof key !== 'string' || key.length < 16) throw new PappaiError('pappai.invalid_input', 'streamKey must be at least 16 characters');
    if (this.#pending.has(key)) throw new PappaiError('pappai.invalid_input', 'streamKey is already in use');
    if (!channels.length) return Promise.resolve(new Map());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const p = this.#pending.get(key);
        this.#pending.delete(key);
        for (const s of p?.sockets.values() ?? []) s.destroy();
        reject(new PappaiError('pappai.timeout', 'The streams were not connected in time'));
      }, timeoutMs);
      this.#pending.set(key, {owner: Array.isArray(owner) ? owner : [owner], channels: new Set(channels), sockets: new Map(), resolve, timer});
    });
  }

  // Returns false when nothing waits for this stream; the caller then closes the socket. A stream must arrive on a socket
  // of the same identity, or on an owner socket (whose connections may act as any node).
  accept(socket: Socket, listener: {nodeId: string; owner: boolean}, header: {key?: unknown; channel?: unknown}): boolean {
    const p = typeof header.key === 'string' ? this.#pending.get(header.key) : undefined;
    if (!p || (!p.owner.includes(listener.nodeId) && !listener.owner) || typeof header.channel !== 'string' || !p.channels.has(header.channel) || p.sockets.has(header.channel)) return false;
    p.sockets.set(header.channel, socket);
    if (p.sockets.size === p.channels.size) {
      clearTimeout(p.timer);
      this.#pending.delete(header.key as string);
      p.resolve(p.sockets);
    }
    return true;
  }
}
