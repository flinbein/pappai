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
import { bodyChunks, HttpError, webIdentity } from './http.ts';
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
  // A Range we cannot use (several ranges, last before first, bad syntax) is ignored: the whole file, 200 (RFC 9110
  // 14.2). A satisfiable-looking range that starts past the end is 416.
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (range && (range[1] || range[2]) && !(range[1] && range[2] && Number(range[2]) < Number(range[1]))) {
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
// The temporary file must sit on the target's filesystem for the move to be atomic, so it stays in the target's
// directory, under a fixed-length hidden name (a name derived from the target could exceed NAME_MAX). create moves
// by link, so a file that appeared meanwhile is never replaced; replace keeps the replaced file's mode. Any failure,
// a client that leaves included, removes the temporary file.
export async function putFile(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const conn = connFor(ctx, req);
  const url = new URL(req.url ?? '/', 'http://x');
  const path = filePath(rawPath(req), '/api/files');
  const mode = url.searchParams.get('mode') ?? 'replace';
  if (mode !== 'create' && mode !== 'replace') throw new HttpError(400, 'mode is create or replace');
  if (path === '/') throw new HttpError(400, 'Invalid path');
  if (mode === 'create' && await op(conn, 'stat', {path}).then(() => true, () => false)) throw new PappaiError('pappai.file_exists', 'The file exists');
  const dir = path.slice(0, path.lastIndexOf('/')) || '/';
  const tmp = `${dir === '/' ? '' : dir}/.pappai-upload-${randomUUID()}`;
  let pending = Buffer.alloc(0), started = false;
  const flush = async (data: Buffer) => {
    const first = !started;
    started = true;
    await op(conn, 'write', {path: tmp, content: data.toString('base64'), encoding: 'base64', mode: first ? 'create' : 'append'});
  };
  try {
    for await (const chunk of bodyChunks(ctx, req)) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      while (pending.length >= CHUNK) { await flush(pending.subarray(0, CHUNK)); pending = pending.subarray(CHUNK); }
    }
    if (pending.length || !created) await flush(pending);
    await op(conn, 'move', {from: tmp, to: path, overwrite: mode === 'replace', preserveMode: true});
  } catch (e) {
    if (started) await op(conn, 'remove', {path: tmp}).catch(() => {});
    throw e;
  }
  res.writeHead(200, {'content-type': 'application/json', ...SAFE_HEADERS});
  res.end(JSON.stringify(await op(conn, 'stat', {path})));
}

const U32 = 0xFFFFFFFF;
const DOS_DATE = 0x21;   // 1980-01-01: entries carry no times

// zip64 extended information: the 8-byte values whose 4-byte fields hold 0xFFFFFFFF, in the order of the format.
function zip64Extra(values: number[]): Buffer {
  const b = Buffer.alloc(4 + 8 * values.length);
  b.writeUInt16LE(1, 0); b.writeUInt16LE(8 * values.length, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + 8 * i));
  return b;
}

