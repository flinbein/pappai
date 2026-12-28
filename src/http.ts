// The HTTP server: sign-in routes under /api/auth. Every state-changing request must come from the configured origin.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { confirmEmail, heldLeases } from './account-ops.ts';
import { accountView, getAccount } from './accounts.ts';
import { getTransfer } from './transfers.ts';
import {
  authenticationOptions, createSession, elevate, endSession, enrollOptions, enrollPasskey, requestLink, resolveWebIdentity, sessionCookieName, sessionOf, SESSION_TTL, verifyPasskey,
} from './auth.ts';
import { getNode } from './db.ts';
import type { Context } from './context.ts';
import { PappaiError } from './protocol.ts';
import { fileStatus, getFile, getZip, putFile } from './http-files.ts';
import { appHostId, proxyApp } from './app-http.ts';
import { DEFAULT_WEB_ROOT, serveWeb } from './web-static.ts';
import { authorizationServerMetadata, authorize, consent, mcpEndpoint, protectedResourceMetadata, register, requestInfo, tokenEndpoint } from './oauth.ts';

const MAX_BODY = 64 * 1024;
// Server limits (docs/dev/web.md, "HTTP limits"): headers within 30 s, a body that pauses longer than the idle limit is
// cut with 408, idle keep-alive connections close after 5 s, and at most MAX_CONNECTIONS sockets are open at once.
const HEADERS_TIMEOUT = 30_000;
const KEEP_ALIVE_TIMEOUT = 5_000;
const MAX_CONNECTIONS = 1024;
export const BODY_IDLE = 30_000;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// The client address for per-client quotas: with http.trustProxy, the last X-Forwarded-For entry (the one the trusted
// proxy appended); otherwise null, and only the global caps apply (a direct peer address would be the proxy's).
export function clientAddress(ctx: Context, req: IncomingMessage): string | null {
  if (!ctx.config?.http?.trustProxy) return null;
  const entries = [req.headers['x-forwarded-for'] ?? []].flat().join(',').split(',').map(s => s.trim()).filter(Boolean);
  return (entries.at(-1) ?? req.socket.remoteAddress ?? '').slice(0, 100) || null;
}

export function originAllowed(ctx: Context, req: IncomingMessage): boolean {
  return req.headers.origin === new URL(ctx.config?.origin ?? 'http://localhost:3000').origin;
}

// The chunks of a request body; a pause longer than the idle limit ends it with 408.
export async function* bodyChunks(ctx: Context, req: IncomingMessage): AsyncGenerator<Buffer> {
  const idle = ctx.httpBodyIdleMs ?? BODY_IDLE;
  const it = req[Symbol.asyncIterator]();
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    const stalled = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError(408, 'The request body stopped arriving')), idle); });
    try {
      // A client that goes away mid-body is not a controller failure.
      const next = it.next().catch(() => { throw new HttpError(400, 'The request body was cut off'); });
      const r = await Promise.race([next, stalled]);
      if (r.done) return;
      yield r.value as Buffer;
    } finally { clearTimeout(timer); }
  }
}

