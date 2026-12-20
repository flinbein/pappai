// The application runtime of the built-in controller: status, handlers and calls.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { Ajv, type ValidateFunction } from 'ajv';
import type { Context, Op } from './connection.ts';
import type { Feature, Handler, Manifest } from './manifest.ts';
import { launch } from './process.ts';
import { PappaiError } from './protocol.ts';
import { privateTmp } from './sandbox.ts';
import { readSecret } from './secrets.ts';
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
const DEFAULT_TIMEOUT = 300_000;

export class AppsRuntime {
  readonly ctx: Context;
  #calls = new Map<string, Set<Running>>();
  #slots = new Map<string, Slot>();

  constructor(ctx: Context) { this.ctx = ctx; }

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
    this.#set(app, 'running');
    return {status: 'running'};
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
    this.#set(app, status, reason);
    return {status};
  }

  reconfigured(app: string) {
    if (this.status(app).status === 'running') { this.stop(app); this.start(app); }
  }

  usesSecret(_app: string, _key: string) { return false; }

  async call(app: string, method: string, input: unknown, opts: CallOptions): Promise<unknown> {
    const a = this.ctx.tree.app(app);
    const manifest = a.manifest as Manifest | null;
    const feature: Feature | undefined = manifest?.features[method];
    if (!manifest || !feature || feature.type !== 'method') throw new PappaiError('pappai.not_found', `Unknown method ${method}`);
    if (a.status !== 'running') throw new PappaiError('pappai.app_stopped', 'The app is not running');
    check(feature.schema?.input, input, 'pappai.invalid_input', 'input');
    const handlerName = feature.handler!;
    const handler = manifest.handlers[handlerName];
    const call: CallInfo = {id: randomUUID(), method, from: opts.from, lease: null, holder: null, streams: {}};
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
        const result = await this.#runOnce(app, handler, {input, call}, running.abort.signal, opts.stdio);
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
      ['fail', params => { const reason = String((params as {reason?: unknown}).reason ?? 'failed'); setImmediate(() => this.stop(app, 'error', reason)); return {}; }],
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
}
