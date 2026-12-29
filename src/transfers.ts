// Files between the browser and a program in a terminal of the panel: `pappai upload` and `pappai download`. The
// panel opens a terminal and answers its requests; the terminal is part of the identity of the process in it, and a
// process that gives its terminal on (`call` and `run` with a terminal) gives the requests on with it. So the controller
// knows which browser to ask without any ID in the environment.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sessionOf } from './auth.ts';
import type { Connection, Identity, Op } from './connection.ts';
import type { Context } from './context.ts';
import { PappaiError } from './protocol.ts';

const MAX_TRANSFERS = 8;     // unfinished ones per terminal
const MAX_FILES = 1000;      // chosen for one upload
const PROGRESS_MS = 500;

type Chosen = {name: string; size: number};
type Transfer = {id: string; conn: Connection; abort: AbortController; bytes: number; progress(count: number): void; end(): void;
  choose?: (files: unknown) => void; files?: Chosen[]; asked: Set<number>};
type Download = {account: string; streamKey: string; sent?: number; sentNow?: () => void; serve(res: ServerResponse): Promise<void>};
export type Downloads = Map<string, Download>;
export type TerminalTransfers = {
  download: Op; sent: Op; upload: Op; receive: Op;
  // A text frame of the panel; false when it is about something else.
  frame(m: any): boolean;
  // The same terminal for a process in it: signal ends the transfers of that process.
  within(signal: AbortSignal): TerminalTransfers;
};

const cancelled = (message = 'Cancelled') => new PappaiError('pappai.cancelled', message);
const invalid = (message: string) => new PappaiError('pappai.invalid_input', message);
const object = (v: unknown): Record<string, any> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid('The parameters must be an object');
  return v as Record<string, any>;
};
const isSize = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

// A name for one file in a folder: nothing that leaves it or acts as a key in a terminal.
export function isFileName(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[/\\\p{Cc}\p{Cs}]/u.test(name)
    && Buffer.byteLength(name) <= 255;
}

function notFound(res: ServerResponse) {
  res.writeHead(404, {'content-type': 'text/plain', 'cache-control': 'no-store'});
  res.end('No such transfer');
}

