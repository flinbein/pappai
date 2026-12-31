// The application runtime of the built-in controller: status, handlers and calls.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, type Duplex, type Readable, type Writable } from 'node:stream';
import { Ajv, type ValidateFunction } from 'ajv';
import type { Restriction } from './access.ts';
import { authorize } from './authorize.ts';
import { Connection, type Context, type Op, type Tag } from './connection.ts';
import { validateSubscriptions, type Subscription } from './events.ts';
import { contractOf, validateManifest, type Feature, type Handler, type Manifest } from './manifest.ts';
import { launch } from './process.ts';
import { LineReader, PappaiError, encode, leaseNotAccepted } from './protocol.ts';
import { matchesEvent } from './rules.ts';
import { selects, type Selector } from './selectors.ts';
import { versionMismatch } from './system.ts';
import { listSecrets, readSecret, setSecret } from './secrets.ts';
import { resolveArgs, resolveString, type Scope } from './substitute.ts';
import { PTY_FORWARD, terminalArgv, terminalControl, type TerminalSize } from './terminal.ts';
import type { TerminalTransfers } from './transfers.ts';
import type { Snapshot } from './tree.ts';

// lease, holder: the lease the caller acts through; createdBy: who created it (the lessor itself, or an administrator
// acting as sudo; spec 7.2, 7.3); restrictedBy: nodes whose rights bound the call too (restrictPermissions); tag: the holder's mark on its connection. lent: the lease given to this call.
export type CallInfo = {id: string; method: string; from: string; lease: string | null; holder: string | null; tag: Tag | null; lent: string | null; createdBy: string | null; restrictedBy: Restriction[]; streams: Record<string, boolean>; terminal: TerminalSize | null};
// A terminal for the call: its byte stream, its size, and the control that receives later sizes.
export type CallTerminal = {stream: Duplex; size: TerminalSize; control: ReturnType<typeof terminalControl>; transfers?: TerminalTransfers};
// version: the method version the caller expects, checked against the manifest this call runs with.
export type CallOptions = {from: string; restrictedBy?: Restriction[]; version?: string; lease?: string | null; holder?: string | null; tag?: Tag | null; lent?: string | null; signal?: AbortSignal; terminal?: CallTerminal; stdio?: {stdin?: Readable; stdout?: Writable}};

// Validators are cached by schema text: the tree snapshot parses schemas into new objects on every request.
const ajv = new Ajv({strict: false, addUsedSchema: false, unicodeRegExp: false});
const validators = new Map<string, ValidateFunction>();
export function validatorFor(schema: object): ValidateFunction {
  const key = JSON.stringify(schema);
  let fn = validators.get(key);
  if (!fn) validators.set(key, fn = ajv.compile(schema));
  return fn;
}
function check(schema: object | undefined, value: unknown, code: string, what: string) {
  if (!schema) return;
  const fn = validatorFor(schema);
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
// The caller's streams of a call to a persistent handler; only that handler's process may open them.
type CallStreams = {handle?: object; stdin?: Readable; stdout?: Writable; ended: Promise<void>[]; opened?: () => void};
type Slot = {active: number; waiting: {start: () => void; drop: (e: PappaiError) => void}[]};
type Persistent = {key: string; handle?: object; pending: Map<string, {resolve: (v: unknown) => void; reject: (e: PappaiError) => void}>; send: (m: object) => void; stop: () => void; exited: Promise<void>};
// A persistent process after handler.sleep: it works on, but its successor gets what is new. events: how many wait.
type Sleeping = {proc: Persistent; timer?: NodeJS.Timeout; events: number};
type Prepared = {argv: string[]; env: Record<string, string>; cwd?: string; stdin?: string; tmpDir?: string; cleanup: () => void};
const DEFAULT_TIMEOUT = 300_000;
const CRASH_WINDOW_MS = 60_000;
const CRASH_LIMIT = 5;
const SLEEP_TIMEOUT = 60_000;
const SLEEP_EVENTS_MAX = 1000;

const invalid = (message: string) => new PappaiError('pappai.invalid_input', message);

// The result of a promise, or the signal's reason if it aborts first.
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, {once: true});
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// Waits until everything has gone from `from` into `to`, or nobody takes it any more.
const passed = (from: PassThrough, to: Writable, signal: AbortSignal) => new Promise<void>(resolve => {
  if (from.readableEnded || to.destroyed || signal.aborted) return resolve();
  const done = () => { from.off('end', done); to.off('close', done); signal.removeEventListener('abort', done); resolve(); };
  from.once('end', done); to.once('close', done); signal.addEventListener('abort', done);
  from.end();
});

