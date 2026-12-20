// Files over HTTP in the identity's view: GET (Range; a directory is JSON), PUT (?mode=create|replace) and a streamed
// zip of several paths. Every operation goes through the file API, so HTTP sees exactly what a process would.
// ops.ts loads before files-api.ts: files-api → process → process-sockets → ops would otherwise read FILE_OPS too early.
import './ops.ts';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { crc32 } from 'node:zlib';
import { Connection } from './connection.ts';
import type { Context } from './context.ts';
import { fileOperation } from './files-api.ts';
import { HttpError, webIdentity } from './http.ts';
import { PappaiError } from './protocol.ts';

const CHUNK = 1024 * 1024;
const SAFE_HEADERS = {'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox', 'cache-control': 'no-store'};

// The file path of /api/files/<path>: every segment decoded once; "." , "..", empty segments and NUL are refused.
export function filePath(rawPath: string, prefix: string): string {
  const rest = rawPath.slice(prefix.length);
  if (rest === '' || rest === '/') return '/';
  const parts = rest.replace(/^\//, '').split('/').map(p => { try { return decodeURIComponent(p); } catch { return '\0'; } });
  if (parts.some(p => p === '' || p === '.' || p === '..' || p.includes('/') || p.includes('\0'))) throw new HttpError(400, 'Invalid path');
  return '/' + parts.join('/');
}

const STATUS: Record<string, number> = {'pappai.permission_denied': 403, 'pappai.not_found': 404, 'pappai.file_exists': 409, 'pappai.not_empty': 409,
  'pappai.invalid_input': 400, 'pappai.wrong_type': 400};
export function fileStatus(e: unknown): number | undefined {
  return e instanceof PappaiError ? STATUS[e.code] ?? 500 : undefined;
}

// The path as sent: new URL() would resolve dot segments before they can be refused.
const rawPath = (req: IncomingMessage) => (req.url ?? '/').split('?')[0];
const connFor = (ctx: Context, req: IncomingMessage) => new Connection(ctx, webIdentity(ctx, req), () => {});
const op = (conn: Connection, name: string, params: Record<string, unknown>) => fileOperation(conn, name, params) as Promise<any>;

// sink returns false to stop (the client went away).
async function readRange(conn: Connection, path: string, start: number, end: number, sink: (b: Buffer) => boolean | Promise<boolean>) {
  for (let offset = start; offset <= end; offset += CHUNK) {
    const r = await op(conn, 'read', {path, offset, length: Math.min(CHUNK, end - offset + 1)});
    const b = Buffer.from(r.content, 'base64');
    if (!b.length || !await sink(b)) break;
  }
}

// Writes with backpressure; false once the response is gone.
async function deliver(res: ServerResponse, b: Buffer): Promise<boolean> {
  if (res.destroyed) return false;
  if (!res.write(b)) await new Promise(r => { res.once('drain', r); res.once('close', r); });
  return !res.destroyed;
}

export async function getFile(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const conn = connFor(ctx, req);
  const path = filePath(rawPath(req), '/api/files');
  const st = await op(conn, 'stat', {path});
  if (st.type === 'directory') {
    res.writeHead(200, {'content-type': 'application/json', ...SAFE_HEADERS});
    res.end(JSON.stringify(await op(conn, 'list', {path})));
    return;
  }
  if (st.type !== 'file') throw new HttpError(400, 'Not a regular file');
  const size: number = st.size;
  let start = 0, end = size - 1, status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, {'content-range': `bytes */${size}`, ...SAFE_HEADERS});
      res.end();
      return;
    }
    status = 206;
  }
  const name = path.split('/').pop() || 'file';
  res.writeHead(status, {'content-type': 'application/octet-stream', 'content-length': String(size ? end - start + 1 : 0), 'accept-ranges': 'bytes',
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, ...(status === 206 ? {'content-range': `bytes ${start}-${end}/${size}`} : {}), ...SAFE_HEADERS});
  if (size) await readRange(conn, path, start, end, b => deliver(res, b));
  res.end();
}

// The body goes to a temporary file next to the target in 1 MiB appends, then replaces (or creates) it in one move.
export async function putFile(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const conn = connFor(ctx, req);
  const url = new URL(req.url ?? '/', 'http://x');
  const path = filePath(rawPath(req), '/api/files');
  const mode = url.searchParams.get('mode') ?? 'replace';
  if (mode !== 'create' && mode !== 'replace') throw new HttpError(400, 'mode is create or replace');
  if (path === '/') throw new HttpError(400, 'Invalid path');
  if (mode === 'create' && await op(conn, 'stat', {path}).then(() => true, () => false)) throw new PappaiError('pappai.file_exists', 'The file exists');
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  const tmp = `${dir === '/' ? '' : dir}/.${path.split('/').pop()}.upload-${randomUUID()}`;
  let pending = Buffer.alloc(0), created = false;
  const flush = async (data: Buffer) => {
    await op(conn, 'write', {path: tmp, content: data.toString('base64'), encoding: 'base64', mode: created ? 'append' : 'create'});
    created = true;
  };
  try {
    for await (const chunk of req) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      while (pending.length >= CHUNK) { await flush(pending.subarray(0, CHUNK)); pending = pending.subarray(CHUNK); }
    }
    if (pending.length || !created) await flush(pending);
    await op(conn, 'move', {from: tmp, to: path, overwrite: mode === 'replace'});
  } catch (e) {
    if (created) await op(conn, 'remove', {path: tmp}).catch(() => {});
    throw e;
  }
  res.writeHead(200, {'content-type': 'application/json', ...SAFE_HEADERS});
  res.end(JSON.stringify(await op(conn, 'stat', {path})));
}

// A store-only zip, written file by file: directories are walked, names are relative to each requested path.
export async function getZip(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const conn = connFor(ctx, req);
  const url = new URL(req.url ?? '/', 'http://x');
  const roots = url.searchParams.getAll('path').map(p => filePath('/api/files' + p.split('/').map(encodeURIComponent).join('/'), '/api/files'));
  if (!roots.length) throw new HttpError(400, 'path is required');
  const files: {path: string; name: string}[] = [];
  const walk = async (path: string, name: string) => {
    const st = await op(conn, 'stat', {path});
    if (st.type === 'file') files.push({path, name});
    else if (st.type === 'directory') for (const e of (await op(conn, 'list', {path})).entries) await walk(`${path === '/' ? '' : path}/${e.name}`, `${name}/${e.name}`);
  };
  for (const r of roots) await walk(r, r.split('/').pop() || 'root');
  res.writeHead(200, {'content-type': 'application/zip', 'content-disposition': 'attachment; filename="files.zip"', ...SAFE_HEADERS});
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const parts: Buffer[] = [];
    const st = await op(conn, 'stat', {path: f.path});
    if (res.destroyed) return;
    if (st.size) await readRange(conn, f.path, 0, st.size - 1, b => { parts.push(b); return true; });
    const data = Buffer.concat(parts);
    const name = Buffer.from(f.name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    res.write(local); res.write(name); res.write(data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  res.end(Buffer.concat([dir, end]));
}
