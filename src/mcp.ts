// The MCP adapter: MCP (JSON-RPC 2.0) outside, the pappai protocol inside. One session wraps one in-process
// connection with the session's identity; the same code serves `pappai mcp` (stdio through a socket) and /api/mcp.
import { randomUUID } from 'node:crypto';
import { Duplex, PassThrough, Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { Connection, type Identity } from './connection.ts';
import { leaseForPaths } from './call-lease.ts';
import type { Context } from './context.ts';
import { builtinOps } from './ops.ts';
import { PappaiError } from './protocol.ts';
import { terminalOf } from './transfers.ts';

const MAX_WAIT = 25_000;
const MAX_LINES = 1000;
const MAX_DATA = 4 * 1024 * 1024;
const FINISHED_TTL = 10 * 60_000;   // a finished stream nobody reads is released after this
type Rpc = {jsonrpc?: string; id?: string | number | null; method?: string; params?: any};

class StreamState {
  lines: unknown[] = [];
  dropped = 0;
  data = '';
  closed = false;
  delivered = false;   // the final read happened; the stream can be released
  result: unknown;
  error: unknown;
  requestId?: number;
  input?: PassThrough;
  // One decoder per channel: a character split across chunks of stdout is not broken by stderr in between.
  // Invalid UTF-8 becomes U+FFFD.
  #decoders = new Map<string, StringDecoder>();
  #waiters: (() => void)[] = [];
  push(line: unknown) {
    if (this.lines.length >= MAX_LINES) this.dropped++; else this.lines.push(line);
    this.wake();
  }
  write(chunk: Buffer, channel = 'stdout') {
    let decoder = this.#decoders.get(channel);
    if (!decoder) this.#decoders.set(channel, decoder = new StringDecoder('utf8'));
    // Output beyond the buffer limit is dropped and counted.
    if (this.data.length < MAX_DATA) this.data += decoder.write(chunk); else this.dropped += chunk.length;
    this.wake();
  }
  finish(reply: {result?: unknown; error?: unknown}) {
    for (const d of this.#decoders.values()) this.data += d.end();
    this.closed = true;
    this.result = reply.result;
    this.error = reply.error;
    this.wake();
  }
  onChange(fn: () => void) { this.#waiters.push(fn); }
  wake() { for (const w of this.#waiters.splice(0)) w(); }
  ready() { return this.lines.length > 0 || this.dropped > 0 || this.data.length > 0 || this.closed; }
  async read(waitMs: number) {
    if (!this.ready() && waitMs > 0) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(waitMs, MAX_WAIT));
        this.#waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    const out: Record<string, unknown> = {};
    if (this.requestId === undefined) {
      out.lines = this.lines.splice(0);
      if (this.dropped) { (out.lines as unknown[]).push({dropped: this.dropped}); this.dropped = 0; }
    } else {
      out.data = this.data;
      this.data = '';
      if (this.dropped) { out.dropped = this.dropped; this.dropped = 0; }
      out.closed = this.closed;
      if (this.closed) { Object.assign(out, this.error ? {error: this.error} : {result: this.result}); this.delivered = true; }
    }
    return out;
  }
}

const text = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v || /\p{Cc}/u.test(v)) throw new PappaiError('pappai.invalid_input', `${name} is a text of one line`, {path: `/${name}`});
  return v;
};
const absolute = (v: unknown, name: string): string => {
  if (!text(v, name).startsWith('/')) throw new PappaiError('pappai.invalid_input', `${name} is an absolute path`, {path: `/${name}`});
  return v as string;
};

const str = {type: 'string'};
const obj = (properties: Record<string, object>, required: string[] = []) => ({type: 'object', properties, required, additionalProperties: false});
const pixels = {pixelWidth: {type: 'integer'}, pixelHeight: {type: 'integer'}};
const size = obj({rows: {type: 'integer'}, cols: {type: 'integer'}, ...pixels}, ['rows', 'cols']);
export const TOOLS = [
  {name: 'pappai_me', description: 'The identity of this session.', inputSchema: obj({}), annotations: {readOnlyHint: true}},
  {name: 'pappai_discover', description: 'Nodes visible to this session, under node (default ~).', inputSchema: obj({node: str, description: {type: 'boolean'}}), annotations: {readOnlyHint: true}},
  {name: 'pappai_help', description: 'The catalog of a node: documents, methods and events, system ($.…) and application, keyed by name with type, version and description. ' +
    'Without features it is a compact index of top-level entries; "provides" counts what is below. Drill down with features: a name, "x.*" (one level), "x.**" (all levels), a list of them or true (everything). ' +
    'schema: true adds input/result/data schemas and hints: what a part of a value looks like, checked by the method itself and not by pappai. doc: true the markdown docs, description: false drops descriptions. ' +
    'Choose by names and descriptions first, and ask for schema and doc only of the methods that you are about to call: for all of them at once the answer can be very large.',
    inputSchema: obj({node: str, features: {anyOf: [{type: 'boolean'}, str, {type: 'array', items: str}]}, schema: {type: 'boolean'}, doc: {type: 'boolean'}, description: {type: 'boolean'}}, ['node']), annotations: {readOnlyHint: true}},
  {name: 'pappai_call', description: 'Calls a method of a node and returns its result. version, when given, must match the version that help shows. ' +
    'A method whose help shows lease accepts files for the time of the call: list absolute paths in read or write; lease gives the lease object {files?, rpc?, exec?, delegate?} itself. timeoutMs shortens the time limit of the method; ' +
    'restrictPermissions lists nodes that must be allowed to make this call too.',
    inputSchema: obj({node: str, method: str, input: {}, version: str, read: {type: 'array', items: str}, write: {type: 'array', items: str}, lease: {type: 'object'},
      timeoutMs: {type: 'integer', minimum: 1}, restrictPermissions: {type: 'array', items: str}}, ['node', 'method'])},
  {name: 'pappai_stream_open', description: 'Calls a streaming method; read and write it with the pappai_stream_* tools.', inputSchema: obj({node: str, method: str, input: {}, terminal: size}, ['node', 'method'])},
  {name: 'pappai_exec', description: 'Runs a process (or a terminal) in this session\'s sandbox; returns a streamId.', inputSchema: obj({argv: {type: 'array', items: str}, cwd: str, env: {type: 'object'}, terminal: size}, ['argv']), annotations: {destructiveHint: true}},
  {name: 'pappai_subscribe', description: 'Subscribes to events; read them with pappai_stream_read.', inputSchema: obj({node: {}, events: {}}), annotations: {readOnlyHint: true}},
  {name: 'pappai_stream_read', description: 'Reads what a stream produced, waiting up to waitMs (at most 25000) for something new.', inputSchema: obj({streamId: str, waitMs: {type: 'integer'}}, ['streamId']), annotations: {readOnlyHint: true}},
  {name: 'pappai_stream_write', description: 'Writes text to a stream\'s input.', inputSchema: obj({streamId: str, data: str}, ['streamId', 'data'])},
  {name: 'pappai_stream_resize', description: 'Changes the size of a stream\'s terminal.', inputSchema: obj({streamId: str, rows: {type: 'integer'}, cols: {type: 'integer'}, ...pixels}, ['streamId', 'rows', 'cols'])},
  {name: 'pappai_stream_close_input', description: 'Closes a stream\'s input.', inputSchema: obj({streamId: str}, ['streamId'])},
  {name: 'pappai_stream_cancel', description: 'Cancels a stream\'s call or process, or ends a subscription.', inputSchema: obj({streamId: str}, ['streamId'])},
  {name: 'pappai_send_file', description: 'Offers a file to the user and waits until they save or decline it. The offer appears at the bottom of their web terminal, below its output: tell them before the call to look there. path: absolute.', inputSchema: obj({path: str, name: {type: 'string', description: 'Another name for the saved file.'}}, ['path']), annotations: {readOnlyHint: true}},
  {name: 'pappai_request_file', description: 'Asks the user for a file, or with multiple for one or more files, waits for their choice, saves the files in folder under their own names and returns {files: [paths]}. The request appears at the bottom of their web terminal, below its output: tell them before the call to look there.',
    inputSchema: obj({folder: {type: 'string', description: 'Absolute; created when missing.'}, prompt: {type: 'string', description: 'What you ask for, shown to the user.'}, multiple: {type: 'boolean'}, overwrite: {type: 'boolean', description: 'Replace files of the same names; otherwise they are an error.'}}, ['folder', 'prompt'])},
];

// Only for a session whose lease was lent to a call on a terminal of the panel; the others do not see them.
const FILE_TOOLS = new Set(['pappai_send_file', 'pappai_request_file']);

export class McpSession {
  readonly ctx: Context;
  readonly conn: Connection;
  #n = 0;
  #tools = TOOLS;
  #pending = new Map<number, (m: any) => void>();
  #streams = new Map<string, StreamState>();
  #asking = new Map<unknown, number>();   // MCP request → the process that waits for the person

  constructor(ctx: Context, identity: Identity) {
    this.ctx = ctx;
    this.conn = new Connection(ctx, identity, line => this.#onLine(line), builtinOps);
    ctx.bus.attach(this.conn);
    // A connection closed by the controller (a stopped USER, a revoked lease) fails what waits instead of hanging.
    this.conn.onClose(() => { for (const [id, resolve] of [...this.#pending]) { this.#pending.delete(id); resolve({id, error: this.#closedError()}); } });
  }

  #closedError() {
    try { this.ctx.users.check(this.conn.identity); } catch (e: any) { return e.toJSON(); }
    return {code: 'pappai.cancelled', message: 'The session is closed'};
  }

  close() { this.conn.close(); }

  #offered() { return terminalOf(this.ctx, this.conn.identity) ? this.#tools : this.#tools.filter(t => !FILE_TOOLS.has(t.name)); }
  waitsForPerson(m: Rpc) { return m?.method === 'tools/call' && FILE_TOOLS.has(m.params?.name); }

  // upload or download in the sandbox of the session, which asks in the terminal. Returns what it printed.
  async #transfer(argv: string[], id: unknown): Promise<string> {
    const streamId = this.#withStreams('run', {argv, rpc: true}, ['stdout', 'stderr']);
    const s = this.#streams.get(streamId)!;
    if (id !== undefined) this.#asking.set(id, s.requestId!);
    try { while (!s.closed) await new Promise<void>(resolve => s.onChange(resolve)); } finally { this.#asking.delete(id); this.#streams.delete(streamId); }
    if (s.error) throw Object.assign(new Error('failed'), {pappai: s.error});
    if ((s.result as {exitCode: number | null}).exitCode === 0) return s.data;
    const message = s.data.trim().replace(/^error: /, '');
    throw message === 'cancelled' ? new PappaiError('pappai.cancelled', 'The user declined, or the terminal was closed') : new PappaiError('pappai.failed', message || 'The transfer was stopped');
  }

  #onLine(line: string) {
    const m = JSON.parse(line);
    if (m.method === '$.event') {
      for (const id of m.params.subscriptionIds ?? []) this.#streams.get(id)?.push(m.params);
      return;
    }
    if (typeof m.id === 'number') { this.#pending.get(m.id)?.(m); this.#pending.delete(m.id); }
  }

  #send(method: string, params: unknown): {id: number; reply: Promise<any>} {
    const id = ++this.#n;
    if (this.conn.closed) return {id, reply: Promise.resolve({id, error: this.#closedError()})};
    const reply = new Promise<any>(resolve => this.#pending.set(id, resolve));
    this.conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
    return {id, reply};
  }

  async request(method: string, params: unknown): Promise<unknown> {
    const m = await this.#send(method, params).reply;
    if (m.error) throw Object.assign(new Error(m.error.message ?? m.error.code), {pappai: m.error});
    return m.result;
  }

  // Switches the session to a lease (or, for an owner, to any node), as the `as` operation does.
  async as(node: string, tag?: unknown) { return this.request('as', {node, ...(tag !== undefined ? {tag} : {})}) as Promise<any>; }

  // Offers only the named tools from here on.
  limitTools(names: unknown) {
    if (!Array.isArray(names) || !names.every(n => typeof n === 'string')) throw new PappaiError('pappai.invalid_input', 'tools is a list of tool names');
    const unknown = names.find(n => !TOOLS.some(t => t.name === n));
    if (unknown !== undefined) throw new PappaiError('pappai.invalid_input', `Unknown tool: ${unknown}`);
    this.#tools = TOOLS.filter(t => names.includes(t.name));
  }

  // Opens the streams of a call or run in-process: input from the session, output into the stream state.
  #withStreams(method: string, params: Record<string, unknown>, channels: string[]): string {
    const streamId = randomUUID();
    const state = new StreamState();
    const key = randomUUID() + randomUUID();
    state.input = new PassThrough();
    // The controller destroys a stream's sockets when the call ends; an input left open then aborts, which is not an error.
    state.input.on('error', () => {});
    const {id, reply} = this.#send(method, {...params, streamKey: key, streams: channels});
    state.requestId = id;
    this.#streams.set(streamId, state);
    const listener = {nodeId: this.conn.identity.nodeId, owner: this.conn.identity.owner};
    for (const channel of channels) {
      const readable = channel === 'stdin' || channel === 'terminal' ? state.input : Readable.from([]);
      const writable = channel === 'stdin' ? new Writable({write: (_c, _e, cb) => cb()}) : new Writable({write: (chunk, _e, cb) => { state.write(chunk as Buffer, channel); cb(); }});
      const duplex = Duplex.from({readable, writable});
      duplex.on('error', () => {});
      this.ctx.streams.accept(duplex as never, listener, {key, channel});
    }
    reply.then(m => {
      state.finish(m);
      setTimeout(() => { if (this.#streams.get(streamId) === state) this.#streams.delete(streamId); }, FINISHED_TTL).unref();
    });
    return streamId;
  }

  async #tool(name: string, a: any, id?: unknown): Promise<unknown> {
    const stream = () => {
      const s = this.#streams.get(String(a.streamId));
      if (!s) throw Object.assign(new Error('No such stream'), {pappai: {code: 'pappai.not_found', message: 'No such stream'}});
      return s;
    };
    if (TOOLS.some(t => t.name === name) && !this.#offered().some(t => t.name === name)) throw new PappaiError('pappai.permission_denied', 'The tool is not enabled');
    switch (name) {
      case 'pappai_me': return this.request('me', {});
      case 'pappai_discover': return this.request('discover', {...(a.node ? {node: a.node} : {}), ...(a.description ? {description: true} : {})});
      case 'pappai_help': return this.request('help', {node: a.node, ...Object.fromEntries(['features', 'schema', 'doc', 'description'].filter(k => a[k] !== undefined).map(k => [k, a[k]]))});
      case 'pappai_call': {
        const lease = await leaseForPaths((m, p) => this.request(m, p), a.read, a.write, a.lease);
        return this.request('call', {node: a.node, method: a.method, input: a.input ?? {}, ...(a.version !== undefined ? {version: a.version} : {}), ...(lease !== undefined ? {lease} : {}),
          ...(a.timeoutMs !== undefined ? {timeoutMs: a.timeoutMs} : {}), ...(a.restrictPermissions !== undefined ? {restrictPermissions: a.restrictPermissions} : {})});
      }
      case 'pappai_stream_open':
        return {streamId: this.#withStreams('call', {node: a.node, method: a.method, input: a.input ?? {}, ...(a.terminal ? {terminal: a.terminal} : {})},
          a.terminal ? ['terminal'] : ['stdin', 'stdout'])};
      case 'pappai_exec':
        return {streamId: this.#withStreams('run', {argv: a.argv, ...(a.cwd ? {cwd: a.cwd} : {}), ...(a.env ? {env: a.env} : {}), ...(a.terminal ? {terminal: a.terminal} : {})},
          a.terminal ? ['terminal'] : ['stdin', 'stdout', 'stderr'])};
      case 'pappai_subscribe': {
        const streamId = randomUUID();
        this.#streams.set(streamId, new StreamState());
        await this.request('subscriptions.add', {subscriptions: [{id: streamId, ...(a.node !== undefined ? {node: a.node} : {}), ...(a.events !== undefined ? {events: a.events} : {})}]});
        return {streamId};
      }
      case 'pappai_stream_read': {
        const s = stream();
        const out = await s.read(Number.isInteger(a.waitMs) ? a.waitMs : 0);
        if (s.delivered && this.#streams.get(String(a.streamId)) === s) this.#streams.delete(String(a.streamId));
        return out;
      }
      case 'pappai_send_file':
        await this.#transfer(['download', ...(a.name === undefined ? [] : ['--name', text(a.name, 'name')]), '--', absolute(a.path, 'path')], id);
        return {};
      case 'pappai_request_file': {
        const out = await this.#transfer(['upload', '-d', ...(a.multiple === true ? [] : ['--single']), ...(a.overwrite === true ? ['--force'] : []), '--prompt', text(a.prompt, 'prompt'), '--', absolute(a.folder, 'folder')], id);
        return {files: out.split('\n').filter(Boolean)};
      }
      case 'pappai_stream_write': stream().input?.write(String(a.data)); return {};
      case 'pappai_stream_close_input': stream().input?.end(); return {};
      case 'pappai_stream_resize': return this.request('resize', {id: stream().requestId, rows: a.rows, cols: a.cols, ...(a.pixelWidth !== undefined ? {pixelWidth: a.pixelWidth} : {}), ...(a.pixelHeight !== undefined ? {pixelHeight: a.pixelHeight} : {})});
      case 'pappai_stream_cancel': {
        const s = stream();
        if (s.requestId === undefined) { await this.request('subscriptions.delete', {ids: [String(a.streamId)]}); this.#streams.delete(String(a.streamId)); return {}; }
        return this.request('cancel', {id: s.requestId});
      }
    }
    throw Object.assign(new Error('Unknown tool'), {pappai: {code: 'pappai.not_found', message: `Unknown tool ${name}`}});
  }

  // One JSON-RPC message in, its response out (undefined for notifications).
  async handle(m: Rpc): Promise<object | undefined> {
    const reply = (body: object) => m.id === undefined || m.id === null ? undefined : {jsonrpc: '2.0', id: m.id, ...body};
    switch (m.method) {
      case 'initialize':
        return reply({result: {protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '2025-06-18',
          capabilities: {tools: {}}, serverInfo: {name: 'pappai', version: '2'}}});
      case 'notifications/initialized': return undefined;
      case 'notifications/cancelled': {
        const asking = this.#asking.get(m.params?.requestId);
        if (asking !== undefined) this.conn.cancel(asking);
        return undefined;
      }
      case 'ping': return reply({result: {}});
      case 'tools/list': return reply({result: {tools: this.#offered()}});
      case 'tools/call': {
        try {
          const value = await this.#tool(String(m.params?.name), m.params?.arguments ?? {}, m.id);
          return reply({result: {content: [{type: 'text', text: JSON.stringify(value)}]}});
        } catch (e: any) {
          const error = e?.pappai ?? (e instanceof PappaiError ? e.toJSON() : undefined) ?? {code: 'pappai.failed', message: 'Internal error'};
          return reply({result: {content: [{type: 'text', text: JSON.stringify(error)}], isError: true}});
        }
      }
    }
    return reply({error: {code: -32601, message: `Unknown method ${m.method}`}});
  }
}
