// Permission rules at one level of a permission path.
import { Ajv, type ValidateFunction } from 'ajv';
import { PappaiError } from './protocol.ts';
import { selects, validateSelector, type Selector } from './selectors.ts';
import type { Snapshot } from './tree.ts';

export type NameSelector = true | string | (string | true)[] | Record<string, unknown>;
export type Rule = {
  node?: Selector; methods?: NameSelector; events?: NameSelector; discover?: boolean; checkPermissions?: boolean;
  lease?: boolean | Record<string, unknown>; network?: boolean; http?: boolean; membership?: boolean; deny?: boolean; readOnly?: boolean;
};
export type Rules = Rule[] | null;
export type Action =
  | {type: 'call'; node: string; method: string; data?: unknown}
  | {type: 'event'; node: string; event: string; data?: unknown}
  | {type: 'discover' | 'help' | 'checkPermissions' | 'membership'; node: string}
  | {type: 'lease'; node: string; data?: unknown}
  | {type: 'network' | 'http'};
export type Decision = 'allowed' | 'denied' | 'dependsOnData';
export type LevelOptions = {initiator?: string; withoutData?: boolean; isReadOnly: (node: string, method: string) => boolean};

const FIELDS = new Set(['node', 'methods', 'events', 'discover', 'checkPermissions', 'lease', 'network', 'http', 'membership', 'deny', 'readOnly']);
const BOOLEAN_FIELDS = ['discover', 'checkPermissions', 'network', 'http', 'membership', 'deny', 'readOnly'] as const;
// Unknown keywords are rejected; the stricter style checks are relaxed for hand-written permission schemas.
// Each rule's schemas are compiled in isolation: no shared $id registry and no $ref. Patterns are compiled without the
// u flag so that V8's linear fallback engine (enabled by --enable-experimental-regexp-engine-on-excessive-backtracks
// at startup) stops catastrophic backtracking.
const ajv = new Ajv({strict: true, strictRequired: false, strictTypes: false, strictTuples: false, allErrors: false, addUsedSchema: false, unicodeRegExp: false});
const compiled = new Map<string, ValidateFunction>();

function hasReference(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasReference);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([k, v]) => k === '$id' || k === '$ref' || k === '$dynamicRef' || k === '$anchor' || hasReference(v));
}

function compile(schema: unknown): ValidateFunction {
  if (hasReference(schema)) throw new Error('Schemas in permission rules cannot use $id, $ref or anchors');
  const key = JSON.stringify(schema);
  let fn = compiled.get(key);
  if (!fn) {
    fn = ajv.compile(schema as object);
    compiled.set(key, fn);
  }
  return fn;
}

const invalid = (message: string, path: string) => new PappaiError('pappai.invalid_input', message, {path});

export function validPattern(p: string): boolean {
  return p.split('.').every((part, i, parts) => /^[\w$-]+$/.test(part) || part === '*' || (part === '**' && i === parts.length - 1));
}

export function validateNames(value: unknown, path: string) {
  if (value === true || value === false) return;
  if (typeof value === 'string') { if (!validPattern(value)) throw invalid(`Invalid name pattern: ${value}`, path); return; }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === true) continue;
      if (typeof item !== 'string' || !validPattern(item.startsWith('!') ? item.slice(1) : item)) throw invalid('Invalid name pattern in the list', path);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [name, schema] of Object.entries(value)) {
      if (!validPattern(name)) throw invalid(`Invalid name pattern: ${name}`, path);
      if (schema === true) continue;
      try { compile(schema); } catch (e: any) { throw invalid(`Invalid schema for ${name}: ${e.message}`, path); }
    }
    return;
  }
  throw invalid('Expected true, a name pattern, a list or an object of schemas', path);
}

export function validateRules(value: unknown): Rules {
  if (value === null) return null;
  if (!Array.isArray(value)) throw invalid('Permissions must be null or an array of rules', '');
  value.forEach((rule, i) => {
    if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) throw invalid('A rule must be an object', `/${i}`);
    for (const key of Object.keys(rule)) if (!FIELDS.has(key)) throw invalid(`Unknown rule field: ${key}`, `/${i}/${key}`);
    const r = rule as Record<string, unknown>;
    if ('node' in r) { const err = validateSelector(r.node); if (err) throw invalid(err, `/${i}/node`); }
    for (const f of BOOLEAN_FIELDS) if (f in r && typeof r[f] !== 'boolean') throw invalid(`${f} must be a boolean`, `/${i}/${f}`);
    if ('methods' in r) validateNames(r.methods, `/${i}/methods`);
    if ('events' in r) validateNames(r.events, `/${i}/events`);
    if ('lease' in r && typeof r.lease !== 'boolean') {
      try { compile(r.lease); } catch (e: any) { throw invalid(`Invalid lease schema: ${e.message}`, `/${i}/lease`); }
    }
  });
  return value as Rule[];
}

