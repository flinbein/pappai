// Public HTTP of an APP on its own host, apps.host with {id} replaced by the APP's node ID (pappai-app-{id}.example.eu).
// Each APP is its own origin, apart from the panel and from other APPs. A stopped APP, or a socket that does not appear
// within 10 s, answers 503; no node, not an APP or no http permit answer the same 404; an APP without an HTTP handler
// answers 404 saying so. The panel's session cookie and credentials never reach the APP.
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Context } from './context.ts';
import { HttpError } from './http.ts';
import { PappaiError } from './protocol.ts';
import { httpAllowed } from './app-host.ts';

export { appHostId, appUrl } from './app-host.ts';

const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const isSocket = (p: string) => { try { return lstatSync(p).isSocket(); } catch { return false; } };

// The host path of the socket the controller connects to, after taking it over from the APP. A socket the APP offers
// again (a handler that binds anew, as uvicorn --reload does) is taken over again; stale: the live socket refused a
// connection, so it is not used and the call waits for a new one.
async function appSocket(ctx: Context, id: string, stale = false): Promise<string> {
  if (!httpAllowed(ctx, id)) throw new HttpError(404, 'Not found');
  let offered: string;
  try { offered = await ctx.apps!.httpSocket!(id); } catch (e) {
    if (e instanceof PappaiError && e.code === 'pappai.not_found') throw new HttpError(404, 'The app has no HTTP handler');
    throw new HttpError(503, 'The app is not running');
  }
  // The APP controls the directory of the socket it offers and could put a link there. The controller moves the entry
  // into its own directory first (rename never follows a link), then checks that what it moved is a socket.
  const live = join(ctx.apps!.httpDirs!(id).live, 'http.sock');
  const deadline = Date.now() + (ctx.httpWaitMs ?? 10_000);
  for (;;) {
    if (existsSync(offered) || isLink(offered)) {
      mkdirSync(dirname(live), {recursive: true, mode: 0o700});
      renameSync(offered, live);
      if (!isSocket(live)) { rmSync(live, {force: true}); throw new HttpError(503, 'The app did not open its HTTP socket'); }
      return live;
    }
    if (!stale && isSocket(live)) return live;
    if (Date.now() > deadline) throw new HttpError(503, 'The app did not open its HTTP socket');
    await new Promise(r => setTimeout(r, 50));
  }
}

const connected = (path: string) => new Promise<Socket>((resolve, reject) => {
  const s = connect(path);
  s.once('connect', () => { s.removeAllListeners('error'); resolve(s); });
  s.once('error', reject);
});

// A connection to the APP's socket. A live socket that nobody listens on any more (ECONNREFUSED) or that is gone
// (ENOENT) is dropped, and the socket the APP offers next is taken over.
async function appConnection(ctx: Context, id: string): Promise<Socket> {
  try { return await connected(await appSocket(ctx, id)); } catch (e: any) {
    if (e instanceof HttpError) throw e;
    if (e?.code !== 'ECONNREFUSED' && e?.code !== 'ENOENT') throw new HttpError(503, 'The app did not answer');
  }
  try { return await connected(await appSocket(ctx, id, true)); } catch (e) {
    throw e instanceof HttpError ? e : new HttpError(503, 'The app did not answer');
  }
}

function stripPanelCookies(cookie: string | undefined): string | undefined {
  const kept = (cookie ?? '').split(';').map(c => c.trim()).filter(c => c && !/^(__Host-)?pappai_session=/.test(c));
  return kept.length ? kept.join('; ') : undefined;
}

const DROPPED = new Set(['authorization', 'x-pappai-elevation', 'cookie']);

function forwardedHeaders(req: IncomingMessage): Record<string, string | string[]> {
  const headers: Record<string, any> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROPPED.has(k) && v !== undefined) headers[k] = v;
  const cookie = stripPanelCookies(req.headers.cookie);
  if (cookie) headers.cookie = cookie;
  return headers;
}

export async function proxyApp(ctx: Context, req: IncomingMessage, res: ServerResponse, id: string) {
  const socket = await appConnection(ctx, id);
  // The exchange ends when the client's response closes. A client that goes away cancels the APP's request; an APP
  // that fails after its headers were sent cuts the client's response (there is no other way to report it).
  await new Promise<void>((resolve, reject) => {
    const up = request({createConnection: () => socket, method: req.method, path: req.url ?? '/', headers: forwardedHeaders(req)}, upstream => {
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.pipe(res);
      upstream.on('error', () => res.destroy());
      upstream.on('close', () => { if (!upstream.complete) res.destroy(); });
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); resolve(); });
    up.on('error', () => {
      if (res.headersSent) { res.destroy(); resolve(); } else reject(new HttpError(503, 'The app did not answer'));
    });
    req.pipe(up);
  });
}

// An upgrade (WebSocket) to an APP host: the request goes to the APP's socket as written, then bytes flow both ways.
export async function proxyAppUpgrade(ctx: Context, req: IncomingMessage, client: Duplex, head: Buffer, id: string) {
  const upstream = await appConnection(ctx, id);
  const lines = [`${req.method} ${req.url ?? '/'} HTTP/1.1`];
  for (const [k, v] of Object.entries(forwardedHeaders(req))) for (const one of [v].flat()) lines.push(`${k}: ${one}`);
  upstream.write(lines.join('\r\n') + '\r\n\r\n');
  if (head.length) upstream.write(head);
  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
  upstream.on('close', () => client.destroy());
  client.on('close', () => upstream.destroy());
  upstream.pipe(client);
  client.pipe(upstream);
}
