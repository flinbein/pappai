// The panel's web socket /api/ws/web?as=ID: the pappai protocol, one JSON message per frame. A socket whose first
// message is {"stream": {...}} carries the raw bytes of a stream instead. The identity is checked on connecting and
// again before every request; a failed check closes the socket.
import type { IncomingMessage, Server } from 'node:http';
import { Duplex, PassThrough, Writable } from 'node:stream';
import { createWebSocketStream, WebSocketServer, type WebSocket } from 'ws';
import { appHostId, proxyAppUpgrade } from './app-http.ts';
import { resolveWebIdentity } from './auth.ts';
import { Connection, type Identity } from './connection.ts';
import type { Context } from './context.ts';
import { HttpError, originAllowed, webIdentity } from './http.ts';
import { builtinOps } from './ops.ts';
import { launch } from './process.ts';
import { PappaiError } from './protocol.ts';
import { PTY_FORWARD, terminalArgv, terminalControl, terminalSize } from './terminal.ts';
import { terminalTransfers } from './transfers.ts';

type Upgrade = (ctx: Context, req: IncomingMessage, ws: WebSocket, identity: Identity) => void;

function reject(socket: Duplex, status: number, message: string) {
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Upgrades requests for the given paths after checking Origin and the identity.
export function attachWebSockets(server: Server, ctx: Context, routes: Record<string, Upgrade> = {'/api/ws/web': serveWeb, '/api/ws/terminal': serveTerminal}) {
  const wss = new WebSocketServer({noServer: true, maxPayload: 16 * 1024 * 1024});
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    // An APP host: the APP's own origin, so the upgrade goes to the APP as it is.
    const appId = appHostId(ctx, req.headers.host);
    if (appId !== null) {
      proxyAppUpgrade(ctx, req, socket, head, appId).catch(e => reject(socket, e instanceof HttpError ? e.status : 502, e instanceof HttpError && e.status === 404 ? 'Not Found' : 'Service Unavailable'));
      return;
    }
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const route = routes[path];
    if (!route) return reject(socket, 404, 'Not Found');
    if (!originAllowed(ctx, req)) return reject(socket, 403, 'Forbidden');
    let identity: Identity;
    try { identity = webIdentity(ctx, req); } catch (e) {
      return reject(socket, e instanceof HttpError ? e.status : 500, e instanceof HttpError && e.status === 401 ? 'Unauthorized' : 'Forbidden');
    }
    wss.handleUpgrade(req, socket, head, ws => { keepAlive(ctx, ws); route(ctx, req, ws, identity); });
  });
  return wss;
}

// Proxies close a web socket without traffic (Cloudflare after 100 s), and a closed protocol socket cancels its calls,
// such as a method terminal whose bytes travel on another socket. A browser answers a ping by itself.
function keepAlive(ctx: Context, ws: WebSocket) {
  const timer = setInterval(() => { if (ws.readyState === ws.OPEN) ws.ping(); }, ctx.webPingMs ?? 30_000);
  ws.once('close', () => clearInterval(timer));
}

// Re-resolves the identity of the request; false when it is no longer available.
// touch: false for the background timer, so that an idle tab's elevation and session still lapse.
function stillValid(ctx: Context, req: IncomingMessage, identity: Identity, touch = true): boolean {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    const now = resolveWebIdentity(ctx, {cookie: req.headers.cookie, as: url.searchParams.get('as'),
      elevation: (req.headers['x-pappai-elevation'] as string | undefined) ?? url.searchParams.get('elevation') ?? undefined}, {touch});
    return now.nodeId === identity.nodeId && now.owner === identity.owner;
  } catch { return false; }
}