// A streamed store-only zip. Each entry's CRC follows its data in a data descriptor, so a file is read once. zip64
// is used per entry when its size or offset needs it (decided before the data, from the size the entry cannot
// exceed) and for the end records when the entry count, directory size or offset needs it; force64 always uses it.
export class ZipWriter {
  #offset = 0;
  #central: Buffer[] = [];
  #count = 0;
  #out: (b: Buffer) => Promise<boolean>;
  #force64: boolean;
  constructor(out: (b: Buffer) => Promise<boolean>, opts: {force64?: boolean} = {}) { this.#out = out; this.#force64 = !!opts.force64; }

  async #emit(b: Buffer) { this.#offset += b.length; return this.#out(b); }

  // read passes the entry's bytes (at most maxSize) to its sink; false from any step means the reader went away.
  async entry(name: string, maxSize: number, read: (sink: (b: Buffer) => Promise<boolean>) => Promise<void>, executable = false): Promise<boolean> {
    const nameBuf = Buffer.from(name);
    const offset = this.#offset;
    const z64 = this.#force64 || maxSize >= U32 || offset >= U32;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(z64 ? 45 : 20, 4); local.writeUInt16LE(0x0808, 6); local.writeUInt16LE(DOS_DATE, 12);
    if (z64) { local.writeUInt32LE(U32, 18); local.writeUInt32LE(U32, 22); }
    const localExtra = z64 ? zip64Extra([0, 0]) : Buffer.alloc(0);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(localExtra.length, 28);
    if (!await this.#emit(Buffer.concat([local, nameBuf, localExtra]))) return false;
    let crc = 0, size = 0, open = true;
    await read(async b => { crc = crc32(b, crc); size += b.length; open = await this.#emit(b); return open; });
    if (!open) return false;
    const dd = Buffer.alloc(z64 ? 24 : 16);
    dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4);
    if (z64) { dd.writeBigUInt64LE(BigInt(size), 8); dd.writeBigUInt64LE(BigInt(size), 16); } else { dd.writeUInt32LE(size, 8); dd.writeUInt32LE(size, 12); }
    if (!await this.#emit(dd)) return false;
    const c64 = this.#force64 || size >= U32 || offset >= U32;
    const extra = c64 ? zip64Extra([size, size, offset]) : Buffer.alloc(0);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE((3 << 8) | 45, 4); c.writeUInt16LE(z64 || c64 ? 45 : 20, 6); c.writeUInt16LE(0x0808, 8);
    c.writeUInt16LE(DOS_DATE, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(c64 ? U32 : size, 20); c.writeUInt32LE(c64 ? U32 : size, 24);
    c.writeUInt16LE(nameBuf.length, 28); c.writeUInt16LE(extra.length, 30);
    c.writeUInt32LE(((executable ? 0o100755 : 0o100644) << 16) >>> 0, 38); c.writeUInt32LE(c64 ? U32 : offset, 42);
    this.#central.push(c, nameBuf, extra);
    this.#count++;
    return true;
  }

  async finish(): Promise<boolean> {
    const dir = Buffer.concat(this.#central);
    const dirOffset = this.#offset;
    const z64 = this.#force64 || this.#count >= 0xFFFF || dir.length >= U32 || dirOffset >= U32;
    const parts = [dir];
    if (z64) {
      const rec = Buffer.alloc(56);
      rec.writeUInt32LE(0x06064b50, 0); rec.writeBigUInt64LE(44n, 4); rec.writeUInt16LE(45, 12); rec.writeUInt16LE(45, 14);
      rec.writeBigUInt64LE(BigInt(this.#count), 24); rec.writeBigUInt64LE(BigInt(this.#count), 32);
      rec.writeBigUInt64LE(BigInt(dir.length), 40); rec.writeBigUInt64LE(BigInt(dirOffset), 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(dirOffset + dir.length), 8); loc.writeUInt32LE(1, 16);
      parts.push(rec, loc);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(z64 ? 0xFFFF : this.#count, 8); end.writeUInt16LE(z64 ? 0xFFFF : this.#count, 10);
    end.writeUInt32LE(z64 ? U32 : dir.length, 12); end.writeUInt32LE(z64 ? U32 : dirOffset, 16);
    parts.push(end);
    return this.#emit(Buffer.concat(parts));
  }
}

// An entry name: a backslash would be a separator to Windows extractors, so it becomes "_".
const entryName = (name: string) => name.replace(/\\/g, '_');

// A requested path's name in the zip, unique among the requested paths: "a.txt", then "a (2).txt", "a (3).txt".
function uniqueName(name: string, used: Set<string>, isFile: boolean): string {
  let candidate = name;
  const dot = isFile ? name.lastIndexOf('.') : -1;
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 2; used.has(candidate); i++) candidate = `${stem} (${i})${ext}`;
  used.add(candidate);
  return candidate;
}

// A streamed zip, file by file: directories are walked, names are relative to each requested path.
export async function getZip(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const conn = connFor(ctx, req);
  const url = new URL(req.url ?? '/', 'http://x');
  const roots = url.searchParams.getAll('path').map(p => filePath('/api/files' + p.split('/').map(encodeURIComponent).join('/'), '/api/files'));
  if (!roots.length) throw new HttpError(400, 'path is required');
  const files: {path: string; name: string; size: number; executable: boolean}[] = [];
  const walk = async (path: string, name: string, st?: any) => {
    st ??= await op(conn, 'stat', {path});
    if (st.type === 'file') files.push({path, name: entryName(name), size: st.size, executable: !!st.executable});
    else if (st.type === 'directory') for (const e of (await op(conn, 'list', {path})).entries) await walk(`${path === '/' ? '' : path}/${e.name}`, `${name}/${e.name}`, e);
  };
  const used = new Set<string>();
  for (const r of new Set(roots)) {
    const st = await op(conn, 'stat', {path: r});
    await walk(r, uniqueName(r.split('/').pop() || 'root', used, st.type === 'file'), st);
  }
  res.writeHead(200, {'content-type': 'application/zip', 'content-disposition': 'attachment; filename="files.zip"', ...SAFE_HEADERS});
  const zip = new ZipWriter(b => deliver(res, b));
  for (const f of files) {
    const ok = await zip.entry(f.name, f.size, async sink => { if (f.size) await readRange(conn, f.path, 0, f.size - 1, sink); }, f.executable);
    if (!ok) return;
  }
  await zip.finish();
  res.end();
}
