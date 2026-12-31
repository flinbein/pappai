// The manifest of the built-in controller: named handlers that run processes and the features (contract) they serve.
import { Ajv } from 'ajv';
import { envNameError } from './env.ts';
import { PappaiError } from './protocol.ts';
import { validateNames } from './rules.ts';
import { validateSelector } from './selectors.ts';

export type Streams = {stdin?: 'optional' | 'required'; stdout?: 'optional' | 'required'; terminal?: 'optional' | 'required'};
export type Run = {command: string; args?: unknown[]; env?: Record<string, unknown>; cwd?: unknown; stdin?: unknown; stdout?: 'json' | 'text'; tempFiles?: Record<string, {content: unknown; mode?: string}>};
export type Handler = {run: Run; persistent?: boolean; autorun?: boolean; subscriptions?: Record<string, {node?: unknown; events?: unknown}>;
  onFailure?: 'error'; concurrency?: number; queue?: number; timeoutMs?: number | null; inheritEnv?: false | string[]; http?: boolean};
// A document is a section of help (description and markdown doc); any feature may be a group of dotted children.
export type Feature = {type: 'method' | 'event' | 'document'; handler?: string; description: string; doc?: string; version?: string; readOnly?: boolean; timeoutMs?: number | null;
  lease?: true | string;   // the method accepts a lease for one call; a string says what to pass
  streams?: Streams; schema?: {input?: object; result?: object; data?: object};
  hints?: Record<string, Hint>};
// What a value, or the part of it that the key names (input.arguments), looks like, for people and agents. pappai shows
// it and checks nothing by it, so it may be in any language: only `schema` is a promise that pappai keeps.
export type Hint = {format: string; content: unknown};
export type Manifest = {handlers: Record<string, Handler>; features: Record<string, Feature>};

const invalid = (message: string, path: string) => new PappaiError('pappai.invalid_input', message, {path});
const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const NAME = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const HANDLER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ajv = new Ajv({strict: true, strictRequired: false, strictTypes: false, strictTuples: false, addUsedSchema: false, unicodeRegExp: false});
const LEVEL = new Set(['optional', 'required']);

function fields(obj: Record<string, unknown>, allowed: string[], at: string) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw invalid(`Unknown field: ${k}`, `${at}/${k}`);
}

