// Node environment variables: inherited computed values of the parent, overridden by the node's own `vars`.
// A value is a literal string or a list of parts: literals, {"$": "env.X"} (the parent's value) and
// {"$key": NAME, "origin"?: ".", "..", ID} (the root path of a key the node has open).
import type { NodeKeys } from './keys.ts';
import { PappaiError } from './protocol.ts';
import type { Snapshot } from './tree.ts';

export type EnvPart = string | {$: string} | {$key: string; origin?: string};
export type EnvSettings = {inherit?: boolean; vars: Record<string, string | EnvPart[] | null>};
export type EnvError = {name: string; reason: 'missing_variable' | 'key_not_open'};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Why a name cannot be set by a node, a manifest or a launch, or null.
export const envNameError = (name: string): string | null =>
  ENV_NAME.test(name) && !name.startsWith('PAPPAI_') ? null : `Invalid environment variable ${name}: names use letters, digits and _, do not start with a digit, and PAPPAI_ is reserved`;
const invalid = (message: string, path: string) => new PappaiError('pappai.invalid_input', message, {path});
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateEnv(value: unknown): EnvSettings {
  if (!isObject(value)) throw invalid('env must be an object', '');
  for (const k of Object.keys(value)) if (k !== 'inherit' && k !== 'vars') throw invalid(`Unknown field: ${k}`, `/${k}`);
  if ('inherit' in value && typeof value.inherit !== 'boolean') throw invalid('inherit must be a boolean', '/inherit');
  if (!isObject(value.vars)) throw invalid('vars must be an object', '/vars');
  for (const [name, v] of Object.entries(value.vars)) {
    const at = `/vars/${name}`;
    const problem = envNameError(name);
    if (problem) throw invalid(problem, at);
    if (v === null || typeof v === 'string') continue;
    if (!Array.isArray(v)) throw invalid('A value is a string, a list of parts or null', at);
    v.forEach((part, i) => {
      if (typeof part === 'string') return;
      if (isObject(part) && Object.keys(part).length === 1 && typeof part.$ === 'string' && /^env\.[A-Za-z_][A-Za-z0-9_]*$/.test(part.$)) return;
      if (isObject(part) && typeof part.$key === 'string' && Object.keys(part).every(k => k === '$key' || k === 'origin') && (part.origin === undefined || typeof part.origin === 'string')) return;
      throw invalid('A part is a string, {"$": "env.NAME"} or {"$key": NAME, "origin"?}', `${at}/${i}`);
    });
  }
  return value as EnvSettings;
}

type Computed = {vars: Record<string, string>; errors: EnvError[]};

export function computeEnv(snap: Snapshot, keys: Map<string, NodeKeys>, node: string): Computed {
  const cache = new Map<string, Computed>();
  const compute = (id: string): Computed => {
    const hit = cache.get(id);
    if (hit) return hit;
    const n = snap.nodes.get(id);
    if (!n) return {vars: {}, errors: []};
    const inherited = n.parentId ? compute(n.parentId) : {vars: {}, errors: []};
    const parent = inherited.vars;
    const settings = n.env;
    const vars: Record<string, string> = settings.inherit === false ? {} : {...parent};
    // A variable broken at an ancestor stays broken here unless this node sets or unsets it.
    const errors: EnvError[] = settings.inherit === false ? [] : inherited.errors.filter(e => !Object.hasOwn(settings.vars ?? {}, e.name));
    const opened = keys.get(id)?.opened ?? [];
    for (const [name, value] of Object.entries(settings.vars ?? {})) {
      if (value === null) { delete vars[name]; continue; }
      if (typeof value === 'string') { vars[name] = value; continue; }
      let out = '';
      let error: EnvError['reason'] | null = null;
      for (const part of value) {
        if (typeof part === 'string') out += part;
        else if ('$' in part) {
          const ref = part.$.slice(4);
          if (Object.hasOwn(parent, ref)) out += parent[ref]; else error ??= 'missing_variable';
        } else {
          const origin = part.origin === undefined || part.origin === '.' ? id : part.origin === '..' ? n.parentId : part.origin;
          const key = opened.find(o => o.origin === origin && o.key === part.$key);
          if (key) out += key.root; else error ??= 'key_not_open';
        }
      }
      if (error) { errors.push({name, reason: error}); delete vars[name]; } else vars[name] = out;
    }
    const result = {vars, errors};
    cache.set(id, result);
    return result;
  };
  return compute(node);
}
