// The application runtime of the built-in controller: status, handlers and calls.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, type Duplex, type Readable, type Writable } from 'node:stream';
import { Ajv, type ValidateFunction } from 'ajv';
import { authorize } from './authorize.ts';
import { Connection, type Context, type Op } from './connection.ts';
import { contractOf, validateManifest, type Feature, type Handler, type Manifest } from './manifest.ts';
import { launch } from './process.ts';
import { LineReader, PappaiError, encode } from './protocol.ts';
import { matchesName } from './rules.ts';
import { selects } from './selectors.ts';
import { privateTmp } from './sandbox.ts';
import { readSecret, setSecret } from './secrets.ts';
import { resolveArgs, resolveString, type Scope } from './substitute.ts';

export type CallInfo = {id: string; method: string; from: string; lease: string | null; holder: string | null; streams: Record<string, boolean>};
export type CallOptions = {from: string; signal?: AbortSignal; stdio?: {stdin?: Readable; stdout?: Writable}};

const ajv = new Ajv({strict: false, addUsedSchema: false, unicodeRegExp: false});
const validators = new WeakMap<object, ValidateFunction>();
function check(schema: object | undefined, value: unknown, code: string, what: string) {
  if (!schema) return;
  let fn = validators.get(schema);
  if (!fn) validators.set(schema, fn = ajv.compile(schema));
  if (!fn(value)) {
    const e = fn.errors![0];
    throw new PappaiError(code, `The ${what} does not match the schema${e.instancePath ? ' at ' + e.instancePath : ''}: ${e.message}`);
  }
}

// An error thrown by a method keeps its code unless it claims to be a controller error.
function methodError(err: unknown): PappaiError {
  const e = err as {code?: unknown; message?: unknown; data?: unknown};
  if (!e || typeof e.code !== 'string' || !/^[a-z0-9_.-]+$/i.test(e.code) || e.code.startsWith('pappai.'))
    return new PappaiError('pappai.failed', 'The method returned an invalid error');
  return new PappaiError(e.code, typeof e.message === 'string' ? e.message : undefined, e.data);
}

type Running = {abort: AbortController};
type Slot = {active: number; waiting: {start: () => void; drop: (e: PappaiError) => void}[]};
type Persistent = {pending: Map<string, {resolve: (v: unknown) => void; reject: (e: PappaiError) => void}>; send: (m: object) => void; stop: () => void};
const DEFAULT_TIMEOUT = 300_000;

export class AppsRuntime {
  readonly ctx: Context;
  #calls = new Map<string, Set<Running>>();
  #slots = new Map<string, Slot>();
  #layers = new Map<string, Manifest>();        // run-time changes made with update, until the app restarts
  #persistent = new Map<string, Persistent>();
  #starting = new Map<string, Promise<Persistent>>();
  #callStreams = new Map<string, {app: string; stdin?: Readable; stdout?: Writable; ended: Promise<void>[]; opened?: () => void}>();

  #ops: Map<string, Op>;

  // ops: the built-in connection operations, also available on a persistent handler's channel.
  constructor(ctx: Context, ops: Map<string, Op> = new Map()) {
    this.ctx = ctx;
    this.#ops = ops;
    ctx.bus.listen((from, name, data, snap) => this.#onEvent(from, name, data, snap));
    for (const r of ctx.db.prepare("SELECT id FROM nodes WHERE type = 'app' AND status = 'running'").all() as {id: string}[]) this.#autorun(r.id);
  }

  // The manifest in effect: the configured one with run-time changes on top.
  effective(app: string): Manifest | null {
    return this.#layers.get(app) ?? (this.ctx.tree.app(app).manifest as Manifest | null);
  }

  #manifest(app: string): Manifest {
    const a = this.ctx.tree.app(app);
    if (!a.manifest) throw new PappaiError('pappai.invalid_input', 'The app is not configured');
    return a.manifest as Manifest;
  }

  status(app: string) { const a = this.ctx.tree.app(app); return {status: a.status, reason: a.reason}; }