// The transfers of one terminal. opener: who has it on the screen. send: a frame to the panel. signal: the terminal ends.
export function terminalTransfers(ctx: Context, opener: Identity, send: (frame: object) => void, signal: AbortSignal): TerminalTransfers {
  const account = opener.account;
  const transfers = new Map<string, Transfer>();
  const downloads: Downloads = ctx.downloads ??= new Map();

  // Another node than the opener's (an APP, a lease) is named to the person, who then always confirms. What the opener
  // lent to a call acts for the opener. A lease for one call has no name of its own: its holder is named.
  const from = ({identity: {nodeId, lease}}: Connection) => {
    const lent = lease && ctx.leases.get(lease.id)?.ephemeral;
    if (nodeId === opener.nodeId || lent && lease.lessor === (opener.lease?.lessor ?? opener.nodeId)) return {};
    const id = lent ? lease.holder : nodeId;
    return {from: [...(ctx.tree.get(id)?.name ?? id).replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 100).join('')};
  };

  // Lives until end(), the end of its connection or the end of the terminal; abort then rejects what waits.
  function open(conn: Connection, signal: AbortSignal): Transfer {
    if (transfers.size >= MAX_TRANSFERS) throw new PappaiError('pappai.failed', `At most ${MAX_TRANSFERS} transfers can wait in one terminal`, {reason: 'too_many'});
    if (signal.aborted) throw cancelled('The terminal ended');
    const id = randomBytes(16).toString('hex'), abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const t: Transfer = {id, conn, abort, bytes: 0, asked: new Set(),
      progress(count: number) {
        t.bytes += count;
        timer ??= setTimeout(() => { timer = undefined; send({transferProgress: {id, bytes: t.bytes}}); }, PROGRESS_MS);
      },
      end() {
        if (!transfers.delete(id)) return;
        clearTimeout(timer);
        release();
        signal.removeEventListener('abort', stop);
        abort.abort();
        send({transferEnd: {id}});
      }};
    const stop = () => t.end();
    transfers.set(id, t);
    signal.addEventListener('abort', stop, {once: true});
    const release = conn.onClose(stop);
    return t;
  }
  const aborted = (t: Transfer) => new Promise<never>((_, reject) => {
    if (t.abort.signal.aborted) reject(cancelled());
    t.abort.signal.addEventListener('abort', () => reject(cancelled()), {once: true});
  });

  const download = (signal: AbortSignal): Op => async (params, conn) => {
    const {name, size, streamKey} = object(params);
    if (!isFileName(name)) throw invalid('name is the name of a file, without a folder');
    // The panel shows the name; these would display another extension than the file has.
    if (/[\u202a-\u202e\u2066-\u2069]/.test(name)) throw invalid('name has characters that change the text direction');
    if (size !== undefined && !isSize(size)) throw invalid('size is a number of bytes');
    if (account === undefined) throw new PappaiError('pappai.permission_denied', 'The terminal has no account');
    const t = open(conn, signal);
    // Known before its stream comes: a short program may report the end first.
    const d: Download = {account, streamKey, serve: async res => notFound(res)};
    downloads.set(t.id, d);
    try {
      const stream = (await ctx.streams.expect(streamKey, conn.identity.nodeId, ['data'], ctx.streamTimeoutMs ?? 10_000, t.abort.signal)).get('data')!;
      stream.on('error', () => {});
      t.abort.signal.addEventListener('abort', () => stream.destroy(), {once: true});
      if (t.abort.signal.aborted) { stream.destroy(); throw cancelled(); }
      const served = new Promise<void>((resolve, reject) => {
        d.serve = res => {
          d.serve = async other => notFound(other);   // once
          return serve(t, d, stream, name, size, res).then(resolve, reject);
        };
      });
      served.catch(() => {});
      send({transfer: {id: t.id, kind: 'download', name, ...(size === undefined ? {} : {size}), ...from(conn)}});
      await Promise.race([served, aborted(t)]);
      return {};
    } finally {
      downloads.delete(t.id);
      t.end();
    }
  };

  // The program sent everything. The end of its stream alone does not say so: a killed program ends it too.
  const sent: Op = (params, conn) => {
    const {streamKey, bytes} = object(params);
    const d = [...downloads.entries()].find(([id, d]) => d.streamKey === streamKey && transfers.get(id)?.conn === conn)?.[1];
    if (!d) throw new PappaiError('pappai.not_found', 'No such transfer');
    d.sent = bytes as number;
    d.sentNow?.();
    return {};
  };

  async function serve(t: Transfer, d: Download, stream: Duplex, name: string, size: number | undefined, res: ServerResponse) {
    const stop = () => res.destroy();
    t.abort.signal.addEventListener('abort', stop, {once: true});
    try {
      res.writeHead(200, {'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(size === undefined ? {} : {'content-length': String(size)})});
      res.flushHeaders();
      send({transferProgress: {id: t.id, bytes: 0}});
      let bytes = 0;
      const count = new Transform({transform(chunk, _e, cb) {
        bytes += chunk.length;
        if (size !== undefined && bytes > size) return cb(new Error('The file is larger than announced'));
        t.progress(chunk.length);
        cb(null, chunk);
      }, flush(cb) {
        // Before the response ends: afterwards the browser takes the file for complete.
        const check = () => cb(d.sent === bytes && (size === undefined || size === bytes) ? null : new Error('The program stopped before the end'));
        if (d.sent !== undefined) check(); else d.sentNow = check;
      }});
      await pipeline(stream, count, res, {signal: t.abort.signal});
    } catch (e) {
      res.destroy();
      throw t.abort.signal.aborted ? cancelled() : new PappaiError('pappai.failed', 'The download was interrupted', {reason: 'interrupted'});
    } finally { t.abort.signal.removeEventListener('abort', stop); }
  }

  const upload = (signal: AbortSignal): Op => async (params, conn) => {
    const {prompt, multiple, fileId} = object(params);
    if (typeof prompt !== 'string') throw invalid('prompt is a text');
    if (fileId !== undefined && (typeof fileId !== 'string' || fileId.length > 200)) throw invalid('fileId is a text');
    const t = open(conn, signal);
    try {
      const chosen = new Promise<Chosen[]>((resolve, reject) => {
        t.choose = files => {
          t.choose = undefined;
          if (Array.isArray(files) && files.length > MAX_FILES) return reject(new PappaiError('pappai.failed', `At most ${MAX_FILES} files at once`, {reason: 'too_many'}));
          const ok = Array.isArray(files) && files.length > 0 && files.length <= (multiple === true ? MAX_FILES : 1)
            && files.every(f => f && isFileName(f.name) && isSize(f.size)) && new Set(files.map(f => f.name)).size === files.length;
          if (!ok) return reject(new PappaiError('pappai.failed', 'The browser offered files with unusable names', {reason: 'names'}));
          resolve(files.map(f => ({name: f.name, size: f.size})));
        };
      });
      chosen.catch(() => {});
      const text = prompt.replace(/[\p{C}\s]+/gu, ' ').trim();
      send({transfer: {id: t.id, kind: 'upload', prompt: [...text].slice(0, 200).join('') || 'upload', multiple: multiple === true, ...(fileId ? {fileId} : {}), ...from(conn)}});
      t.files = await Promise.race([chosen, aborted(t)]);
      return {transfer: t.id, files: t.files};
    } catch (e) { t.end(); throw e; }
  };

  // One chosen file. The transfer itself ends with the program's connection.
  const receive: Op = async (params, conn) => {
    const {transfer, index, streamKey} = object(params);
    const t = transfers.get(transfer);
    const file = t?.conn === conn && !t.asked.has(index) ? t.files?.[index] : undefined;   // each file once
    if (!t || !file) throw t || typeof transfer !== 'string' ? invalid('No such file') : cancelled();
    t.asked.add(index);
    const wait = ctx.streams.expect(streamKey, {browser: [opener.nodeId, ...(opener.lease ? [opener.lease.holder] : [])], program: [conn.identity.nodeId]}, ['browser', 'program'], ctx.streamTimeoutMs ?? 10_000, t.abort.signal);
    wait.catch(() => {});
    send({transferSend: {id: t.id, index, key: streamKey}});
    let bytes = 0;
    try {
      const streams = await wait;
      const count = new Transform({transform(chunk, _e, cb) { bytes += chunk.length; t.progress(chunk.length); cb(null, chunk); }});
      await pipeline(streams.get('browser')!, count, streams.get('program')!, {signal: t.abort.signal});
    } catch {
      if (t.abort.signal.aborted) throw cancelled();
      bytes = -1;
    }
    if (bytes !== file.size) throw new PappaiError('pappai.failed', 'The upload was interrupted', {reason: 'interrupted'});
    return {};
  };

  const frame = (m: any): boolean => {
    if (m?.transferCancel) transfers.get(m.transferCancel.id)?.end();
    else if (m?.transferFiles) transfers.get(m.transferFiles.id)?.choose?.(m.transferFiles.files);
    else return false;
    return true;
  };
  const within = (signal: AbortSignal): TerminalTransfers => ({download: download(signal), sent, upload: upload(signal), receive, frame,
    within: inner => within(AbortSignal.any([signal, inner]))});
  return within(signal);
}

// The terminals of the calls that were given a lease. What works through the lease of a call asks in the terminal of that
// call, also in a process that the APP started elsewhere, such as the commands of an agent beside its window.
const lentTo = new WeakMap<Context, Map<string, TerminalTransfers>>();
export function lendTerminal(ctx: Context, lease: string, terminal: TerminalTransfers): () => void {
  let of = lentTo.get(ctx);
  if (!of) lentTo.set(ctx, of = new Map());
  of.set(lease, terminal);
  return () => { of.delete(lease); };
}
export const terminalOf = (ctx: Context, {terminal, lease}: Identity): TerminalTransfers | undefined => terminal ?? (lease && lentTo.get(ctx)?.get(lease.id));

const inTerminal = (op: 'download' | 'sent' | 'upload' | 'receive'): Op => (params, conn) => {
  const terminal = terminalOf(conn.ctx, conn.identity);
  if (!terminal) throw new PappaiError('pappai.failed', 'upload and download work only in a terminal of the pappai panel', {reason: 'no_terminal'});
  return terminal[op](params, conn);
};
export const transferOps: [string, Op][] = [['terminal.download', inTerminal('download')], ['terminal.download.sent', inTerminal('sent')],
  ['terminal.upload', inTerminal('upload')], ['terminal.upload.receive', inTerminal('receive')]];

// GET /api/transfers/ID: the browser fetches a download once, with a session of the account that has the terminal.
export async function getTransfer(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const id = new URL(req.url ?? '/', 'http://x').pathname.slice('/api/transfers/'.length);
  const d = ctx.downloads?.get(id), session = sessionOf(ctx, req.headers.cookie);
  if (!d || session?.account !== d.account) notFound(res);
  else await d.serve(res);
}