export class AppsRuntime {
  readonly ctx: Context;
  #calls = new Map<string, Set<Running>>();
  #slots = new Map<string, Slot>();
  #layers = new Map<string, Manifest>();        // run-time changes made with update, until the app restarts
  #persistent = new Map<string, Persistent>();
  #starting = new Map<string, Promise<Persistent>>();
  #sleeping = new Map<string, Sleeping>();
  #subscriptions = new Map<string, Subscription[]>();   // by handler, made with handler.subscriptions.*, until the app stops
  #generation = new Map<string, number>();       // bumped on every start and stop; a process started earlier is discarded
  #crashes = new Map<string, number[]>();
  #callStreams = new Map<string, CallStreams>();
  #ops: Map<string, Op>;

  // ops: the built-in connection operations, also available on a persistent handler's channel.
  constructor(ctx: Context, ops: Map<string, Op> = new Map()) {
    this.ctx = ctx;
    this.#ops = ops;
    ctx.bus.listen((from, name, data, snap, to) => this.#onEvent(from, name, data, snap, to));
    // System events of an APP's leases reach its persistent handlers on their channel.
    ctx.bus.onDirect((node, event) => {
      for (const [key, p] of this.#persistent) if (key.startsWith(node + '\u0000')) p.send({method: '$.event', params: event});
      for (const key of [...this.#sleeping.keys()]) if (key.startsWith(node + '\u0000')) this.#post(node, key.slice(node.length + 1), event);
    });
    for (const r of ctx.db.prepare("SELECT id FROM nodes WHERE type = 'app' AND status IN ('running', 'stopping')").all() as {id: string}[]) {
      // The layer made with update went with the earlier controller: help must not show what a call cannot find.
      this.#resetContract(r.id);
      if (this.status(r.id).status === 'stopping') ctx.tree.setStatus(r.id, 'stopped');
      else this.#autorun(r.id);
    }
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

  #bump(app: string) { this.#generation.set(app, (this.#generation.get(app) ?? 0) + 1); }

  // Whether the APP still runs as it does now, without a stop or a restart in between.
  #sameRun(app: string): () => boolean {
    const generation = this.#generation.get(app) ?? 0;
    return () => (this.#generation.get(app) ?? 0) === generation && this.status(app).status === 'running';
  }

  start(app: string) {
    this.#manifest(app);
    const {status} = this.status(app);
    if (status === 'running') return {status};
    if (status === 'stopping') throw new PappaiError('pappai.invalid_input', 'The app is stopping');
    this.#bump(app);
    this.#layers.delete(app);
    this.#resetContract(app);
    this.#set(app, 'running');
    this.#autorun(app);
    return {status: 'running'};
  }

  // Back to the configured manifest's contract; dropping a run-time layer changes what help shows, so watchers learn it.
  #resetContract(app: string) {
    const before = JSON.stringify(this.ctx.tree.app(app).contract);
    const contract = contractOf(this.#manifest(app));
    if (JSON.stringify(contract) === before) return;
    this.ctx.tree.setContract(app, contract);
    this.ctx.bus.emit(app, '$.app.contract.changed', {});
  }

  #autorun(app: string) {
    const m = this.effective(app);
    for (const [name, h] of Object.entries(m?.handlers ?? {})) if (h.persistent && h.autorun) this.#ensure(app, name, h).catch(() => {});
  }

  stop(app: string, status: 'stopped' | 'error' = 'stopped', reason: string | null = null) {
    const current = this.status(app).status;
    if (current === 'unconfigured') throw new PappaiError('pappai.invalid_input', 'The app is not configured');
    if (current === 'stopped' && status === 'stopped') return {status};
    this.#bump(app);
    this.#set(app, 'stopping', status === 'error' ? 'error' : null);
    const stopped = new PappaiError('pappai.app_stopped', 'The app stopped');
    for (const r of this.#calls.get(app) ?? []) r.abort.abort(stopped);
    this.#calls.delete(app);
    for (const [key, slot] of this.#slots) if (key.startsWith(app + '\u0000')) { for (const w of slot.waiting.splice(0)) w.drop(stopped); this.#slots.delete(key); }
    const sleeping = [...this.#sleeping].filter(([key]) => key.startsWith(app + '\u0000'));
    for (const [key, s] of sleeping) { clearTimeout(s.timer); this.#sleeping.delete(key); }
    for (const key of this.#subscriptions.keys()) if (key.startsWith(app + '\u0000')) this.#subscriptions.delete(key);
    for (const [key, p] of [...this.#persistent, ...sleeping.map(([key, s]) => [key, s.proc] as const)]) if (key.startsWith(app + '\u0000')) {
      this.#persistent.delete(key);
      for (const pending of p.pending.values()) pending.reject(stopped);
      p.pending.clear();
      p.stop();
    }
    for (const key of this.#starting.keys()) if (key.startsWith(app + '\u0000')) this.#starting.delete(key);
    this.#layers.delete(app);
    this.#resetContract(app);
    this.#set(app, status, reason);
    return {status};
  }

  // A stop and a start in one step. An APP that was stopped or failed stays so: starting it is another right.
  restart(app: string) {
    this.#manifest(app);
    if (this.status(app).status !== 'running') throw new PappaiError('pappai.app_stopped', 'The app is not running');
    this.stop(app);
    return this.start(app);
  }

  reconfigured(app: string) {
    if (this.status(app).status === 'running') this.restart(app);
  }

  // True when a running persistent handler of the app substitutes this secret, so a restart would apply a change.
  usesSecret(app: string, key: string): boolean {
    const manifest = this.effective(app);
    const ref = new RegExp(`secret\\s*\\.\\s*${key.replace(/[^A-Za-z0-9_-]/g, '')}(?![A-Za-z0-9_-])`);
    return [...this.#persistent.keys()].some(k => {
      const [a, name] = k.split('\u0000');
      return a === app && ref.test(JSON.stringify(manifest?.handlers[name]?.run ?? {}));
    });
  }

  // Runs work in a handler's slot: concurrency, queue, timeout and the app's stop all apply.
  async #schedule<T>(app: string, handlerName: string, handler: Handler, timeoutMs: number | null, signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const running: Running = {abort: new AbortController()};
    const abort = (reason: PappaiError) => { if (!running.abort.signal.aborted) running.abort.abort(reason); };
    signal?.addEventListener('abort', () => abort(signal.reason instanceof PappaiError ? signal.reason : new PappaiError('pappai.cancelled', 'The call was cancelled')), {once: true});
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
        // The releasing call hands its slot over directly, so a newcomer cannot take it in between.
        await new Promise<void>((resolve, reject) => {
          const entry = {start: resolve, drop: reject};
          slot!.waiting.push(entry);
          running.abort.signal.addEventListener('abort', () => {
            const i = slot!.waiting.indexOf(entry);
            if (i >= 0) { slot!.waiting.splice(i, 1); reject(running.abort.signal.reason); }
          }, {once: true});
        });
      } else slot.active++;
      try {
        return await work(running.abort.signal);
      } finally {
        const next = slot.waiting.shift();
        if (next) next.start(); else slot.active--;
      }
    } finally {
      clearTimeout(timer);
      set.delete(running);
    }
  }

  async call(app: string, method: string, input: unknown, opts: CallOptions): Promise<unknown> {
    const a = this.ctx.tree.app(app);
    const manifest = this.effective(app);
    const feature: Feature | undefined = manifest?.features[method];
    if (!manifest || !feature || feature.type !== 'method') throw new PappaiError('pappai.not_found', `Unknown method ${method}`);
    if (opts.version !== undefined && (feature.version ?? '1') !== opts.version) throw versionMismatch(method, opts.version, String(feature.version ?? '1'));
    if (opts.lent && feature.lease === undefined) throw leaseNotAccepted();
    if (a.status !== 'running') throw new PappaiError('pappai.app_stopped', 'The app is not running');
    check(feature.schema?.input, input, 'pappai.invalid_input', 'input');
    const declared = feature.streams ?? {};
    if (declared.terminal === 'required' && !opts.terminal) throw new PappaiError('pappai.terminal_required', `${method} needs a terminal`);
    // A terminal the method does not declare is closed and ignored, like an undeclared stream.
    let terminal = opts.terminal;
    if (terminal && !declared.terminal) { terminal.stream.destroy(); terminal = undefined; }
    const stdio = {...opts.stdio};
    for (const ch of ['stdin', 'stdout'] as const) {
      if (declared[ch] === 'required' && !stdio[ch]) throw new PappaiError('pappai.invalid_input', `${method} needs a ${ch} stream`);
      // A stream the method does not declare is closed and ignored.
      if (!declared[ch] && stdio[ch]) { (stdio[ch] as Duplex).destroy?.(); delete stdio[ch]; }
    }
    const handlerName = feature.handler!;
    const handler = manifest.handlers[handlerName];
    if (terminal && handler.persistent) throw new PappaiError('pappai.invalid_input', 'Terminals for persistent handlers are planned and not implemented yet');
    const lease = opts.lease ?? null;
    const call: CallInfo = {id: randomUUID(), method, from: opts.from, lease, holder: opts.holder ?? null, tag: opts.tag ?? null, lent: opts.lent ?? null, createdBy: lease ? this.ctx.leases.get(lease)?.createdBy ?? null : null, restrictedBy: opts.restrictedBy ?? [],
      streams: {...(stdio.stdin ? {stdin: true} : {}), ...(stdio.stdout ? {stdout: true} : {})}, terminal: terminal?.size ?? null};
    // A terminal session has no default time limit.
    const timeoutMs = feature.timeoutMs !== undefined ? feature.timeoutMs : handler.timeoutMs !== undefined ? handler.timeoutMs : terminal ? null : DEFAULT_TIMEOUT;
    const sameRun = this.#sameRun(app);
    return this.#schedule(app, handlerName, handler, timeoutMs, opts.signal, async signal => {
      try {
        const result = handler.persistent
          ? await this.#callPersistent(app, handlerName, handler, method, {input, call}, signal, stdio)
          : await this.#runOnce(app, handlerName, handler, {input, call}, signal, stdio, terminal);
        check(feature.schema?.result, result, 'pappai.invalid_result', 'result');
        return result;
      } catch (e) {
        if (handler.onFailure === 'error' && e instanceof PappaiError && e.code === 'pappai.failed' && !signal.aborted)
          setImmediate(() => { if (sameRun()) this.stop(app, 'error', `handler ${handlerName}: ${e.message}`); });
        throw e;
      }
    });
  }

  // Resolves a handler's run: argv, environment, cwd, stdin and temporary files. Temporary files go into a fresh
  // controller-owned directory that becomes the process's private /tmp, so nothing the app wrote can redirect them;
  // every substitution is resolved before anything is written.
  #prepare(app: string, handler: Handler, vars: {input?: unknown; call?: unknown; event?: unknown}): Prepared {
    const node = this.ctx.tree.get(app)!;
    const scope: Scope = {...vars, app: {id: app, name: node.name}, manifest: this.effective(app) ?? undefined, secret: key => readSecret(this.ctx.db, app, key)};
    const run = handler.run;
    const argv = [run.command, ...resolveArgs(run.args ?? [], scope)];
    const env = Object.fromEntries(Object.entries(run.env ?? {}).map(([k, v]) => [k, resolveString(v, scope)]));
    const cwd = run.cwd !== undefined ? resolveString(run.cwd, scope) : undefined;
    const stdin = run.stdin !== undefined ? resolveString(run.stdin, scope) : undefined;
    const files = Object.entries(run.tempFiles ?? {}).map(([path, f]) => ({path, content: resolveString(f.content, scope), mode: parseInt(f.mode ?? '0600', 8)}));
    if (!files.length) return {argv, env, cwd, stdin, cleanup: () => {}};
    const {dir: tmpDir, remove: cleanup} = this.ctx.tmp.oneOff(randomUUID());
    try {
      for (const f of files) {
        const host = join(tmpDir, f.path.slice('/tmp/'.length));
        mkdirSync(dirname(host), {recursive: true, mode: 0o700});
        writeFileSync(host, f.content, {flag: 'wx', mode: f.mode});
        chmodSync(host, f.mode);
      }
    } catch (e) { void cleanup(); throw e; }
    return {argv, env, cwd, stdin, tmpDir, cleanup};
  }

  // A process for one call or event: an RPC socket for return/throw and the app's own operations, then the result.
  async #runOnce(app: string, name: string, handler: Handler, vars: {input?: unknown; call?: unknown; event?: unknown}, signal: AbortSignal,
    stdio?: {stdin?: Readable; stdout?: Writable}, terminal?: CallTerminal): Promise<unknown> {
    const run = handler.run;
    const p = this.#prepare(app, handler, vars);
    let explicit: {result?: unknown; error?: PappaiError} | undefined;
    const ops = new Map<string, Op>([
      // The value as given, null included; return without a value gives {}.
      ['return', params => { explicit ??= {result: Object.hasOwn(params as object, 'value') ? (params as {value?: unknown}).value : {}}; return {}; }],
      ['throw', params => { explicit ??= {error: methodError((params as {error?: unknown}).error)}; return {}; }],
      ...this.selfOps(app, name),
    ]);
    const stdout = new PassThrough();
    let captured = '';
    if (run.stdout) stdout.on('data', d => { captured += d; }); else if (stdio?.stdout) stdout.pipe(stdio.stdout);
    const stdin = p.stdin !== undefined ? PassThrough.from([p.stdin]) as unknown as Readable : stdio?.stdin;
    try {
      // With a terminal the program runs on a PTY: the terminal stream is its stdin and stdout.
      const r = await launch(this.ctx, {nodeId: app, owner: false}, terminal ? terminalArgv(p.argv, terminal.size) : p.argv, {
        cwd: p.cwd, env: terminal ? {TERM: 'xterm-256color', ...p.env} : p.env, rpc: true, callOps: ops, signal, inheritEnv: handler.inheritEnv, tmpDir: p.tmpDir,
        stdio: terminal ? {stdin: terminal.stream, stdout: terminal.stream} : {stdin, stdout: run.stdout || stdio?.stdout ? stdout : undefined},
        ...(terminal ? {trustedForward: [PTY_FORWARD], channel: terminal.control.channel, terminal: terminal.transfers} : {}),
      });
      // The process may end before a slow reader has taken all of its output.
      if (stdio?.stdout && !run.stdout && !terminal) await passed(stdout, stdio.stdout, signal);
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
      p.cleanup();
    }
  }

  // Operations an app may perform on itself from its own channel or socket, without permits.
  // Taken when a process starts: one that is still ending after a restart must not fail or change the new run.
  // name: the handler of the process; proc: given on the channel of a persistent handler.
  selfOps(app: string, name: string, proc?: Persistent): [string, Op][] {
    const sameRun = this.#sameRun(app);
    const key = `${app}\u0000${name}`;
    const own = (op: (params: Record<string, unknown>, current: Subscription[]) => Subscription[]): Op => params => {
      if (!sameRun()) throw new PappaiError('pappai.app_stopped', 'The app is not running');
      const next = op(params as Record<string, unknown>, this.#subscriptions.get(key) ?? []);
      const fixed = this.effective(app)?.handlers[name]?.subscriptions ?? {};
      const ids = new Set<string>();
      for (const s of next) {
        if (ids.has(s.id) || Object.hasOwn(fixed, s.id)) throw invalid(`Duplicate subscription id: ${s.id}`);
        ids.add(s.id);
      }
      this.#subscriptions.set(key, next);
      return {};
    };
    return [
      ['handler.subscriptions.add', own((p, current) => [...current, ...validateSubscriptions(p.subscriptions)])],
      ['handler.subscriptions.set', own(p => validateSubscriptions(p.subscriptions))],
      ['handler.subscriptions.delete', own((p, current) => {
        const ids = p.ids;
        if (!Array.isArray(ids) || !ids.every(i => typeof i === 'string')) throw invalid('ids must be an array of strings');
        return current.filter(s => !ids.includes(s.id));
      })],
      ['handler.subscriptions.get', () => ({subscriptions: sameRun() ? this.#subscriptions.get(key) ?? [] : []})],
      ['handler.sleep', (params, conn) => {
        if (!proc) throw invalid('handler.sleep works on descriptor 3 of a persistent handler');
        if (!sameRun()) throw new PappaiError('pappai.app_stopped', 'The app is not running');
        this.#sleep(app, name, proc, params as Record<string, unknown>);
        // The connection's own subscriptions end too: nothing new reaches the process after the answer.
        this.ctx.bus.detach(conn);
        return {};
      }],
      ['fail', params => { const reason = String((params as {reason?: unknown}).reason ?? 'failed'); setImmediate(() => { if (sameRun()) this.stop(app, 'error', reason); }); return {}; }],
      ['update', params => {
        if (!sameRun()) throw new PappaiError('pappai.app_stopped', 'The app is not running');
        return this.update(app, params as {handlers?: Record<string, unknown>; features?: Record<string, unknown>});
      }],
      // Through a setup lease (the APP configures another APP), the secrets are the lease's lessor's: the setup operation runs.
      ['secret.set', (params, conn) => {
        if (conn.identity.lease) return this.#leaseOp('secret.set')(params, conn);
        const {key, value} = params as {key: string; value: string | null}; setSecret(this.ctx.db, app, key, value); this.ctx.bus.emit(app, '$.secrets.changed', {key}); return {};
      }],
      ['secret.list', (params, conn) => conn.identity.lease ? this.#leaseOp('secret.list')(params, conn) : {secrets: listSecrets(this.ctx.db, app)}],
    ];
  }

  // From now on events and calls wait for the exit of this process and go to the next one. The channel keeps the order,
  // so whatever was sent before arrives ahead of the answer to handler.sleep, and nothing new comes after it.
  #sleep(app: string, name: string, proc: Persistent, params: Record<string, unknown>) {
    const {restart = false, timeoutMs = SLEEP_TIMEOUT} = params;
    for (const k of Object.keys(params)) if (k !== 'restart' && k !== 'timeoutMs') throw invalid(`Unknown field: ${k}`);
    if (typeof restart !== 'boolean') throw invalid('restart must be true or false');
    if (timeoutMs !== null && !(Number.isInteger(timeoutMs) && (timeoutMs as number) > 0 && (timeoutMs as number) < 2 ** 31)) throw invalid('timeoutMs must be a positive integer or null');
    if (this.#persistent.get(proc.key) !== proc) throw invalid('The handler already sleeps');
    this.#persistent.delete(proc.key);
    const sleeping: Sleeping = {proc, events: 0};
    if (timeoutMs !== null) sleeping.timer = setTimeout(() => {
      console.error(`[pappai] handler ${name} of ${app} did not end after handler.sleep and is stopped`);
      proc.stop();
    }, timeoutMs as number);
    this.#sleeping.set(proc.key, sleeping);
    void proc.exited.then(() => {
      clearTimeout(sleeping.timer);
      if (this.#sleeping.get(proc.key) === sleeping) this.#sleeping.delete(proc.key);
    });
    // New HTTP requests wait for the socket of the next process; open connections stay.
    const handler = this.effective(app)?.handlers[name];
    if (handler?.http) for (const d of Object.values(this.httpDirs(app))) rmSync(join(d, 'http.sock'), {force: true});
    if (restart && handler) this.#ensure(app, name, handler).catch(() => {});
  }

  // An event for a persistent handler: its process gets it at once, a starting or the next one as soon as it runs.
  #post(app: string, name: string, event: object) {
    const handler = this.effective(app)?.handlers[name];
    if (!handler) return;
    const sleeping = this.#sleeping.get(`${app}\u0000${name}`);
    if (sleeping && ++sleeping.events > SLEEP_EVENTS_MAX) {
      if (sleeping.events === SLEEP_EVENTS_MAX + 1) console.error(`[pappai] handler ${name} of ${app} sleeps with ${SLEEP_EVENTS_MAX} events waiting: later ones are dropped`);
      return;
    }
    this.#ensure(app, name, handler).then(p => p.send({method: '$.event', params: event})).catch(() => {});
  }

  #leaseOp(name: string): Op {
    const op = this.#ops.get(name);
    if (!op) throw new PappaiError('pappai.not_found', `Unknown operation: ${name}`);
    return op;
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
    for (const key of this.#subscriptions.keys()) if (key.startsWith(app + '\u0000') && !Object.hasOwn(next.handlers, key.slice(app.length + 1))) this.#subscriptions.delete(key);
    this.ctx.tree.setContract(app, contractOf(next));
    this.ctx.bus.emit(app, '$.app.contract.changed', {});
    return {};
  }

  // Starts a persistent handler's process once; it gets the controller channel on descriptor 3. The process belongs
  // to the app's current generation: one that comes up after a stop or restart is stopped at once.
  #ensure(app: string, name: string, handler: Handler): Promise<Persistent> {
    const key = `${app}\u0000${name}`;
    const existing = this.#persistent.get(key);
    if (existing) return Promise.resolve(existing);
    const starting = this.#starting.get(key);
    if (starting) return starting;
    const sleeping = this.#sleeping.get(key);
    const sameRun = this.#sameRun(app);
    // After handler.sleep the next process starts when the current one has ended, with the handler as it is then.
    const promise = !sleeping ? this.#launch(app, name, handler) : sleeping.proc.exited.then(() => {
      const next = sameRun() ? this.effective(app)?.handlers[name] : undefined;
      if (!next?.persistent) throw new PappaiError('pappai.app_stopped', 'The handler stopped');
      return this.#launch(app, name, next);
    });
    this.#starting.set(key, promise);
    promise.finally(() => { if (this.#starting.get(key) === promise) this.#starting.delete(key); }).catch(() => {});
    return promise;
  }

  #launch(app: string, name: string, handler: Handler): Promise<Persistent> {
    const key = `${app}\u0000${name}`;
    const sameRun = this.#sameRun(app);
    return new Promise<Persistent>((resolve, reject) => {
      let p: Prepared;
      try { p = this.#prepare(app, handler, {}); } catch (e) { reject(e); return; }
      // An HTTP handler gets a fresh host directory as /run/pappai and creates http.sock there.
      let httpDir: string | undefined;
      if (handler.http) {
        httpDir = this.httpDirs(app).app;
        for (const d of Object.values(this.httpDirs(app))) rmSync(d, {recursive: true, force: true});
        mkdirSync(httpDir, {recursive: true, mode: 0o700});
      }
      let proc: Persistent | undefined;
      let stopping = false;
      let killer: (() => void) | undefined;
      let handle: object | undefined;
      let ended = () => {};
      const gone = new Promise<void>(r => { ended = r; });
      const exited = (why: string) => {
        if (proc && this.#persistent.get(key) === proc) this.#persistent.delete(key);
        for (const pending of proc?.pending.values() ?? []) pending.reject(new PappaiError('pappai.failed', why));
        proc?.pending.clear();
      };
      launch(this.ctx, {nodeId: app, owner: false}, p.argv, {
        cwd: p.cwd, env: p.env, rpc: true, callOps: new Map(this.selfOps(app, name)), inheritEnv: handler.inheritEnv, tmpDir: p.tmpDir, httpDir,
        stdio: {stdin: p.stdin !== undefined ? PassThrough.from([p.stdin]) as unknown as Readable : undefined},
        onSpawn: stop => { killer = stop; },
        onHandle: h => { handle = h; },
        channel: socket => {
          proc = {key, handle, exited: gone, pending: new Map(), send: m => { if (!socket.destroyed) socket.write(encode(m as never)); },
            stop: () => { stopping = true; socket.destroy(); killer?.(); }};
          if (!sameRun()) {
            proc.stop();
            reject(new PappaiError('pappai.app_stopped', 'The app stopped'));
            return;
          }
          // A closed channel ends the process; the exit is then handled (and counted) like any other.
          this.#attachChannel(app, name, socket, proc, () => { exited('The handler closed its channel'); socket.destroy(); killer?.(); });
          this.#persistent.set(key, proc);
          resolve(proc);
        },
      }).then(r => {
        p.cleanup();
        exited(r.exitCode === null ? 'The handler was killed' : `The handler exited with status ${r.exitCode}`);
        if (stopping || r.exitCode === 0 || !sameRun()) return;
        if (handler.onFailure === 'error') { this.stop(app, 'error', `handler ${name} exited with status ${r.exitCode}`); return; }
        const now = Date.now();
        const recent = [...(this.#crashes.get(key) ?? []), now].filter(t => now - t < CRASH_WINDOW_MS);
        this.#crashes.set(key, recent);
        if (recent.length >= CRASH_LIMIT) this.stop(app, 'error', `handler ${name} keeps exiting`);
      }, e => { p.cleanup(); exited(String(e?.message ?? e)); reject(e); }).finally(ended);
    });
  }

  // app: mounted as the handler's /run/pappai (the APP writes there); live: where the controller keeps the socket it
  // took over, out of the APP's reach.
  httpDirs(app: string) {
    const root = this.ctx.config?.paths.sockets ?? join(process.cwd(), '.pappai-sockets');
    return {app: join(root, 'http', app), live: join(root, 'http-live', app)};
  }

  // The host path of the APP's HTTP socket, starting its HTTP handler when needed.
  async httpSocket(app: string): Promise<string> {
    if (this.status(app).status !== 'running') throw new PappaiError('pappai.app_stopped', 'The app is not running');
    const entry = Object.entries(this.effective(app)?.handlers ?? {}).find(([, h]) => h.http);
    if (!entry) throw new PappaiError('pappai.not_found', 'The app has no HTTP handler');
    // A live handler serves the request as is; only a missing one is started.
    if (!this.#persistent.has(`${app}\u0000${entry[0]}`)) void this.#ensure(app, entry[0], entry[1]).catch(() => {});
    return join(this.httpDirs(app).app, 'http.sock');
  }

  // Lines from the process: replies to calls go to the waiting caller; requests are operations of the app.
  // A closed channel counts as the process exiting.
  #attachChannel(app: string, name: string, socket: Duplex, proc: Persistent, closed: () => void) {
    const conn = new Connection(this.ctx, {nodeId: app, owner: false}, line => { socket.write(line); }, new Map([...this.#ops, ...this.selfOps(app, name, proc)]));
    const reader = new LineReader(line => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m && typeof m === 'object' && 'method' in m) { conn.receive(Buffer.from(line + '\n')); return; }
      const pending = m && typeof m.id === 'string' ? proc.pending.get(m.id) : undefined;
      if (!pending) return;
      proc.pending.delete(m.id);
      if (m.error) pending.reject(methodError(m.error)); else pending.resolve(Object.hasOwn(m, 'result') ? m.result : {});
    }, undefined, head => {
      // An answer that is too long is the fault of one call: the others go on, if its ID can be read. The call may be
      // cancelled by now. An operation is no answer: the process would wait for its reply for ever.
      const id = /^\s*\{\s*"id"\s*:\s*"([^"\\]*)"\s*,\s*"(?:result|error)"/.exec(head)?.[1];
      if (id === undefined) return false;
      const pending = proc.pending.get(id);
      proc.pending.delete(id);
      pending?.reject(new PappaiError('pappai.invalid_result', 'The answer of the handler is longer than 16 MiB; send large data to stdout or to a file'));
      return true;
    });
    socket.on('data', d => { try { reader.push(d); } catch { socket.destroy(); } });
    socket.on('error', () => {});
    let done = false;
    const finish = () => { if (done) return; done = true; conn.close(); closed(); };
    socket.on('end', finish);
    socket.on('close', finish);
  }

  // A persistent process connects to its RPC socket with {"stream": {"call", "channel"}} to reach the caller's stream.
  // Only the process that received the call may (spec 8.3): other processes of the APP have other sockets.
  acceptCallStream(socket: Duplex, listener: {nodeId: string; process?: object}, header: {call?: unknown; channel?: unknown}): boolean {
    const entry = typeof header.call === 'string' ? this.#callStreams.get(header.call) : undefined;
    if (!entry || !entry.handle || entry.handle !== listener.process) return false;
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
    // A start, or the end of a process that sleeps, may take longer than the call has.
    const proc = await abortable(this.#ensure(app, name, handler), signal);
    const id = vars.call.id;
    const entry: CallStreams = {handle: proc.handle, stdin: stdio?.stdin, stdout: stdio?.stdout, ended: []};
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
      if (this.#persistent.get(proc.key) !== proc) { reject(new PappaiError('pappai.failed', 'The handler exited')); return; }
      proc.pending.set(id, {resolve, reject});
      signal.addEventListener('abort', () => {
        if (!proc.pending.delete(id)) return;
        proc.send({method: '$.cancel', params: {id}});
        reject(signal.reason instanceof PappaiError ? signal.reason : new PappaiError('pappai.cancelled', 'The call was cancelled'));
      }, {once: true});
      proc.send({id, method, params: {input: vars.input, call: vars.call}});
    });
  }

  // Handler subscriptions of running apps: a persistent handler gets $.event; a per-call handler runs a process in its
  // slot, bounded by the handler's timeout and stopped with the app. Events that find the queue full are dropped.
  #onEvent(from: string, name: string, data: unknown, snap: Snapshot, to?: Selector) {
    // A deleted APP leaves no socket directories behind (it was stopped before the deletion).
    if (name === '$.node.deleted' && snap.nodes.get(from)?.type === 'app') for (const d of Object.values(this.httpDirs(from))) rmSync(d, {recursive: true, force: true});
    for (const row of this.ctx.db.prepare("SELECT id FROM nodes WHERE type = 'app' AND status = 'running'").all() as {id: string}[]) {
      const app = row.id;
      if (to !== undefined && !selects(snap, to, from, app)) continue;
      const manifest = this.effective(app);
      for (const [hname, h] of Object.entries(manifest?.handlers ?? {})) {
        const subs: [string, {node?: unknown; events?: unknown}][] = [...Object.entries(h.subscriptions ?? {}), ...(this.#subscriptions.get(`${app}\u0000${hname}`) ?? []).map(s => [s.id, s] as [string, Subscription])];
        const ids = subs.filter(([, sub]) =>
          selects(snap, (sub.node ?? true) as never, app, from) && matchesEvent((sub.events ?? true) as never, name, data)).map(([id]) => id);
        if (!ids.length) continue;
        if (authorize(snap, app, {type: 'event', node: from, event: name, data}, {isReadOnly: () => false}) !== 'allowed') continue;
        const event = {name, from, data, subscriptionIds: ids};
        if (h.persistent) this.#post(app, hname, event);
        else this.#schedule(app, hname, h, h.timeoutMs !== undefined ? h.timeoutMs : DEFAULT_TIMEOUT, undefined,
          signal => this.#runOnce(app, hname, h, {event}, signal)).catch(() => {});
      }
    }
  }
}
