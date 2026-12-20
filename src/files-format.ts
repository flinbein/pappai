// The `files` setting of a node: which received file keys to open and which keys the node creates.
import { PappaiError } from './protocol.ts';
import { validateSelector, type Selector } from './selectors.ts';

export type Mode = 'R' | 'RW';
export type OpenRule = {via?: Selector; origin?: Selector; key?: string; action: 'open' | 'open-r' | 'ignore'};
export type KeyDef = {origin?: string; key?: string; path: string; access: Mode; exclude?: string[]};
export type FilesSettings = {open: OpenRule[]; keys?: Record<string, KeyDef>};

export const KEY_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ACTIONS = new Set(['open', 'open-r', 'ignore']);
const invalid = (message: string, path: string) => new PappaiError('pappai.invalid_input', message, {path});
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// "/a/b": absolute, without ".", "..", empty segments or a trailing slash. "/" alone is allowed.
export function isAbsolutePath(p: unknown): p is string {
  if (typeof p !== 'string' || !p.startsWith('/')) return false;
  if (p === '/') return true;
  return p.slice(1).split('/').every(s => s !== '' && s !== '.' && s !== '..' && !s.includes('\0'));
}
const isSubPath = (p: unknown) => p === '' || (isAbsolutePath(p) && p !== '/');
// System paths stay under pappai's control in every sandbox; no key may cover them or the root.
const SYSTEM = ['/bin', '/sbin', '/lib', '/lib64', '/usr', '/etc', '/proc', '/dev', '/sys', '/run', '/tmp', '/var/lib/pappai'];
const isSystemPath = (p: string) => p === '/' || SYSTEM.some(s => p === s || p.startsWith(s + '/'));

function checkFields(obj: Record<string, unknown>, allowed: string[], path: string) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw invalid(`Unknown field: ${k}`, `${path}/${k}`);
}

function checkSelector(value: unknown, path: string) {
  if (value === '@' || (typeof value === 'string' && value.startsWith('@')) || (Array.isArray(value) && value.some(v => typeof v === 'string' && v.replace(/^!/, '').startsWith('@'))))
    throw invalid('File key selectors cannot use @', path);
  const err = validateSelector(value);
  if (err) throw invalid(err, path);
}

// A lease may also name paths in its lessor's /tmp: keys without an origin whose path is under /tmp.
export function validateFiles(value: unknown, opts: {lease?: boolean} = {}): FilesSettings {
  if (!isObject(value)) throw invalid('files must be an object', '');
  checkFields(value, ['open', 'keys'], '');
  if (!Array.isArray(value.open)) throw invalid('open must be an array', '/open');
  value.open.forEach((rule, i) => {
    const at = `/open/${i}`;
    if (!isObject(rule)) throw invalid('An open rule must be an object', at);
    checkFields(rule, ['via', 'origin', 'key', 'action'], at);
    if (!ACTIONS.has(rule.action as string)) throw invalid('action is open, open-r or ignore', `${at}/action`);
    if ('via' in rule) checkSelector(rule.via, `${at}/via`);
    if ('origin' in rule) checkSelector(rule.origin, `${at}/origin`);
    if ('key' in rule) {
      if (!('origin' in rule)) throw invalid('key requires origin', `${at}/key`);
      if (typeof rule.key !== 'string' || !KEY_NAME.test(rule.key)) throw invalid('Invalid key name', `${at}/key`);
    }
  });
  if ('keys' in value) {
    if (!isObject(value.keys)) throw invalid('keys must be an object', '/keys');
    for (const [name, def] of Object.entries(value.keys)) {
      const at = `/keys/${name}`;
      if (!KEY_NAME.test(name)) throw invalid('Key names use letters, digits, - and _ (up to 64)', at);
      if (!isObject(def)) throw invalid('A key must be an object', at);
      checkFields(def, ['origin', 'key', 'path', 'access', 'exclude'], at);
      const derived = 'origin' in def || 'key' in def;
      if (derived) {
        const origin = def.origin;
        if (typeof origin !== 'string' || !(origin === '.' || origin === '..' || origin === '~' || /^[A-Za-z0-9_-]+$/.test(origin)))
          throw invalid('origin is ".", ".." or a node ID', `${at}/origin`);
        if (typeof def.key !== 'string' || !KEY_NAME.test(def.key)) throw invalid('A derived key needs the source key name', `${at}/key`);
        if (!isSubPath(def.path)) throw invalid('path is "" or "/a/b" relative to the source key', `${at}/path`);
      } else if (!isAbsolutePath(def.path)) throw invalid('path must be an absolute path such as /workspace/data', `${at}/path`);
      else if (opts.lease && def.path.startsWith('/tmp/')) { /* a path in the lessor's /tmp */ }
      else if (isSystemPath(def.path)) throw invalid('A key cannot cover the root or a system path', `${at}/path`);
      if (def.access !== 'R' && def.access !== 'RW') throw invalid('access is R or RW', `${at}/access`);
      if ('exclude' in def) {
        if (!Array.isArray(def.exclude)) throw invalid('exclude must be an array', `${at}/exclude`);
        def.exclude.forEach((x, j) => { if (!isAbsolutePath(x) || x === '/') throw invalid('An exclusion is a sub-path such as /secrets', `${at}/exclude/${j}`); });
      }
    }
  }
  return value as FilesSettings;
}
