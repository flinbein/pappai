// OAuth 2.1 Connect for MCP clients: dynamic client registration, authorization with PKCE (S256), consent in the
// panel that creates a LEASE under the chosen USER (held by that USER), and tokens bound to that LEASE.
// /api/mcp serves MCP over HTTP with such a token; each initialize opens an MCP session (Mcp-Session-Id).
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { accountView, getAccount } from './accounts.ts';
import { sessionOf, sha256 } from './auth.ts';
import { Connection } from './connection.ts';
import type { Context } from './context.ts';
import { HttpError, readBody as readBytes } from './http.ts';
import { McpSession } from './mcp.ts';

const MINUTE = 60_000;
const ACCESS_TTL = 60 * MINUTE;
const REFRESH_TTL = 30 * 24 * 60 * MINUTE;
const REQUEST_TTL = 10 * MINUTE;
const CODE_TTL = 5 * MINUTE;
const SESSION_IDLE = 30 * MINUTE;
const CLIENT_TTL = 24 * 60 * MINUTE;
const MAX_SESSIONS = 16;

// Connect templates (spec 13.4): what the client may do through its lease.
export const TEMPLATES: Record<string, object> = {
  full: {rpc: true, files: true, exec: true},
  readOnly: {rpc: [{node: '~/**', methods: true, readOnly: true, events: true, discover: true}], files: {open: [{action: 'open-r'}]}},
  isolated: {},
};

const origin = (ctx: Context) => new URL(ctx.config?.origin ?? 'http://localhost:3000').origin;
const token = () => randomBytes(32).toString('base64url');

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store', ...headers});
  res.end(JSON.stringify(body));
}
// OAuth errors use the OAuth shape.
const oauthError = (res: ServerResponse, status: number, error: string, description?: string) => send(res, status, {error, ...(description ? {error_description: description} : {})});

async function readBody(ctx: Context, req: IncomingMessage): Promise<Record<string, any>> {
  const text = (await readBytes(ctx, req)).toString('utf8');
  if (String(req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  if (!text) return {};
  try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : {}; } catch { throw new HttpError(400, 'The body is not JSON'); }
}

const validRedirect = (u: unknown) => {
  if (typeof u !== 'string') return false;
  try { const url = new URL(u); return url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)); } catch { return false; }
};