  #set(app: string, status: string, reason: string | null = null) {
    this.ctx.tree.setStatus(app, status, reason);
    this.ctx.bus.emit(app, '$.lifecycle.changed', {status, ...(reason ? {reason} : {})});
  }

  start(app: string) {
    this.#manifest(app);
    const {status} = this.status(app);
    if (status === 'running') return {status};
    if (status === 'stopping') throw new PappaiError('pappai.invalid_input', 'The app is stopping');
    this.#layers.delete(app);
    this.ctx.tree.setContract(app, contractOf(this.#manifest(app)));
    this.#set(app, 'running');
    this.#autorun(app);
    return {status: 'running'};
  }

  #autorun(app: string) {
    const m = this.effective(app);
    for (const [name, h] of Object.entries(m?.handlers ?? {})) if (h.persistent && h.autorun) this.#ensure(app, name, h).catch(() => {});
  }

  stop(app: string, status: 'stopped' | 'error' = 'stopped', reason: string | null = null) {
    const current = this.status(app).status;
    if (current === 'unconfigured') throw new PappaiError('pappai.invalid_input', 'The app is not configured');
    if (current === 'stopped' && status === 'stopped') return {status};
    this.#set(app, 'stopping', status === 'error' ? 'error' : null);
    const stopped = new PappaiError('pappai.app_stopped', 'The app stopped');
    for (const r of this.#calls.get(app) ?? []) r.abort.abort(stopped);
    this.#calls.delete(app);
    for (const [key, slot] of this.#slots) if (key.startsWith(app + '\u0000')) { for (const w of slot.waiting.splice(0)) w.drop(stopped); this.#slots.delete(key); }
    for (const [key, p] of this.#persistent) if (key.startsWith(app + '\u0000')) {
      this.#persistent.delete(key);
      for (const pending of p.pending.values()) pending.reject(stopped);
      p.stop();
    }
    this.#layers.delete(app);
    this.#set(app, status, reason);
    return {status};
  }

  reconfigured(app: string) {
    if (this.status(app).status === 'running') { this.stop(app); this.start(app); }
  }

  usesSecret(_app: string, _key: string) { return false; }

  async call(app: string, method: string, input: unknown, opts: CallOptions): Promise<unknown> {
    const a = this.ctx.tree.app(app);
    const manifest = this.effective(app);
    const feature: Feature | undefined = manifest?.features[method];
    if (!manifest || !feature || feature.type !== 'method') throw new PappaiError('pappai.not_found', `Unknown method ${method}`);
    if (a.status !== 'running') throw new PappaiError('pappai.app_stopped', 'The app is not running');
    check(feature.schema?.input, input, 'pappai.invalid_input', 'input');
    const declared = feature.streams ?? {};
    if (declared.terminal === 'required') throw new PappaiError('pappai.terminal_required', `${method} needs a terminal`);
    for (const ch of ['stdin', 'stdout'] as const) {
      if (declared[ch] === 'required' && !opts.stdio?.[ch]) throw new PappaiError('pappai.invalid_input', `${method} needs a ${ch} stream`);
      if (!declared[ch] && opts.stdio?.[ch]) throw new PappaiError('pappai.invalid_input', `${method} does not declare a ${ch} stream`);
    }
    const handlerName = feature.handler!;
    const handler = manifest.handlers[handlerName];
    const call: CallInfo = {id: randomUUID(), method, from: opts.from, lease: null, holder: null,
      streams: {...(opts.stdio?.stdin ? {stdin: true} : {}), ...(opts.stdio?.stdout ? {stdout: true} : {})}};
    const running: Running = {abort: new AbortController()};
    const abort = (reason: PappaiError) => { if (!running.abort.signal.aborted) running.abort.abort(reason); };
    opts.signal?.addEventListener('abort', () => abort(opts.signal!.reason instanceof PappaiError ? opts.signal!.reason : new PappaiError('pappai.cancelled', 'The call was cancelled')), {once: true});
    const timeoutMs = feature.timeoutMs !== undefined ? feature.timeoutMs : handler.timeoutMs !== undefined ? handler.timeoutMs : (feature.streams?.terminal === 'required' ? null : DEFAULT_TIMEOUT);
    const timer = timeoutMs ? setTimeout(() => abort(new PappaiError('pappai.timeout', 'The call took too long')), timeoutMs) : undefined;
    let set = this.#calls.get(app);
    if (!set) this.#calls.set(app, set = new Set());
    set.add(running);
    const slotKey = `${app}\u0000${handlerName}`;
    let slot = this.#slots.get(slotKey);
    if (!slot) this.#slots.set(slotKey, slot = {active: 0, waiting: []});
    const concurrency = handler.concurrency ?? (handler.persistent ? 16 : 4);
    const queueMax = handler.queue ?? 100;
    try {
      if (slot.active >= concurrency) {
        if (slot.waiting.length >= queueMax) throw new PappaiError('pappai.queue_full', 'The handler queue is full');
        await new Promise<void>((resolve, reject) => {
          const entry = {start: resolve, drop: reject};
          slot!.waiting.push(entry);
          running.abort.signal.addEventListener('abort', () => {
            const i = slot!.waiting.indexOf(entry);
            if (i >= 0) { slot!.waiting.splice(i, 1); reject(running.abort.signal.reason); }
          }, {once: true});
        });
      }
      slot.active++;
      try {
        const result = handler.persistent
          ? await this.#callPersistent(app, handlerName, handler, method, {input, call}, running.abort.signal, opts.stdio)
          : await this.#runOnce(app, handler, {input, call}, running.abort.signal, opts.stdio);
        check(feature.schema?.result, result, 'pappai.invalid_result', 'result');
        return result;
      } catch (e) {
        if (handler.onFailure === 'error' && e instanceof PappaiError && e.code === 'pappai.failed' && !running.abort.signal.aborted)
          setImmediate(() => { if (this.status(app).status === 'running') this.stop(app, 'error', `handler ${handlerName}: ${e.message}`); });
        throw e;
      } finally {
        slot.active--;
        slot.waiting.shift()?.start();
      }
    } finally {
      clearTimeout(timer);
      set.delete(running);
    }
  }

  // A process for one call: substitutions, temporary files, an RPC socket for return/throw/fail, then the result.
  async #runOnce(app: string, handler: Handler, vars: {input?: unknown; call?: unknown; event?: unknown}, signal: AbortSignal,
    stdio?: {stdin?: Readable; stdout?: Writable}): Promise<unknown> {
    const node = this.ctx.tree.get(app)!;
    const scope: Scope = {...vars, app: {id: app, name: node.name}, secret: key => readSecret(this.ctx.db, app, key)};
    const run = handler.run;
    const argv = [run.command, ...resolveArgs(run.args ?? [], scope)];
    const env = Object.fromEntries(Object.entries(run.env ?? {}).map(([k, v]) => [k, resolveString(v, scope)]));
    const cwd = run.cwd !== undefined ? resolveString(run.cwd, scope) : undefined;
    const stdinText = run.stdin !== undefined ? resolveString(run.stdin, scope) : undefined;
    const tmp = privateTmp(this.ctx.config?.paths.tmp ?? join(process.cwd(), '.pappai-tmp'), app);
    const written: string[] = [];
    for (const [path, f] of Object.entries(run.tempFiles ?? {})) {
      const host = join(tmp, path.slice('/tmp/'.length));
      mkdirSync(dirname(host), {recursive: true});
      writeFileSync(host, resolveString(f.content, scope));
      chmodSync(host, parseInt(f.mode ?? '0600', 8));
      written.push(host);
    }
    let explicit: {result?: unknown; error?: PappaiError} | undefined;
    const ops = new Map<string, Op>([
      ['return', params => { explicit ??= {result: (params as {value?: unknown}).value ?? {}}; return {}; }],
      ['throw', params => { explicit ??= {error: methodError((params as {error?: unknown}).error)}; return {}; }],
      ...this.selfOps(app),
    ]);
    const stdout = new PassThrough();
    let captured = '';
    if (run.stdout) stdout.on('data', d => { captured += d; }); else if (stdio?.stdout) stdout.pipe(stdio.stdout);
    const stdin = stdinText !== undefined ? PassThrough.from([stdinText]) as unknown as Readable : stdio?.stdin;
    try {
      const r = await launch(this.ctx, {nodeId: app, owner: false}, argv, {
        cwd, env, rpc: true, callOps: ops, signal, stdio: {stdin, stdout: run.stdout || stdio?.stdout ? stdout : undefined},
      });
      if (signal.aborted) throw signal.reason instanceof PappaiError ? signal.reason : new PappaiError('pappai.cancelled', 'The call was cancelled');
      if (explicit?.error) throw explicit.error;
      if (explicit) return explicit.result;
      if (r.reason === 'memory') throw new PappaiError('pappai.failed', 'The handler ran out of memory', {signal: 'SIGKILL', reason: 'memory'});
      if (r.exitCode !== 0) throw new PappaiError('pappai.failed', r.exitCode === null ? 'The handler was killed' : `The handler exited with status ${r.exitCode}`,
        r.exitCode === null ? {signal: r.signal} : {exitCode: r.exitCode});
      if (run.stdout === 'json') {
        try { return JSON.parse(captured); } catch { throw new PappaiError('pappai.invalid_result', 'The handler did not print JSON'); }
      }
      if (run.stdout === 'text') return captured;
      return {};
    } finally {
      for (const f of written) rmSync(f, {force: true});
    }
  }

  // Operations an app may perform on itself from its own channel or socket, without permits.
  selfOps(app: string): [string, Op][] {
    return [
      ['fail', params => { const reason = String((params as {reason?: unknown}).reason ?? 'failed'); setImmediate(() => { if (this.status(app).status === 'running') this.stop(app, 'error', reason); }); return {}; }],
      ['update', params => this.update(app, params as {handlers?: Record<string, unknown>; features?: Record<string, unknown>})],
      ['secret.set', params => { const {key, value} = params as {key: string; value: string | null}; setSecret(this.ctx.db, app, key, value); this.ctx.bus.emit(app, '$.secrets.changed', {key}); return {}; }],
    ];
  }

  update(app: string, change: {handlers?: Record<string, unknown>; features?: Record<string, unknown>}) {
    const base = this.effective(app);
    if (!base || this.status(app).status !== 'running') throw new PappaiError('pappai.app_stopped', 'The app is not running');
    const merge = (a: Record<string, unknown>, b?: Record<string, unknown>) => {
      const out = {...a};
      for (const [k, v] of Object.entries(b ?? {})) { if (v === null) delete out[k]; else out[k] = v; }
      return out;
    };
    const next = validateManifest({handlers: merge(base.handlers, change.handlers), features: merge(base.features, change.features)});
    this.#layers.set(app, next);
    this.ctx.tree.setContract(app, contractOf(next));
    this.ctx.bus.emit(app, '$.app.contract.changed', {});
    return {};
  }

  // Starts a persistent handler's process once; it gets the controller channel on descriptor 3.
  #ensure(app: string, name: string, handler: Handler): Promise<Persistent> {
    const key = `${app}\u0000${name}`;
    const existing = this.#persistent.get(key);
    if (existing) return Promise.resolve(existing);
    const starting = this.#starting.get(key);
    if (starting) return starting;
    const promise = new Promise<Persistent>((resolve, reject) => {
      const node = this.ctx.tree.get(app)!;
      let argv: string[], env: Record<string, string>, cwd: string | undefined;
      try {
        const scope: Scope = {app: {id: app, name: node.name}, secret: k => readSecret(this.ctx.db, app, k)};
        argv = [handler.run.command, ...resolveArgs(handler.run.args ?? [], scope)];
        env = Object.fromEntries(Object.entries(handler.run.env ?? {}).map(([k, v]) => [k, resolveString(v, scope)]));
        cwd = handler.run.cwd !== undefined ? resolveString(handler.run.cwd, scope) : undefined;
      } catch (e) { reject(e); return; }
      let proc: Persistent | undefined;
      let stopping = false;
      const exited = (why: string) => {
        if (this.#persistent.get(key) === proc) this.#persistent.delete(key);
        for (const p of proc?.pending.values() ?? []) p.reject(new PappaiError('pappai.failed', why));
        proc?.pending.clear();
      };
      launch(this.ctx, {nodeId: app, owner: false}, argv, {
        cwd, env, rpc: true, callOps: new Map(this.selfOps(app)), stdio: {},
        onSpawn: stop => { if (proc) proc.stop = () => { stopping = true; stop(); }; },
        channel: socket => {
          proc = {pending: new Map(), send: m => { socket.write(encode(m as never)); }, stop: () => { stopping = true; socket.destroy(); }};
          this.#attachChannel(app, socket, proc);
          this.#persistent.set(key, proc);
          resolve(proc);
        },
      }).then(r => {
        exited(r.exitCode === null ? 'The handler was killed' : `The handler exited with status ${r.exitCode}`);
        if (!stopping && handler.onFailure === 'error' && r.exitCode !== 0 && this.status(app).status === 'running')
          this.stop(app, 'error', `handler ${name} exited with status ${r.exitCode}`);
      }, e => { exited(String(e?.message ?? e)); reject(e); });
    });
    this.#starting.set(key, promise);
    promise.finally(() => this.#starting.delete(key)).catch(() => {});
    return promise;
  }

  // Lines from the process: replies to calls go to the waiting caller; requests are operations of the app.
  #attachChannel(app: string, socket: Duplex, proc: Persistent) {
    const conn = new Connection(this.ctx, {nodeId: app, owner: false}, line => { socket.write(line); }, new Map([...this.#ops, ...this.selfOps(app)]));
    const reader = new LineReader(line => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m && typeof m === 'object' && 'method' in m) { conn.receive(Buffer.from(line + '\n')); return; }
      const pending = m && typeof m.id === 'string' ? proc.pending.get(m.id) : undefined;
      if (!pending) return;
      proc.pending.delete(m.id);
      if (m.error) pending.reject(methodError(m.error)); else pending.resolve(m.result ?? {});
    });
    socket.on('data', d => { try { reader.push(d); } catch { socket.destroy(); } });
    socket.on('error', () => {});
    socket.on('close', () => conn.close());
  }

  // A persistent process connects to its RPC socket with {"stream": {"call", "channel"}} to reach the caller's stream.
  acceptCallStream(socket: Duplex, listener: {nodeId: string}, header: {call?: unknown; channel?: unknown}): boolean {
    const entry = typeof header.call === 'string' ? this.#callStreams.get(header.call) : undefined;
    if (!entry || entry.app !== listener.nodeId) return false;
    if (header.channel === 'stdout' && entry.stdout) {
      const out = entry.stdout;
      entry.stdout = undefined;
      socket.pipe(out, {end: false});
      entry.ended.push(new Promise(r => { socket.once('end', r); socket.once('close', r); }));
      socket.resume();
      entry.opened?.();
      return true;
    }
    if (header.channel === 'stdin' && entry.stdin) {
      entry.stdin.pipe(socket);
      entry.stdin = undefined;
      return true;
    }
    return false;
  }

  async #callPersistent(app: string, name: string, handler: Handler, method: string, vars: {input: unknown; call: CallInfo}, signal: AbortSignal,
    stdio?: {stdin?: Readable; stdout?: Writable}): Promise<unknown> {
    const proc = await this.#ensure(app, name, handler);
    const id = vars.call.id;
    const entry: {app: string; stdin?: Readable; stdout?: Writable; ended: Promise<void>[]; opened?: () => void} = {app, stdin: stdio?.stdin, stdout: stdio?.stdout, ended: []};
    if (stdio?.stdin || stdio?.stdout) this.#callStreams.set(id, entry);
    try {
      const result = await this.#sendCall(proc, id, method, vars, signal);
      // The process opens stdout before it answers, but the two connections race here: give the stream a moment.
      if (entry.stdout) await new Promise<void>(r => { entry.opened = r; setTimeout(r, 500); });
      await Promise.race([Promise.all(entry.ended), new Promise(r => setTimeout(r, 10_000))]);
      return result;
    } finally {
      this.#callStreams.delete(id);
    }
  }

  #sendCall(proc: Persistent, id: string, method: string, vars: {input: unknown; call: CallInfo}, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      proc.pending.set(id, {resolve, reject});
      signal.addEventListener('abort', () => {
        if (!proc.pending.delete(id)) return;
        proc.send({method: '$.cancel', params: {id}});
        reject(signal.reason instanceof PappaiError ? signal.reason : new PappaiError('pappai.cancelled', 'The call was cancelled'));
      }, {once: true});
      proc.send({id, method, params: {input: vars.input, call: vars.call}});
    });
  }

  // Handler subscriptions of running apps: a persistent handler gets $.event, a per-call handler runs a process.
  #onEvent(from: string, name: string, data: unknown, snap: import('./tree.ts').Snapshot) {
    for (const row of this.ctx.db.prepare("SELECT id FROM nodes WHERE type = 'app' AND status = 'running'").all() as {id: string}[]) {
      const app = row.id;
      const manifest = this.effective(app);
      for (const [hname, h] of Object.entries(manifest?.handlers ?? {})) {
        const ids = Object.entries(h.subscriptions ?? {}).filter(([, sub]) =>
          selects(snap, (sub.node ?? true) as never, app, from) && matchesName((sub.events ?? true) as never, name)).map(([id]) => id);
        if (!ids.length) continue;
        if (authorize(snap, app, {type: 'event', node: from, event: name, data}, {isReadOnly: () => false}) !== 'allowed') continue;
        const event = {name, from, data, subscriptionIds: ids};
        if (h.persistent) this.#ensure(app, hname, h).then(p => p.send({method: '$.event', params: event})).catch(() => {});
        else this.#runOnce(app, h, {event}, new AbortController().signal).catch(() => {});
      }
    }
  }
}