// True when a substitution value can read a secret: {{secret.x}} in a string, {"$": "secret.x"}, inside $json or replace.
export function readsSecret(value: unknown): boolean {
  if (typeof value === 'string') return /\{\{\s*secret\./.test(value);
  if (Array.isArray(value)) return value.some(readsSecret);
  if (!isObject(value)) return false;
  if (typeof value.$ === 'string' && /^\s*secret\s*(\.|$)/.test(value.$)) return true;
  if ('$lit' in value) return isObject(value.replace) && Object.values(value.replace).some(readsSecret);
  return Object.values(value).some(readsSecret);
}

function checkRun(run: unknown, at: string) {
  if (!isObject(run)) throw invalid('run must be an object', at);
  fields(run, ['command', 'args', 'env', 'cwd', 'stdin', 'stdout', 'tempFiles'], at);
  if (typeof run.command !== 'string' || !run.command || /\{\{/.test(run.command)) throw invalid('command is a literal path', `${at}/command`);
  if ('args' in run && !Array.isArray(run.args)) throw invalid('args must be an array', `${at}/args`);
  if ('args' in run && readsSecret(run.args)) throw invalid('Secrets cannot be passed in args; use env, stdin or tempFiles', `${at}/args`);
  if ('env' in run) {
    if (!isObject(run.env)) throw invalid('env must be an object', `${at}/env`);
    for (const name of Object.keys(run.env)) {
      const problem = envNameError(name);
      if (problem) throw invalid(problem, `${at}/env/${name}`);
    }
  }
  if ('stdout' in run && run.stdout !== 'json' && run.stdout !== 'text') throw invalid('stdout is json or text', `${at}/stdout`);
  if ('tempFiles' in run) {
    if (!isObject(run.tempFiles)) throw invalid('tempFiles must be an object', `${at}/tempFiles`);
    for (const [path, f] of Object.entries(run.tempFiles)) {
      if (!/^\/tmp\/[^\0]+$/.test(path) || path.split('/').includes('..')) throw invalid('tempFiles live under /tmp', `${at}/tempFiles/${path}`);
      if (!isObject(f) || !('content' in f)) throw invalid('A temporary file needs content', `${at}/tempFiles/${path}`);
      if ('mode' in f && !/^0[0-7]{3}$/.test(String(f.mode))) throw invalid('mode is an octal string such as 0600', `${at}/tempFiles/${path}/mode`);
    }
  }
}

function checkSchema(schema: unknown, at: string) {
  if (!isObject(schema)) throw invalid('schema must be an object', at);
  for (const [k, s] of Object.entries(schema)) {
    if (!['input', 'result', 'data'].includes(k)) throw invalid(`Unknown schema: ${k}`, `${at}/${k}`);
    try { ajv.compile(s as object); } catch (e: any) { throw invalid(`Invalid ${k} schema: ${e.message}`, at); }
  }
}

function checkHints(hints: unknown, roots: string[], at: string) {
  if (!isObject(hints)) throw invalid('hints must be an object', at);
  for (const [key, hint] of Object.entries(hints)) {
    const [root, ...rest] = key.split('.');
    if (!roots.includes(root) || rest.includes('')) throw invalid(`A hint describes ${roots.join(' or ')}, or a part such as ${roots[0]}.name`, `${at}/${key}`);
    if (!isObject(hint)) throw invalid('A hint is {format, content}', `${at}/${key}`);
    fields(hint, ['format', 'content'], `${at}/${key}`);
    if (typeof hint.format !== 'string' || !hint.format) throw invalid('format names the language of the hint, such as json-schema, typescript or text', `${at}/${key}/format`);
    if (hint.content === undefined) throw invalid('A hint needs content', `${at}/${key}/content`);
  }
}

export function validateManifest(value: unknown): Manifest {
  if (!isObject(value)) throw invalid('A manifest is an object', '');
  fields(value, ['handlers', 'features'], '');
  if (!isObject(value.handlers)) throw invalid('handlers must be an object', '/handlers');
  if (!isObject(value.features)) throw invalid('features must be an object', '/features');
  for (const [name, h] of Object.entries(value.handlers)) {
    const at = `/handlers/${name}`;
    if (!HANDLER_NAME.test(name)) throw invalid('Invalid handler name', at);
    if (!isObject(h)) throw invalid('A handler must be an object', at);
    fields(h, ['run', 'persistent', 'autorun', 'subscriptions', 'onFailure', 'concurrency', 'queue', 'timeoutMs', 'inheritEnv', 'http'], at);
    checkRun(h.run, `${at}/run`);
    for (const f of ['persistent', 'autorun']) if (f in h && typeof h[f] !== 'boolean') throw invalid(`${f} must be a boolean`, `${at}/${f}`);
    if (h.autorun && !h.persistent) throw invalid('autorun needs a persistent handler', `${at}/autorun`);
    if ('http' in h && h.http !== true) throw invalid('http is true', `${at}/http`);
    if (h.http && !h.persistent) throw invalid('http needs a persistent handler', `${at}/http`);
    if ('onFailure' in h && h.onFailure !== 'error') throw invalid('onFailure is "error"', `${at}/onFailure`);
    if ('concurrency' in h && !(Number.isInteger(h.concurrency) && h.concurrency >= 1)) throw invalid('concurrency is a positive integer', `${at}/concurrency`);
    if ('queue' in h && !(Number.isInteger(h.queue) && h.queue >= 0)) throw invalid('queue is a non-negative integer', `${at}/queue`);
    if ('timeoutMs' in h && h.timeoutMs !== null && !(Number.isInteger(h.timeoutMs) && h.timeoutMs > 0)) throw invalid('timeoutMs is a positive integer or null', `${at}/timeoutMs`);
    if ('inheritEnv' in h && h.inheritEnv !== false && !(Array.isArray(h.inheritEnv) && h.inheritEnv.every((x: unknown) => typeof x === 'string'))) throw invalid('inheritEnv is false or a list of names', `${at}/inheritEnv`);
    if ('subscriptions' in h) {
      if (!isObject(h.subscriptions)) throw invalid('subscriptions must be an object', `${at}/subscriptions`);
      for (const [id, s] of Object.entries(h.subscriptions)) {
        if (!isObject(s)) throw invalid('A subscription must be an object', `${at}/subscriptions/${id}`);
        fields(s, ['node', 'events'], `${at}/subscriptions/${id}`);
        const wrong = 'node' in s ? validateSelector(s.node) : null;
        if (wrong) throw invalid(wrong, `${at}/subscriptions/${id}/node`);
        if ('events' in s) validateNames(s.events, `${at}/subscriptions/${id}/events`);
      }
    }
  }
  if (Object.values(value.handlers).filter((h: any) => h?.http).length > 1) throw invalid('Only one handler serves http', '/handlers');
  for (const [name, f] of Object.entries(value.features)) {
    const at = `/features/${name}`;
    if (!NAME.test(name)) throw invalid('Feature names use dotted parts of letters, digits, - and _; they cannot start with $', at);
    if (!isObject(f)) throw invalid('A feature must be an object', at);
    fields(f, ['type', 'handler', 'description', 'doc', 'version', 'readOnly', 'timeoutMs', 'streams', 'schema', 'hints', 'lease'], at);
    if (f.type !== 'method' && f.type !== 'event' && f.type !== 'document') throw invalid('type is method, event or document', `${at}/type`);
    if (typeof f.description !== 'string') throw invalid('A feature needs a description', `${at}/description`);
    if ('doc' in f && typeof f.doc !== 'string') throw invalid('doc is a markdown string', `${at}/doc`);
    if ('lease' in f) {
      if (f.type !== 'method') throw invalid('lease applies to methods', `${at}/lease`);
      if (f.lease !== true && (typeof f.lease !== 'string' || !f.lease)) throw invalid('lease is true or a description', `${at}/lease`);
    }
    if (f.type === 'document') {
      for (const k of ['handler', 'streams', 'readOnly', 'timeoutMs', 'schema', 'hints']) if (k in f) throw invalid(`${k} does not apply to documents`, `${at}/${k}`);
    }
    if ('version' in f && typeof f.version !== 'string') throw invalid('version is a string', `${at}/version`);
    if ('readOnly' in f && typeof f.readOnly !== 'boolean') throw invalid('readOnly is a boolean', `${at}/readOnly`);
    if ('schema' in f) checkSchema(f.schema, `${at}/schema`);
    if (f.type === 'document') continue;
    if ('hints' in f) checkHints(f.hints, f.type === 'method' ? ['input', 'result'] : ['data'], `${at}/hints`);
    if (f.type === 'event') {
      for (const k of ['handler', 'streams', 'readOnly', 'timeoutMs']) if (k in f) throw invalid(`${k} applies to methods`, `${at}/${k}`);
      continue;
    }
    if (typeof f.handler !== 'string' || !(f.handler in value.handlers)) throw invalid('A method names an existing handler', `${at}/handler`);
    if ('timeoutMs' in f && f.timeoutMs !== null && !(Number.isInteger(f.timeoutMs) && f.timeoutMs > 0)) throw invalid('timeoutMs is a positive integer or null', `${at}/timeoutMs`);
    if ('streams' in f) {
      if (!isObject(f.streams)) throw invalid('streams must be an object', `${at}/streams`);
      fields(f.streams, ['stdin', 'stdout', 'terminal'], `${at}/streams`);
      for (const [k, v] of Object.entries(f.streams)) if (!LEVEL.has(v as string)) throw invalid('A stream is optional or required', `${at}/streams/${k}`);
      if (f.streams.stdout && value.handlers[f.handler].run.stdout) throw invalid('The handler returns its result on stdout, so the method cannot stream stdout', `${at}/streams`);
    }
  }
  return value as Manifest;
}

// The contract shown to callers: the features without handler details.
export function contractOf(manifest: Manifest): Record<string, Omit<Feature, 'handler'>> {
  return Object.fromEntries(Object.entries(manifest.features).map(([name, {handler, ...rest}]) => [name, rest]));
}