// A small body (up to 64 KiB) as bytes.
export async function readBody(ctx: Context, req: IncomingMessage): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of bodyChunks(ctx, req)) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'The request is too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// A JSON body that must be an object; an empty body is {}.
async function readJson(ctx: Context, req: IncomingMessage): Promise<Record<string, any>> {
  const text = (await readBody(ctx, req)).toString('utf8');
  if (!text) return {};
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new HttpError(400, 'The body is not JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'The body must be a JSON object');
  return v as Record<string, any>;
}

function cookie(ctx: Context, value: string, maxAgeMs: number): string {
  const secure = (ctx.config?.origin ?? '').startsWith('https://') ? '; Secure' : '';
  return `${sessionCookieName(ctx)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store', ...headers});
  res.end(JSON.stringify(body));
}

type Route = (ctx: Context, req: IncomingMessage, res: ServerResponse, body: any) => Promise<void> | void;

function signedIn(ctx: Context, req: IncomingMessage) {
  const s = sessionOf(ctx, req.headers.cookie);
  if (!s) throw new HttpError(401, 'Not signed in');
  return s;
}

const openSession = (ctx: Context, req: IncomingMessage, res: ServerResponse, account: string) => {
  const t = createSession(ctx, account, req.headers['user-agent']);
  send(res, 200, {account: accountView(ctx, getAccount(ctx, account)!)}, {'set-cookie': cookie(ctx, t, SESSION_TTL)});
};

export const AUTH_ROUTES: Record<string, Route> = {
  // Emailed one-time links: an enroll link lets the person create a passkey (no session); only a passkey signs in.
  'POST /api/auth/link': async (ctx, req, res, body) => send(res, 200, await requestLink(ctx, body.email, {client: clientAddress(ctx, req)})),
  'POST /api/auth/enroll/options': async (ctx, _req, res, body) => send(res, 200, await enrollOptions(ctx, body.token)),
  'POST /api/auth/enroll/verify': async (ctx, _req, res, body) => send(res, 200, await enrollPasskey(ctx, body.token, body.challengeId, body.response, body.name)),
  'POST /api/auth/email/confirm': async (ctx, _req, res, body) => send(res, 200, await confirmEmail(ctx, body.token)),
  'POST /api/auth/passkey/options': async (ctx, req, res) => send(res, 200, await authenticationOptions(ctx, 'login', null, clientAddress(ctx, req))),
  'POST /api/auth/passkey/login': async (ctx, req, res, body) => openSession(ctx, req, res, await verifyPasskey(ctx, body.challengeId, body.response)),
  'GET /api/auth/session': (ctx, req, res) => {
    const s = signedIn(ctx, req);
    send(res, 200, {account: accountView(ctx, getAccount(ctx, s.account)!), leases: heldLeases(ctx, s.account)});
  },
  // Owner elevation for one tab: a fresh passkey confirmation gives a token the tab sends as X-Pappai-Elevation.
  'POST /api/auth/elevate/options': async (ctx, req, res) => {
    const s = signedIn(ctx, req);
    if (!getAccount(ctx, s.account)?.owner) throw new HttpError(403, 'Only owners can act as the workspace');
    send(res, 200, await authenticationOptions(ctx, 'elevate', s.account));
  },
  'POST /api/auth/elevate': async (ctx, req, res, body) => {
    const s = signedIn(ctx, req);
    const account = await verifyPasskey(ctx, body.challengeId, body.response, 'elevate');
    if (account !== s.account || !getAccount(ctx, account)?.owner) throw new HttpError(403, 'Only owners can act as the workspace');
    send(res, 200, elevate(ctx, s.hash));
  },
  // The identity a tab gets for ?as= (the same check runs on every connection and request).
  'GET /api/auth/identity': (ctx, req, res) => {
    const id = webIdentity(ctx, req);
    const node = getNode(ctx.db, id.lease ? id.lease.lessor : id.nodeId)!;
    send(res, 200, {id: node.id, type: node.type, name: node.name, ...(id.lease ? {lease: id.lease.id, holder: id.lease.holder} : {})});
  },
  'POST /api/auth/logout': (ctx, req, res) => {
    const s = sessionOf(ctx, req.headers.cookie);
    if (s) endSession(ctx, s.hash);
    send(res, 200, {}, {'set-cookie': cookie(ctx, '', 0)});
  },
};

export function webIdentity(ctx: Context, req: IncomingMessage) {
  const url = new URL(req.url ?? '/', 'http://x');
  // The elevation token travels in the X-Pappai-Elevation header. Only requests a browser starts without custom headers
  // may carry it as ?elevation= (a URL lands in history and logs): downloads and web socket upgrades.
  const inQuery = req.method === 'GET' && (url.pathname.startsWith('/api/files/') || url.pathname === '/api/files-zip'
    || (req.headers.upgrade?.toLowerCase() === 'websocket' && url.pathname.startsWith('/api/ws/')));
  const elevation = (req.headers['x-pappai-elevation'] as string | undefined) ?? (inQuery ? url.searchParams.get('elevation') ?? undefined : undefined);
  try {
    return resolveWebIdentity(ctx, {cookie: req.headers.cookie, as: url.searchParams.get('as'), elevation});
  } catch (e) {
    if (e instanceof PappaiError && e.code === 'pappai.invalid_request') throw new HttpError(401, e.message ?? 'Not signed in');
    if (e instanceof PappaiError) throw new HttpError(403, e.message ?? 'Not allowed');
    throw e;
  }
}

const RAW = new Set<Route>([getFile, putFile, getZip, register, tokenEndpoint, consent, mcpEndpoint, authorize, requestInfo, authorizationServerMetadata, protectedResourceMetadata]);
const ORIGIN_POLICY = new Map<Route, 'any' | 'ownOrNone'>([[register, 'any'], [tokenEndpoint, 'any'], [mcpEndpoint, 'ownOrNone']]);
const RAW_PATHS = ['/api/files'];
const CONTROLLER_PREFIXES = ['/api/', '/oauth/', '/.well-known/'];
export const ROUTES: Record<string, Route> = {...AUTH_ROUTES, 'GET /api/files/*': getFile, 'PUT /api/files/*': putFile, 'GET /api/files-zip': getZip, 'GET /api/transfers/*': getTransfer,
  'GET /.well-known/oauth-authorization-server': authorizationServerMetadata, 'GET /.well-known/oauth-protected-resource': protectedResourceMetadata,
  'POST /oauth/register': register, 'GET /oauth/authorize': authorize, 'POST /oauth/token': tokenEndpoint,
  'GET /api/oauth/request': requestInfo, 'POST /api/oauth/consent': consent, 'POST /api/mcp': mcpEndpoint, 'GET /api/mcp': mcpEndpoint, 'DELETE /api/mcp': mcpEndpoint};

export function createHttpServer(ctx: Context, routes: Record<string, Route> = ROUTES): Server {
  const server = createServer({headersTimeout: HEADERS_TIMEOUT, requestTimeout: 0, keepAliveTimeout: KEEP_ALIVE_TIMEOUT}, async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      // Public HTTP of applications, each on its own host.
      const appId = appHostId(ctx, req.headers.host);
      if (appId !== null) { await proxyApp(ctx, req, res, appId); return; }
      // Everything outside the controller's own prefixes is the panel.
      if (!CONTROLLER_PREFIXES.some(p => path === p.slice(0, -1) || path.startsWith(p))) { await serveWeb(ctx.config?.paths?.web ?? DEFAULT_WEB_ROOT, req, res); return; }
      // Exact routes first, then prefix routes ("GET /api/files/*"); a raw route reads the body itself.
      const route = routes[`${req.method} ${path}`] ?? Object.entries(routes).find(([k]) => k.endsWith('/*') && `${req.method} ${path}`.startsWith(k.slice(0, -1)))?.[1];
      if (!route) throw new HttpError(404, 'Not found');
      // OAuth client endpoints take requests from anywhere; MCP clients may send no Origin; everything else must come from the panel.
      const policy = ORIGIN_POLICY.get(route) ?? 'own';
      const ok = policy === 'any' || originAllowed(ctx, req) || (policy === 'ownOrNone' && req.headers.origin === undefined);
      if ((req.method !== 'GET' || policy === 'ownOrNone') && !ok) throw new HttpError(403, 'Requests must come from the pappai origin');
      if (RAW.has(route)) { await route(ctx, req, res, undefined); return; }
      const body = req.method === 'GET' ? {} : await readJson(ctx, req);
      await route(ctx, req, res, body);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      // A body that was refused unread is not drained: the connection closes after the answer.
      if (e instanceof HttpError) send(res, e.status, {code: 'pappai.invalid_request', message: e.message}, e.status === 408 || e.status === 413 ? {connection: 'close'} : {});
      else if (fileStatus(e) && RAW_PATHS.some(p => (req.url ?? '').startsWith(p))) send(res, fileStatus(e)!, (e as PappaiError).toJSON());
      else if (e instanceof PappaiError) send(res, e.code === 'pappai.permission_denied' ? 401 : e.code === 'pappai.failed' ? 503 : 400, e.toJSON());
      else { console.error('[pappai] HTTP request failed:', e); send(res, 500, {code: 'pappai.failed', message: 'Internal error'}); }
    }
  });
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}
