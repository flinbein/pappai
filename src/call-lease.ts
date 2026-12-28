// Paths lent for one call, as `pappai call --read/--write` does it (lend_for_call in src/pappai): keys of a lease object.
import { isAbsolutePath } from './files-format.ts';
import { PappaiError } from './protocol.ts';

type Source = {origin: string; key: string; root: string};

const paths = (value: unknown, field: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(p => isAbsolutePath(p))) throw new PappaiError('pappai.invalid_input', `${field} is a list of absolute paths`, {path: `/${field}`});
  return value;
};

// request answers operations of the caller's connection. Returns the lease for `call`, or undefined when nothing is lent.
export async function leaseForPaths(request: (method: string, params: object) => Promise<any>, read: unknown, write: unknown, base?: unknown): Promise<unknown> {
  const lends = [...paths(read, 'read').map(path => ({path, access: 'R'})), ...paths(write, 'write').map(path => ({path, access: 'RW'}))];
  if (!lends.length) return base;
  if (base !== undefined && (typeof base !== 'object' || base === null || Array.isArray(base))) throw new PappaiError('pappai.invalid_input', 'lease is an object {files?, rpc?, exec?, delegate?}', {path: '/lease'});
  const files = (base as {files?: unknown} | undefined)?.files ?? {open: []};
  // files: true lends everything already.
  if (files === true) return base;
  if (typeof files !== 'object' || Array.isArray(files)) throw new PappaiError('pappai.invalid_input', 'files is true or an object', {path: '/lease/files'});
  const keys: Record<string, object> = {...(files as {keys?: Record<string, object>}).keys};
  let n = 0;
  for (const {path, access} of lends) {
    while (`path${n}` in keys) n++;
    const name = `path${n}`;
    if (path.startsWith('/tmp/')) { keys[name] = {path, access}; continue; }
    const source: Source | undefined = (await request('files.access', {path})).sources?.[0];
    if (!source) throw new PappaiError('pappai.permission_denied', `No access to ${path}`);
    keys[name] = {origin: source.origin, key: source.key, path: path === source.root ? '' : source.root === '/' ? path : path.slice(source.root.length), access};
  }
  return {...base as object, files: {...files, keys}};
}