export function matchesName(filter: NameSelector, name: string): boolean {
  if (typeof filter === 'object' && filter !== null && !Array.isArray(filter)) return Object.keys(filter).some(p => matchesName(p, name));
  const parts = name.split('.');
  for (const token of Array.isArray(filter) ? filter : [filter]) {
    if (token === true) return true;
    const exclude = token.startsWith('!');
    const mask = (exclude ? token.slice(1) : token).split('.');
    const recursive = mask.at(-1) === '**';
    if (recursive ? parts.length < mask.length : parts.length !== mask.length) continue;
    if (mask.every((part, i) => part === '*' || part === '**' || part === parts[i])) return !exclude;
  }
  return false;
}

// Whether an event passes the filter of a subscription: its name and, for {pattern: schema}, its data.
export function matchesEvent(filter: NameSelector, name: string, data: unknown): boolean {
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) return matchesName(filter, name);
  return Object.entries(filter).some(([pattern, schema]) => matchesName(pattern, name) && (schema === true || compile(schema)(data ?? {}) === true));
}

const gives = (filter: unknown) => !!filter && (typeof filter !== 'object' || Object.keys(filter).length > 0);

type Match = 'no' | 'yes' | 'unknown';

// Whether the rule's capability field matches the action (name and data), ignoring the node selector.
function matchCapability(rule: Rule, action: Action, opts: LevelOptions): Match {
  switch (action.type) {
    case 'call': case 'event': {
      const filter = action.type === 'call' ? rule.methods : rule.events;
      const name = action.type === 'call' ? action.method : action.event;
      if (filter === undefined || filter === false as unknown) return 'no';
      if (action.type === 'call' && rule.readOnly && !opts.isReadOnly(action.node, name)) return 'no';
      if (typeof filter === 'object' && filter !== null && !Array.isArray(filter)) {
        let result: Match = 'no';
        for (const [pattern, schema] of Object.entries(filter)) {
          if (!matchesName(pattern, name)) continue;
          if (schema === true) return 'yes';
          if (opts.withoutData) { result = 'unknown'; continue; }
          if (compile(schema)(action.data ?? {})) return 'yes';
        }
        return result;
      }
      return matchesName(filter, name) ? 'yes' : 'no';
    }
    // An estimate by the node alone: whoever may use a feature of the node reads its whole help. A prohibition of some
    // features says nothing about the others, so only one of discover hides the help.
    case 'help': return rule.discover || (!rule.deny && (gives(rule.methods) || gives(rule.events))) ? 'yes' : 'no';
    case 'lease': {
      if (!rule.lease) return 'no';
      if (rule.lease === true) return 'yes';
      if (opts.withoutData) return 'unknown';
      return compile(rule.lease)(action.data ?? {}) ? 'yes' : 'no';
    }
    default: return rule[action.type] ? 'yes' : 'no';
  }
}

export function levelDecision(snap: Snapshot, rules: Rules, owner: string, action: Action, opts: LevelOptions): Decision {
  if (rules === null) return 'allowed';
  // System methods are marked by pappai; application features by the target's current contract.
  const isReadOnly = (node: string, method: string) => method.startsWith('$.') ? opts.isReadOnly(node, method) : !!snap.nodes.get(node)?.contract?.[method]?.readOnly;
  return decide(snap, rules, owner, action, {...opts, isReadOnly}, 0);
}

// The first matching rule decides. A schema that cannot be evaluated without data splits the walk:
// if the rule matching and the rule not matching lead to different results, the decision depends on data.
function decide(snap: Snapshot, rules: Rule[], owner: string, action: Action, opts: LevelOptions, from: number): Decision {
  for (let i = from; i < rules.length; i++) {
    const rule = rules[i];
    if ('node' in action && !selects(snap, rule.node ?? true, owner, action.node, opts.initiator)) continue;
    const m = matchCapability(rule, action, opts);
    if (m === 'no') continue;
    const here: Decision = rule.deny ? 'denied' : 'allowed';
    if (m === 'yes') return here;
    const rest = decide(snap, rules, owner, action, opts, i + 1);
    return rest === here ? here : 'dependsOnData';
  }
  return 'denied';
}