export function authorizationServerMetadata(ctx: Context, _req: IncomingMessage, res: ServerResponse) {
  const o = origin(ctx);
  send(res, 200, {issuer: o, authorization_endpoint: `${o}/oauth/authorize`, token_endpoint: `${o}/oauth/token`, registration_endpoint: `${o}/oauth/register`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none']});
}

export function protectedResourceMetadata(ctx: Context, _req: IncomingMessage, res: ServerResponse) {
  send(res, 200, {resource: `${origin(ctx)}/api/mcp`, authorization_servers: [origin(ctx)], bearer_methods_supported: ['header']});
}

export async function register(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const body = await readBody(ctx, req);
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirect)) return oauthError(res, 400, 'invalid_redirect_uri', 'Redirect URIs must be https or a loopback http address');
  const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : 'MCP client';
  purge(ctx);
  const id = randomUUID();
  ctx.db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run(id, name, JSON.stringify(uris), Date.now());
  send(res, 201, {client_id: id, client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']});
}

// Expired codes, requests and tokens go; so does a client older than a day with nothing live (tokens go with their lease).
function purge(ctx: Context) {
  const now = Date.now();
  for (const t of ['oauth_codes', 'oauth_requests', 'oauth_tokens']) ctx.db.prepare(`DELETE FROM ${t} WHERE expires < ?`).run(now);
  ctx.db.prepare(`DELETE FROM oauth_clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM oauth_tokens)
    AND id NOT IN (SELECT client_id FROM oauth_codes) AND id NOT IN (SELECT client_id FROM oauth_requests)`).run(now - CLIENT_TTL);
}

// Until the person has acted on the consent page, errors are shown here: any client can register any redirect URI,
// so redirecting with an error would make /oauth/authorize an open redirect (RFC 6749 4.1.2.1, RFC 9700 4.11).
function errorPage(res: ServerResponse, error: string, description: string) {
  const esc = (v: string) => v.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
  res.writeHead(400, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'", 'x-content-type-options': 'nosniff'});
  res.end(`<!doctype html><meta charset="utf-8"><title>Connection failed</title><h1>The connection request is invalid</h1><p>${esc(description)}</p><p><code>${esc(error)}</code></p>`);
}

const client = (ctx: Context, id: unknown) => typeof id === 'string'
  ? ctx.db.prepare('SELECT * FROM oauth_clients WHERE id = ?').get(id) as {id: string; name: string; redirect_uris: string} | undefined : undefined;

// The client is sent to the panel's consent page with a pending request.
export function authorize(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const q = new URL(req.url ?? '/', 'http://x').searchParams;
  const c = client(ctx, q.get('client_id'));
  const redirect = q.get('redirect_uri') ?? '';
  if (!c || !JSON.parse(c.redirect_uris).includes(redirect)) return errorPage(res, 'invalid_request', 'Unknown client or redirect URI.');
  if (q.get('response_type') !== 'code') return errorPage(res, 'unsupported_response_type', 'Only the authorization code flow is supported.');
  const challenge = q.get('code_challenge');
  if (q.get('code_challenge_method') !== 'S256' || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return errorPage(res, 'invalid_request', 'PKCE with S256 is required.');
  const id = randomUUID();
  ctx.db.prepare('DELETE FROM oauth_requests WHERE expires < ?').run(Date.now());
  ctx.db.prepare('INSERT INTO oauth_requests (id, client_id, redirect_uri, challenge, state, expires) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, c.id, redirect, challenge, q.get('state'), Date.now() + REQUEST_TTL);
  res.writeHead(302, {location: `${origin(ctx)}/connect?request=${id}`});
  res.end();
}

function pending(ctx: Context, id: unknown) {
  const r = typeof id === 'string' ? ctx.db.prepare('SELECT * FROM oauth_requests WHERE id = ?').get(id) as any : undefined;
  if (!r || r.expires < Date.now()) throw new HttpError(404, 'The connection request expired');
  return {...r, client: client(ctx, r.client_id)!};
}
const hostOf = (uri: string) => new URL(uri).hostname;

// GET /api/oauth/request?id=: what the consent page shows. The redirect host is the trustworthy part; the name is not.
export function requestInfo(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const s = sessionOf(ctx, req.headers.cookie);
  if (!s) throw new HttpError(401, 'Not signed in');
  const r = pending(ctx, new URL(req.url ?? '/', 'http://x').searchParams.get('id'));
  send(res, 200, {clientName: r.client.name, clientNameVerified: false, redirectHost: hostOf(r.redirect_uri),
    users: accountView(ctx, getAccount(ctx, s.account)!).users, templates: Object.keys(TEMPLATES)});
}

// POST /api/oauth/consent {request, as, template, name?, approve}: a LEASE under the USER, held by the USER.
export async function consent(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const s = sessionOf(ctx, req.headers.cookie);
  if (!s) throw new HttpError(401, 'Not signed in');
  const body = await readBody(ctx, req);
  const r = pending(ctx, body.request);
  ctx.db.prepare('DELETE FROM oauth_requests WHERE id = ?').run(r.id);
  const back = new URL(r.redirect_uri);
  if (r.state) back.searchParams.set('state', r.state);
  if (body.approve !== true) { back.searchParams.set('error', 'access_denied'); return send(res, 200, {redirect: back.toString()}); }
  const user = ctx.db.prepare("SELECT account, status FROM nodes WHERE id = ? AND type = 'user'").get(String(body.as)) as {account: string; status: string | null} | undefined;
  if (!user || user.account !== s.account || user.status === 'error') throw new HttpError(403, 'This identity is not available to your account');
  if (user.status === 'stopped') throw new HttpError(403, 'This user is stopped');
  const template = TEMPLATES[String(body.template ?? 'isolated')];
  if (!template) throw new HttpError(400, 'Unknown template');
  const conn = new Connection(ctx, {nodeId: String(body.as), owner: false, account: s.account}, () => {});
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : r.client.name;
  const {id: lease} = ctx.leases.create(conn, String(body.as), {name, to: [body.as], ...template});
  ctx.db.prepare('UPDATE leases SET client_host = ? WHERE node_id = ?').run(hostOf(r.redirect_uri), lease);
  const code = token();
  ctx.db.prepare('INSERT INTO oauth_codes (hash, lease_id, client_id, redirect_uri, challenge, expires) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sha256(code), lease, r.client_id, r.redirect_uri, r.challenge, Date.now() + CODE_TTL);
  back.searchParams.set('code', code);
  send(res, 200, {redirect: back.toString(), lease});
}

// A grant is the chain of token pairs from one code; each refresh replaces the pair.
function issue(ctx: Context, lease: string, clientId: string, grant: string = randomUUID()) {
  const access = token(), refresh = token();
  const now = Date.now();
  const insert = ctx.db.prepare('INSERT INTO oauth_tokens (hash, kind, lease_id, client_id, expires, grant_id) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(sha256(access), 'access', lease, clientId, now + ACCESS_TTL, grant);
  insert.run(sha256(refresh), 'refresh', lease, clientId, now + REFRESH_TTL, grant);
  return {access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh};
}

export async function tokenEndpoint(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const b = await readBody(ctx, req);
  purge(ctx);
  if (b.grant_type === 'authorization_code') {
    const row = typeof b.code === 'string' ? ctx.db.prepare('SELECT * FROM oauth_codes WHERE hash = ?').get(sha256(b.code)) as any : undefined;
    if (row) ctx.db.prepare('DELETE FROM oauth_codes WHERE hash = ?').run(row.hash);
    if (!row || row.expires < Date.now() || row.client_id !== b.client_id || row.redirect_uri !== b.redirect_uri || typeof b.code_verifier !== 'string')
      return oauthError(res, 400, 'invalid_grant');
    const computed = Buffer.from(createHash('sha256').update(b.code_verifier).digest('base64url')), expected = Buffer.from(row.challenge);
    if (computed.length !== expected.length || !timingSafeEqual(computed, expected)) return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
    if (!ctx.leases.get(row.lease_id)) return oauthError(res, 400, 'invalid_grant');
    return send(res, 200, issue(ctx, row.lease_id, row.client_id));
  }
  if (b.grant_type === 'refresh_token') {
    const row = typeof b.refresh_token === 'string' ? ctx.db.prepare("SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'").get(sha256(b.refresh_token)) as any : undefined;
    // Rotation (RFC 9700 4.14.2): a refresh token works once. Presenting a used one means it leaked: the grant ends.
    const family = (r: any) => r.grant_id ? ctx.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(r.grant_id) : ctx.db.prepare('DELETE FROM oauth_tokens WHERE hash = ?').run(r.hash);
    if (row?.used) { family(row); return oauthError(res, 400, 'invalid_grant'); }
    if (!row || row.expires < Date.now() || row.client_id !== b.client_id || !ctx.leases.get(row.lease_id)) return oauthError(res, 400, 'invalid_grant');
    const grant = row.grant_id ?? randomUUID();
    ctx.db.prepare("DELETE FROM oauth_tokens WHERE grant_id = ? AND kind = 'access'").run(grant);
    ctx.db.prepare('UPDATE oauth_tokens SET used = 1 WHERE hash = ?').run(row.hash);
    return send(res, 200, issue(ctx, row.lease_id, row.client_id, grant));
  }
  oauthError(res, 400, 'unsupported_grant_type');
}

// ---- MCP over HTTP ----

type Session = {session: McpSession; lease: string; idle: NodeJS.Timeout; used: number};
const sessions = new WeakMap<Context, Map<string, Session>>();
function sessionMap(ctx: Context) { let m = sessions.get(ctx); if (!m) sessions.set(ctx, m = new Map()); return m; }
function endSession(map: Map<string, Session>, id: string) {
  const e = map.get(id);
  if (!e) return;
  map.delete(id);
  clearTimeout(e.idle);
  e.session.close();
}

// The lease of a bearer token; the lease must still exist (suspension is reported by the tools).
function leaseOf(ctx: Context, req: IncomingMessage): string | undefined {
  const t = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
  if (!t) return undefined;
  const row = ctx.db.prepare("SELECT lease_id, expires FROM oauth_tokens WHERE hash = ? AND kind = 'access'").get(sha256(t)) as {lease_id: string; expires: number} | undefined;
  return row && row.expires >= Date.now() && ctx.leases.get(row.lease_id) ? row.lease_id : undefined;
}

// Streamable HTTP without SSE: POST carries JSON-RPC, DELETE ends the session, GET answers 405. initialize (alone, without
// Mcp-Session-Id) opens a session; every other request names it. A lease keeps at most MAX_SESSIONS: opening one more
// closes its least recently used session. Idle sessions close after 30 minutes.
export async function mcpEndpoint(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const lease = leaseOf(ctx, req);
  if (!lease) {
    res.writeHead(401, {'www-authenticate': `Bearer resource_metadata="${origin(ctx)}/.well-known/oauth-protected-resource"`, 'content-type': 'application/json'});
    res.end(JSON.stringify({error: 'invalid_token'}));
    return;
  }
  const map = sessionMap(ctx);
  for (const [k, v] of map) if (!ctx.leases.get(v.lease) || v.session.conn.closed) endSession(map, k);
  if (req.method === 'GET') { res.writeHead(405, {allow: 'POST, DELETE'}); res.end(); return; }
  const sid = req.headers['mcp-session-id'] as string | undefined;
  let entry = sid ? map.get(sid) : undefined;
  if (sid && entry?.lease !== lease) throw new HttpError(404, 'Unknown MCP session');
  if (req.method === 'DELETE') {
    if (!sid) throw new HttpError(400, 'Mcp-Session-Id is required');
    endSession(map, sid);
    res.writeHead(204); res.end();
    return;
  }
  const body = await readBody(ctx, req);
  const headers: Record<string, string> = {};
  if (!entry) {
    if (Array.isArray(body) || body.method !== 'initialize') throw new HttpError(400, 'Send initialize first, then the Mcp-Session-Id it returns');
    const mine = [...map].filter(([, v]) => v.lease === lease).sort((a, b) => a[1].used - b[1].used);
    while (mine.length >= MAX_SESSIONS) endSession(map, mine.shift()![0]);
    const row = ctx.leases.get(lease)!;
    const session = new McpSession(ctx, {nodeId: lease, owner: false, lease: {id: lease, lessor: row.lessor, holder: row.holders[0]?.node ?? row.lessor}});
    const id = randomUUID();
    entry = {session, lease, idle: setTimeout(() => {}, 0), used: 0};
    map.set(id, entry);
    // Suspension shows in the tools' errors (the connection checks the lease on every request); revocation fails the token.
    headers['mcp-session-id'] = id;
  }
  const e = entry;
  e.used = performance.now();
  clearTimeout(e.idle);
  e.idle = setTimeout(() => { for (const [k, v] of map) if (v === e) endSession(map, k); }, SESSION_IDLE);
  e.idle.unref();
  const messages = Array.isArray(body) ? body : [body];
  const replies = (await Promise.all(messages.map(m => e.session.handle(m)))).filter(Boolean);
  if (!replies.length) { res.writeHead(202, headers); res.end(); return; }
  send(res, 200, Array.isArray(body) ? replies : replies[0], headers);
}
