// The panel's web socket /api/ws/web?as=ID: the pappai protocol, one JSON message per frame. A socket whose first
// message is {"stream": {...}} carries the raw bytes of a stream instead. The identity is checked on connecting and
// again before every request; a failed check closes the socket.
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { createWebSocketStream, WebSocketServer, type WebSocket } from 'ws';
import { resolveWebIdentity } from './auth.ts';
import { Connection, type Identity } from './connection.ts';
import type { Context } from './context.ts';
import { HttpError, originAllowed, webIdentity } from './http.ts';
import { builtinOps } from './ops.ts';

type Upgrade = (ctx: Context, req: IncomingMessage, ws: WebSocket, identity: Identity) => void;

function reject(socket: Duplex, status: number, message: string) {
  socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Upgrades requests for the given paths after checking Origin and the identity.
export function attachWebSockets(server: Server, ctx: Context, routes: Record<string, Upgrade> = {'/api/ws/web': serveWeb}) {
  const wss = new WebSocketServer({noServer: true, maxPayload: 16 * 1024 * 1024});
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const route = routes[path];
    if (!route) return reject(socket, 404, 'Not Found');
    if (!originAllowed(ctx, req)) return reject(socket, 403, 'Forbidden');
    let identity: Identity;
    try { identity = webIdentity(ctx, req); } catch (e) {
      return reject(socket, e instanceof HttpError ? e.status : 500, e instanceof HttpError && e.status === 401 ? 'Unauthorized' : 'Forbidden');
    }
    wss.handleUpgrade(req, socket, head, ws => route(ctx, req, ws, identity));
  });
  return wss;
}

// Re-resolves the identity of the request; false when it is no longer available.
function stillValid(ctx: Context, req: IncomingMessage, identity: Identity): boolean {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    const now = resolveWebIdentity(ctx, {cookie: req.headers.cookie, as: url.searchParams.get('as'),
      elevation: (req.headers['x-pappai-elevation'] as string | undefined) ?? url.searchParams.get('elevation') ?? undefined});
    return now.nodeId === identity.nodeId && now.owner === identity.owner;
  } catch { return false; }
}

export function serveWeb(ctx: Context, req: IncomingMessage, ws: WebSocket, identity: Identity) {
  let conn: Connection | undefined;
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
