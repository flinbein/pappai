// Terminals of the panel (/api/ws/terminal). A terminal started with `keep` outlives its socket: a phone cuts the
// connections of a browser in the background within seconds. The panel attaches again with the ID it chose and says how
// much it has received; the log gives it the rest. See docs/dev/web.md, "Terminals without a socket".
import { Duplex, PassThrough, Writable } from 'node:stream';
import type { WebSocket } from 'ws';
import type { Identity } from './connection.ts';
import type { Context } from './context.ts';
import { launch } from './process.ts';
import { PappaiError } from './protocol.ts';
import { PTY_FORWARD, terminalArgv, terminalControl, terminalSize } from './terminal.ts';
import { terminalTransfers, type TerminalTransfers } from './transfers.ts';

export type KeepLimits = {
  ms: number;        // how long a terminal lives without a socket
  graceMs: number;   // a shorter interruption does not count for max
  max: number;       // terminals without a socket per account
  logBytes: number;  // the output kept per terminal
  ackMs: number;     // how long the panel may take to confirm the end of the program
};
const KEEP: KeepLimits = {ms: 30 * 60_000, graceMs: 60_000, max: 5, logBytes: 1024 * 1024, ackMs: 10_000};
const ITEM_COST = 64;   // what a log item takes beside its data, so that many tiny ones stay bounded
export const identityLost = {code: 'pappai.permission_denied', message: 'The session or identity is no longer valid'};