export function serveWeb(ctx: Context, req: IncomingMessage, ws: WebSocket, identity: Identity) {
  let conn: Connection | undefined;
  // The identity is re-checked on a timer too, so a socket that only listens (or carries a stream) closes after logout.
  const timer = setInterval(() => {
    if (stillValid(ctx, req, identity, false)) return;
    ws.close(1008, 'Identity no longer valid');
    conn?.close();
  }, ctx.webCheckMs ?? 5000);
  ws.once('close', () => clearInterval(timer));
  ws.once('message', first => {
    let header: any;
    try { header = JSON.parse(String(first)); } catch { header = undefined; }
    if (header && typeof header === 'object' && header.stream) {
      const duplex = createWebSocketStream(ws);
      duplex.on('error', () => {});
      const s = header.stream;
      const ok = typeof s.key === 'string' ? ctx.streams.accept(duplex as never, identity, s) : !!ctx.apps?.acceptCallStream?.(duplex, identity, s);
      if (!ok) ws.close(1008, 'Unknown stream');
      return;
    }
    conn = new Connection(ctx, identity, line => { if (ws.readyState === ws.OPEN) ws.send(line.trimEnd()); }, builtinOps);
    ctx.bus.attach(conn);
    // A connection the controller closes (a stopped USER, a revoked lease) closes its socket.
    conn.onClose(() => { if (ws.readyState === ws.OPEN) ws.close(1008, 'Identity no longer valid'); });
    const onMessage = (data: unknown) => {
      if (!stillValid(ctx, req, identity)) {
        let id: unknown = null;
        try { id = JSON.parse(String(data)).id ?? null; } catch { /* not JSON */ }
        ws.send(JSON.stringify({id, error: {code: 'pappai.permission_denied', message: 'The session or identity is no longer valid'}}));
        ws.close(1008, 'Identity no longer valid');
        conn!.close();
        return;
      }
      conn!.receive(Buffer.from(String(data) + '\n'));
      if (conn!.closed) ws.close();
    };
    ws.on('message', onMessage);
    onMessage(first);
  });
  ws.on('close', () => conn?.close());
  ws.on('error', () => conn?.close());
}

// The web terminal /api/ws/terminal?as=ID: the first text frame is {"start": {rows, cols, argv?, cwd?}}, without argv for
// the identity's $SHELL (chosen by terminal-pty.py); binary frames are the terminal's bytes both ways; later text frames {"resize": {rows, cols, …}} and the
// frames of file transfers (transfers.ts). The controller answers {"exit": …} or
// {"error": …} as a text frame and closes. Closing the socket stops the process.
export function serveTerminal(ctx: Context, req: IncomingMessage, ws: WebSocket, identity: Identity) {
  const abort = new AbortController();
  // A terminal ends when its identity is no longer valid: logout, an account in error, a lapsed elevation.
  const timer = setInterval(() => {
    if (stillValid(ctx, req, identity, false)) return;
    abort.abort();
    finish({error: {code: 'pappai.permission_denied', message: 'The session or identity is no longer valid'}});
  }, ctx.webCheckMs ?? 5000);
  ws.once('close', () => clearInterval(timer));
  const input = new PassThrough();
  const output = new Writable({write(chunk, _e, cb) { if (ws.readyState === ws.OPEN) ws.send(chunk, {binary: true}); cb(); }});
  const term = Duplex.from({readable: input, writable: output});
  const control = terminalControl();
  const transfers = terminalTransfers(ctx, identity.account, frame => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame)); }, abort.signal);
  let started = false;
  const finish = (frame: object) => { if (ws.readyState === ws.OPEN) { ws.send(JSON.stringify(frame)); ws.close(); } };
  ws.on('message', (data, binary) => {
    if (binary) { if (started) input.write(data as Buffer); return; }
    let m: any;
    try { m = JSON.parse(String(data)); } catch { return; }
    try {
      if (transfers.frame(m)) return;
      if (m.resize && started) control.resize(terminalSize(m.resize));
      if (!m.start || started) return;
      const size = terminalSize(m.start);
      const argv = Array.isArray(m.start.argv) && m.start.argv.length ? m.start.argv : [];
      const cwd = m.start.cwd ?? '';
      if (typeof cwd !== 'string' || cwd.includes('\0') || (cwd && !cwd.startsWith('/'))) throw new PappaiError('pappai.invalid_input', 'cwd is an absolute path');
      started = true;
      launch(ctx, identity, terminalArgv(argv, size, cwd), {env: {TERM: 'xterm-256color'}, rpc: true, callOps: transfers.ops, signal: abort.signal,
        stdio: {stdin: term, stdout: term}, trustedForward: [PTY_FORWARD], channel: control.channel})
        .then(r => finish({exit: r}), e => finish({error: e instanceof PappaiError ? e.toJSON() : {code: 'pappai.failed', message: 'Cannot start the terminal'}}));
    } catch (e) {
      finish({error: e instanceof PappaiError ? e.toJSON() : {code: 'pappai.failed', message: 'Invalid terminal request'}});
    }
  });
  ws.on('close', () => { abort.abort(); input.end(); });
  ws.on('error', () => abort.abort());
}
