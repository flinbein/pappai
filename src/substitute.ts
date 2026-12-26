// Substitutions in a handler's `run`: templates, typed values, literals, JSON values and optional groups.
import { PappaiError } from './protocol.ts';

export type Scope = {input?: unknown; call?: unknown; event?: unknown; app?: unknown; manifest?: unknown; secret?: (key: string) => string | undefined};

const MISSING = Symbol('missing');
const fail = (reason: string, message: string) => new PappaiError('pappai.failed', message, {reason});
// A missing value: the only failure that makes an optional group vanish (a wrong type still fails the launch).
const missing = (message: string) => new PappaiError('pappai.failed', message, {reason: 'substitution', missing: true});
const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

function lookup(scope: Scope, path: string): unknown {
  const [ns, ...rest] = path.trim().split('.');
  if (ns === 'secret') {
    if (rest.length !== 1) return MISSING;
    const v = scope.secret?.(rest[0]);
    if (v === undefined) throw fail('secret_missing', `Secret ${rest[0]} is not set`);
    return v;
  }
  if (!['input', 'call', 'event', 'app', 'manifest'].includes(ns)) return MISSING;
  let cur: unknown = (scope as Record<string, unknown>)[ns];
  for (const k of rest) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return MISSING;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur === undefined ? MISSING : cur;
}

function scalar(v: unknown, what: string): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw fail('substitution', `${what} is an object or array; use json or join`);
}

function template(text: string, scope: Scope, only?: Record<string, unknown>): string {
  return text.replace(/\{\{([^{}]+)\}\}/g, (whole, path: string) => {
    if (only) {
      if (!Object.hasOwn(only, path.trim())) return whole;
      return scalar(only[path.trim()], path);
    }
    const v = lookup(scope, path);
    if (v === MISSING) throw missing(`No value for {{${path.trim()}}}`);
    return templateValue(v, `{{${path.trim()}}}`);
  });
}

// A template takes strings and numbers only (spec 8.4); other values go through the {"$": …} form.
function templateValue(v: unknown, what: string): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  throw fail('substitution', typeof v === 'object' && v !== null ? `${what} is an object or array; use json or join` : `${what} is not a string or a number`);
}

// Resolves one value keeping its type; MISSING when an optional group should vanish.
function resolve(value: unknown, scope: Scope): unknown {
  if (typeof value === 'string') return template(value, scope);
  if (Array.isArray(value)) return value.map(v => resolve(v, scope));
  if (!isObject(value)) return value;
  if ('$lit' in value) {
    if (!('replace' in value)) return value.$lit;
    if (typeof value.$lit !== 'string') throw fail('substitution', '$lit with replace takes a string');
    const replacements: Record<string, unknown> = {};
    for (const [name, sub] of Object.entries(value.replace as Record<string, unknown>)) {
      if (!value.$lit.includes(`{{${name}}}`)) throw fail('substitution', `replace names {{${name}}}, which the text does not contain`);
      replacements[name] = scalar(resolve(sub, scope), name);
    }
    return template(value.$lit, scope, replacements);
  }
  if ('$json' in value) return resolve(value.$json, scope);
  if (typeof value.$ === 'string') {
    let v: unknown;
    try { v = lookup(scope, value.$); } catch (e: any) {
      if (e?.data?.reason !== 'secret_missing' || !('default' in value)) throw e;
      v = MISSING;
    }
    if (v === MISSING) {
      if ('default' in value) v = value.default;
      else throw missing(`No value for ${value.$}`);
    }
    if (value.json) return JSON.stringify(v);
    if (typeof value.join === 'string') {
      if (!Array.isArray(v)) throw fail('substitution', `${value.$} is not a list`);
      return v.map(x => scalar(x, value.$)).join(value.join);
    }
    return v;
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, scope)]));
}

// A value in a string position: env, cwd, stdin, file content. JSON values are serialized once.
export function resolveString(value: unknown, scope: Scope): string {
  if (isObject(value) && '$json' in value) return JSON.stringify(resolve(value.$json, scope));
  return scalar(resolve(value, scope), 'The value');
}

export function resolveArgs(args: unknown[], scope: Scope): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (isObject(a) && Array.isArray(a.$opt)) {
      try { out.push(...resolveArgs(a.$opt, scope)); } catch (e: any) {
        if (!e?.data?.missing) throw e;
      }
      continue;
    }
    if (isObject(a) && typeof a.$ === 'string' && a.spread) {
      const v = resolve({$: a.$, ...(Object.hasOwn(a, 'default') ? {default: a.default} : {})}, scope);
      if (!Array.isArray(v)) throw fail('substitution', `${a.$} is not a list`);
      out.push(...v.map(x => scalar(x, a.$)));
      continue;
    }
    out.push(resolveString(a, scope));
  }
  return out;
}