// What the terminal sent, in order. A position counts one for a text frame and its length for binary data.
class OutputLog {
  #items: {at: number; data: Buffer | string}[] = [];
  #cost = 0;
  #end = 0;
  #limit: number;
  constructor(limit: number) { this.#limit = limit; }
  push(data: Buffer | string): void {
    this.#items.push({at: this.#end, data});
    this.#end += typeof data === 'string' ? 1 : data.length;
    this.#cost += data.length + ITEM_COST;
    while (this.#cost > this.#limit && this.#items.length > 1) this.#cost -= this.#items.shift()!.data.length + ITEM_COST;
  }
  since(position: number): {from: number; items: (Buffer | string)[]} {
    if (!Number.isSafeInteger(position) || position < 0 || position > this.#end) throw new PappaiError('pappai.invalid_input', 'received is not a position in this terminal');
    const from = Math.max(position, this.#items[0]?.at ?? this.#end);
    const items = this.#items.flatMap(({at, data}) => at >= from ? [data] : typeof data !== 'string' && at + data.length > from ? [data.subarray(from - at)] : []);
    return {from, items};
  }
}

export class WebTerminal {
  #ctx: Context;
  #identity: Identity;
  #valid: () => boolean;
  #ws: WebSocket | undefined;
  #keep: string | undefined;
  #limits: KeepLimits;
  #log: OutputLog | undefined;
  #abort = new AbortController();
  #input = new PassThrough();
  #control = terminalControl();
  #transfers: TerminalTransfers;
  #check: NodeJS.Timeout;
  #expire: NodeJS.Timeout | undefined;
  #grace: NodeJS.Timeout | undefined;
  #ack: NodeJS.Timeout | undefined;
  #usedAt = performance.now();
  #background = false;   // without a socket for longer than the grace time
  #done = false;         // the program ended; the log still tells how
  #dropped = false;

  // start: the content of the {"start": …} frame. valid: whether the identity still holds; asked every few seconds.
  constructor(ctx: Context, identity: Identity, ws: WebSocket, start: any, valid: () => boolean) {
    const size = terminalSize(start);
    const argv = Array.isArray(start.argv) && start.argv.length ? start.argv : [];
    const cwd = start.cwd ?? '';
    if (typeof cwd !== 'string' || cwd.includes('\0') || (cwd && !cwd.startsWith('/'))) throw new PappaiError('pappai.invalid_input', 'cwd is an absolute path');
    const {keep} = start, kept = ctx.webTerminals ??= new Map();
    if (keep !== undefined && (typeof keep !== 'string' || !/^[\w-]{16,64}$/.test(keep) || kept.has(keep))) throw new PappaiError('pappai.invalid_input', 'keep is a new random ID of 16 to 64 letters, digits, _ and -');
    this.#ctx = ctx;
    this.#identity = identity;
    this.#ws = ws;
    this.#valid = valid;
    this.#limits = {...KEEP, ...ctx.keepTerminals};
    if (keep !== undefined) {
      this.#keep = keep;
      this.#log = new OutputLog(this.#limits.logBytes);
      kept.set(keep, this);
    }
    this.#check = setInterval(() => { if (!this.#valid()) this.#refuse(); }, ctx.webCheckMs ?? 5000);
    this.#transfers = terminalTransfers(ctx, identity, frame => this.#send(JSON.stringify(frame)), this.#abort.signal);
    const output = new Writable({write: (chunk, _e, cb) => { this.#send(Buffer.from(chunk)); cb(); }});
    const term = Duplex.from({readable: this.#input, writable: output});
    launch(ctx, identity, terminalArgv(argv, size, cwd), {env: {TERM: 'xterm-256color'}, rpc: true, terminal: this.#transfers, signal: this.#abort.signal,
      stdio: {stdin: term, stdout: term}, trustedForward: [PTY_FORWARD], channel: this.#control.channel})
      .then(exit => this.#finish({exit}), e => this.#finish({error: e instanceof PappaiError ? e.toJSON() : {code: 'pappai.failed', message: 'Cannot start the terminal'}}));
  }

  // A new socket of the same session and identity takes the terminal over.
  static attach(ctx: Context, identity: Identity, ws: WebSocket, request: any, valid: () => boolean): WebTerminal {
    const term = ctx.webTerminals?.get(request?.id);
    const own = term && term.#identity.session === identity.session && term.#identity.nodeId === identity.nodeId && term.#identity.owner === identity.owner;
    if (!own) throw new PappaiError('pappai.not_found', 'The terminal ended while it was disconnected');
    const {from, items} = term.#log!.since(request.received);
    const old = term.#ws;
    term.#ws = ws;
    term.#valid = valid;
    old?.terminate();
    term.#background = false;
    clearTimeout(term.#expire);
    clearTimeout(term.#grace);
    ws.send(JSON.stringify({attached: {from}}));
    for (const item of items) ws.send(item, {binary: typeof item !== 'string'});
    if (term.#done) term.#awaitEnd();
    return term;
  }

  input(ws: WebSocket, data: Buffer): void {
    if (ws !== this.#ws || this.#done) return;
    this.#usedAt = performance.now();
    this.#input.write(data);
  }

  // A text frame of the panel.
  frame(ws: WebSocket, m: any): void {
    if (ws !== this.#ws) return;
    if (m?.end) { this.#drop(); ws.close(); }
    else if (!this.#transfers.frame(m) && m?.resize) this.#control.resize(terminalSize(m.resize));
  }

  // The socket closed. Only {"end": true} tells that the person closed the terminal: proxies change close codes.
  lost(ws: WebSocket): void {
    if (ws !== this.#ws) return;
    this.#ws = undefined;
    if (this.#dropped) return;
    if (!this.#keep) { this.#drop(); return; }
    this.#expire = setTimeout(() => this.#drop(), this.#limits.ms);
    this.#grace = setTimeout(() => { this.#background = true; this.#trim(); }, this.#limits.graceMs);
    this.#expire.unref();
    this.#grace.unref();
  }

  // Ends the terminals over the limit: finished ones first, then those not typed into for the longest time.
  #trim(): void {
    const mine = [...this.#ctx.webTerminals!.values()].filter(t => t.#background && t.#identity.account === this.#identity.account)
      .sort((a, b) => Number(b.#done) - Number(a.#done) || a.#usedAt - b.#usedAt);
    for (const t of mine.slice(0, Math.max(0, mine.length - this.#limits.max))) t.#drop();
  }

  #send(data: Buffer | string): void {
    if (this.#dropped) return;
    this.#log?.push(data);
    if (this.#ws?.readyState === this.#ws?.OPEN) this.#ws?.send(data, {binary: typeof data !== 'string'});
  }

  // The program ended. The panel of a kept terminal confirms that it has everything with {"end": true}: the socket may be
  // dead without our knowing it. Until then the terminal stays, as one without a socket.
  #finish(frame: object): void {
    if (this.#dropped) return;
    this.#send(JSON.stringify(frame));
    this.#done = true;
    if (this.#keep) this.#awaitEnd();
    else { this.#ws?.close(); this.#drop(); }
  }

  #awaitEnd(): void {
    const ws = this.#ws;
    clearTimeout(this.#ack);
    if (ws) this.#ack = setTimeout(() => ws.terminate(), this.#limits.ackMs);
  }

  #refuse(): void {
    const ws = this.#ws;
    this.#drop();
    if (ws?.readyState === ws?.OPEN) { ws?.send(JSON.stringify({error: identityLost})); ws?.close(); }
  }

  #drop(): void {
    if (this.#dropped) return;
    this.#dropped = true;
    clearInterval(this.#check);
    clearTimeout(this.#expire);
    clearTimeout(this.#grace);
    clearTimeout(this.#ack);
    if (this.#keep) this.#ctx.webTerminals!.delete(this.#keep);
    this.#log = undefined;
    this.#abort.abort();
    this.#input.end();
  }
}
