// Sign-in: emailed one-time links (a link lets a person create a passkey, never signs in), passkeys, sessions and
// owner elevation.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { accountByEmail, getAccount, normalizeEmail } from './accounts.ts';
import type { Context } from './context.ts';
import { requireMailer } from './mail.ts';
import { PappaiError } from './protocol.ts';
import { userStopped } from './users.ts';

const MINUTE = 60_000;
export const LINK_TTL = 10 * MINUTE;
// Quotas (docs/accounts.md, "Limits"). Link requests count over a ten-minute window: an address gets five links, a
// client address (only with http.trustProxy) twenty; refused requests are not recorded, so they never extend the wait.
export const LINK_WINDOW = 10 * MINUTE;
const LINKS_PER_ADDRESS = 5;
const LINKS_PER_CLIENT = 20;
// Anonymous sign-in challenges: 30 pending per client address with http.trustProxy. Signed-in purposes (elevate,
// confirm, register) are counted per account, at most 10 pending, a new one replacing the oldest, so anonymous traffic
// never blocks them.
const LOGIN_CHALLENGES_PER_CLIENT = 30;
const CHALLENGES_PER_ACCOUNT = 10;
// Global caps bound the tables whatever the traffic: all link requests in the window, all anonymous challenges.
export const MAX_PENDING_LINK_REQUESTS = 10_000;
export const MAX_PENDING_CHALLENGES = 10_000;

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
// enroll: create a passkey for the account (first sign-in and recovery); email: make the address the account's email.
export type LinkPurpose = 'enroll' | 'email';
const usedLink = () => new PappaiError('pappai.permission_denied', 'This link has expired or was already used');

// Drops what has outlived its use: link requests outside the window, expired links and challenges.
export function pruneAuth(ctx: Context, now = Date.now()): void {
  ctx.db.prepare('DELETE FROM link_requests WHERE at < ?').run(now - LINK_WINDOW);
  ctx.db.prepare('DELETE FROM email_links WHERE expires < ?').run(now);
  ctx.db.prepare('DELETE FROM challenges WHERE expires < ?').run(now);
}

// Emails a one-time link: for `enroll`, to the account that uses the address; for `email`, to the new address of
// opts.account. The answer never tells whether an account exists. At most five links in ten minutes per address and
// twenty per client address (opts.client, known only behind a trusted proxy); a newer link of the same account and
// purpose replaces older ones. An email change to an address another account uses sends that
// address a notice instead of a link. The token is 32 random bytes; only its SHA-256 is stored.
export async function requestLink(ctx: Context, address: unknown, opts: {purpose?: LinkPurpose; account?: string; client?: string | null} = {}): Promise<{sent: true}> {
  const send = requireMailer(ctx);
  const email = normalizeEmail(address);
  const purpose = opts.purpose ?? 'enroll';
  const now = Date.now();
  pruneAuth(ctx, now);
  if ((ctx.db.prepare('SELECT COUNT(*) AS n FROM link_requests').get() as {n: number}).n >= MAX_PENDING_LINK_REQUESTS) {
    console.warn('[pappai] too many link requests in the last ten minutes; ignoring new ones');
    return {sent: true};
  }
  const client = opts.client ?? null;
  if (client && (ctx.db.prepare('SELECT COUNT(*) AS n FROM link_requests WHERE client = ?').get(client) as {n: number}).n >= LINKS_PER_CLIENT) return {sent: true};
  if ((ctx.db.prepare('SELECT COUNT(*) AS n FROM link_requests WHERE email = ?').get(email) as {n: number}).n >= LINKS_PER_ADDRESS) return {sent: true};
  ctx.db.prepare('INSERT INTO link_requests (email, at, client) VALUES (?, ?, ?)').run(email, now, client);
  // Sent in the background: waiting for SMTP would tell a known address from an unknown one.
  const mail = (subject: string, text: string) => { send({to: email, subject, text}).catch(e => console.error('[pappai] cannot send a link:', e?.message ?? e)); };
  if (purpose === 'email') {
    const holder = accountByEmail(ctx, email);
    if (holder && holder.id !== opts.account) {
      mail('pappai email change', 'Someone asked to move a pappai account to this email address. It already belongs to a pappai account, so nothing was changed. If you did not expect this, ignore this message.');
      return {sent: true};
    }
  }
  const account = purpose === 'enroll' ? accountByEmail(ctx, email)?.id : opts.account;
  if (!account) return {sent: true};
  const value = token();
  ctx.db.prepare('DELETE FROM email_links WHERE account_id = ? AND purpose = ?').run(account, purpose);
  ctx.db.prepare('INSERT INTO email_links (hash, purpose, account_id, email, expires) VALUES (?, ?, ?, ?, ?)').run(sha256(value), purpose, account, email, now + LINK_TTL);
  const url = `${site(ctx).origin}/${purpose === 'enroll' ? 'enroll' : 'confirm-email'}?token=${value}`;
  if (purpose === 'enroll') mail('Create your pappai passkey', `Open this link to create a passkey for your pappai account:\n\n${url}\n\nThen sign in with the new passkey. The link works once and expires in 10 minutes. If you did not ask for it, ignore this message.`);
  else mail('Confirm your pappai email', `Open this link to make this address the email of your pappai account:\n\n${url}\n\nThe link works once and expires in 10 minutes. If you did not ask for it, ignore this message.`);
  return {sent: true};
}

// The account and address of a valid link, without using it up.
export function findLink(ctx: Context, value: unknown, purpose: LinkPurpose): {account: string; email: string} {
  if (typeof value !== 'string' || value.length > 100) throw usedLink();
  const row = ctx.db.prepare('SELECT account_id, email, expires FROM email_links WHERE hash = ? AND purpose = ?').get(sha256(value), purpose) as any;
  if (!row || row.expires < Date.now()) throw usedLink();
  return {account: row.account_id, email: row.email};
}

export function useLink(ctx: Context, value: unknown, purpose: LinkPurpose): {account: string; email: string} {
  const link = findLink(ctx, value, purpose);
  ctx.db.prepare('DELETE FROM email_links WHERE hash = ?').run(sha256(value as string));
  return link;
}

// The enroll page: registration options for the link's account. Asking does not use the link.
export async function enrollOptions(ctx: Context, value: unknown) {
  const {account} = findLink(ctx, value, 'enroll');
  const a = getAccount(ctx, account);
  if (!a) throw usedLink();
  return {...await registrationOptions(ctx, account), email: a.email};
}

// Stores the passkey and uses the link up; opens no session (the person then signs in with the new passkey). A failed
// registration leaves the link usable.
export async function enrollPasskey(ctx: Context, value: unknown, challengeId: unknown, response: unknown, name?: unknown): Promise<{}> {
  findLink(ctx, value, 'enroll');
  await registerPasskey(ctx, challengeId, response, name, account => {
    if (findLink(ctx, value, 'enroll').account !== account) throw unauthorized();
    useLink(ctx, value, 'enroll');
  });
  return {};
}

// ---- Passkeys and sessions ----


const DAY = 24 * 60 * MINUTE;
export const SESSION_TTL = 30 * DAY;
export const SESSION_IDLE = 7 * DAY;
export const ELEVATION_IDLE = 15 * MINUTE;
const CHALLENGE_TTL = 5 * MINUTE;
const LOGIN_CHALLENGE_TTL = 2 * MINUTE;
export const unauthorized = () => new PappaiError('pappai.permission_denied', 'Invalid passkey or session');

const site = (ctx: Context) => {
  const url = new URL(ctx.config?.origin ?? 'http://localhost:3000');
  return {origin: url.origin, rpID: url.hostname};
};
const token = () => randomBytes(32).toString('base64url');

function saveChallenge(ctx: Context, challenge: string, purpose: string, account: string | null, client: string | null = null): string {
  const id = randomUUID();
  pruneAuth(ctx);
  if (account) {
    // An account's own quota: the newest challenges stay, the oldest beyond the quota are dropped.
    ctx.db.prepare('DELETE FROM challenges WHERE id IN (SELECT id FROM challenges WHERE account_id = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)').run(account, CHALLENGES_PER_ACCOUNT - 1);
  } else {
    // Anyone may ask for sign-in options; a full quota refuses new sign-ins for a while instead of growing.
    if (client && (ctx.db.prepare('SELECT COUNT(*) AS n FROM challenges WHERE account_id IS NULL AND client = ?').get(client) as {n: number}).n >= LOGIN_CHALLENGES_PER_CLIENT)
      throw new PappaiError('pappai.failed', 'Too many sign-ins from your address. Try again in a few minutes');
    if ((ctx.db.prepare('SELECT COUNT(*) AS n FROM challenges WHERE account_id IS NULL').get() as {n: number}).n >= MAX_PENDING_CHALLENGES)
      throw new PappaiError('pappai.failed', 'Too many sign-ins are in progress. Try again in a few minutes');
  }
  const ttl = purpose === 'login' ? LOGIN_CHALLENGE_TTL : CHALLENGE_TTL;
  ctx.db.prepare('INSERT INTO challenges (id, challenge, purpose, account_id, expires, client) VALUES (?, ?, ?, ?, ?, ?)').run(id, challenge, purpose, account, Date.now() + ttl, client);
  return id;
}

// A challenge works once.
function takeChallenge(ctx: Context, id: unknown, purpose: string): {challenge: string; account: string | null} {
  if (typeof id !== 'string') throw unauthorized();
  const row = ctx.db.prepare('SELECT * FROM challenges WHERE id = ? AND purpose = ?').get(id, purpose) as any;
  ctx.db.prepare('DELETE FROM challenges WHERE id = ?').run(id);
  if (!row || row.expires < Date.now()) throw unauthorized();
  return {challenge: row.challenge, account: row.account_id};
}

// Registration options for a new passkey of the account (from an enroll link, or from a signed-in session after a
// passkey confirmation).
export async function registrationOptions(ctx: Context, account: string) {
  const a = getAccount(ctx, account);
  if (!a) throw unauthorized();
  const {rpID} = site(ctx);
  const existing = (ctx.db.prepare('SELECT id FROM passkeys WHERE account_id = ?').all(account) as {id: string}[]).map(r => ({id: r.id}));
  const options = await generateRegistrationOptions({rpName: 'pappai', rpID, userID: new TextEncoder().encode(account), userName: a.email,
    attestationType: 'none', excludeCredentials: existing, authenticatorSelection: {residentKey: 'required', userVerification: 'required'}});
  return {challengeId: saveChallenge(ctx, options.challenge, 'register', account), options};
}

// beforeStore runs after verification and right before the passkey is stored, with nothing awaited in between: it may
// refuse, or use up a link atomically with the store.
export async function registerPasskey(ctx: Context, challengeId: unknown, response: unknown, name: unknown, beforeStore?: (account: string) => void): Promise<string> {
  const {challenge, account} = takeChallenge(ctx, challengeId, 'register');
  const {origin, rpID} = site(ctx);
  const v = await verifyRegistrationResponse({response: response as RegistrationResponseJSON, expectedChallenge: challenge, expectedOrigin: origin,
    expectedRPID: rpID, requireUserVerification: true}).catch(() => { throw unauthorized(); });
  if (!v.verified || !v.registrationInfo || !account || !getAccount(ctx, account)) throw unauthorized();
  const c = v.registrationInfo.credential;
  if (ctx.db.prepare('SELECT 1 FROM passkeys WHERE id = ?').get(c.id)) throw unauthorized();
  const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : 'Passkey';
  beforeStore?.(account);
  ctx.db.prepare('INSERT INTO passkeys (id, account_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(c.id, account, Buffer.from(c.publicKey), c.counter, JSON.stringify(c.transports ?? []), label, Date.now());
  return account;
}

// client: the client address of an anonymous sign-in (known only behind a trusted proxy).
export async function authenticationOptions(ctx: Context, purpose: 'login' | 'elevate' | 'confirm' = 'login', account: string | null = null, client: string | null = null) {
  const options = await generateAuthenticationOptions({rpID: site(ctx).rpID, userVerification: 'required',
    ...(account ? {allowCredentials: (ctx.db.prepare('SELECT id FROM passkeys WHERE account_id = ?').all(account) as {id: string}[]).map(r => ({id: r.id}))} : {})});
  return {challengeId: saveChallenge(ctx, options.challenge, purpose, account, client), options};
}

// Verifies a passkey assertion and returns its account; the signature counter must move forward.
export async function verifyPasskey(ctx: Context, challengeId: unknown, response: unknown, purpose: 'login' | 'elevate' | 'confirm' = 'login'): Promise<string> {
  const {challenge, account: expected} = takeChallenge(ctx, challengeId, purpose);
  const body = response as AuthenticationResponseJSON;
  const key = typeof body?.id === 'string' ? ctx.db.prepare('SELECT * FROM passkeys WHERE id = ?').get(body.id) as any : undefined;
  if (!key || (expected && key.account_id !== expected)) throw unauthorized();
  const {origin, rpID} = site(ctx);
  const v = await verifyAuthenticationResponse({response: body, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
    credential: {id: key.id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter), transports: JSON.parse(key.transports ?? '[]')}}).catch(() => { throw unauthorized(); });
  if (!v.verified) throw unauthorized();
  const saved = ctx.db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ?').run(v.authenticationInfo.newCounter, Date.now(), key.id, key.counter);
  if (!saved.changes) throw unauthorized();
  return key.account_id;
}

// On an https origin the session cookie is __Host-pappai_session: host-only, Secure and Path=/, so a page on an APP
// host under the same registrable domain cannot set or shadow it (cookie tossing). http://localhost keeps the plain name.
export const sessionCookieName = (ctx: Context) => (ctx.config?.origin ?? '').startsWith('https://') ? '__Host-pappai_session' : 'pappai_session';

// A sign-in opens a session; the account remembers when that last happened.
export function createSession(ctx: Context, account: string, agent?: string): string {
  const t = token();
  const now = Date.now();
  ctx.db.prepare('INSERT INTO sessions (hash, account_id, created_at, expires, idle_until, agent) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sha256(t), account, now, now + SESSION_TTL, now + SESSION_IDLE, agent?.slice(0, 300) ?? null);
  ctx.db.prepare('UPDATE accounts SET last_sign_in_at = ? WHERE id = ?').run(now, account);
  return t;
}

// The session of a cookie header, extending its idle time.
// touch: false checks without counting as activity (background checks must not keep a session alive).
export function sessionOf(ctx: Context, cookieHeader: string | undefined, touch = true): {hash: string; account: string} | undefined {
  const name = sessionCookieName(ctx);
  const t = (cookieHeader ?? '').split(';').map(c => c.trim()).find(c => c.startsWith(name + '='))?.slice(name.length + 1);
  if (!t) return undefined;
  const hash = sha256(t);
  const row = ctx.db.prepare('SELECT * FROM sessions WHERE hash = ?').get(hash) as any;
  const now = Date.now();
  if (!row || row.expires < now || row.idle_until < now) {
    if (row) ctx.db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash);
    return undefined;
  }
  if (touch) ctx.db.prepare('UPDATE sessions SET idle_until = ? WHERE hash = ?').run(Math.min(row.expires, now + SESSION_IDLE), hash);
  return {hash, account: row.account_id};
}

export function endSession(ctx: Context, hash: string): void {
  ctx.db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash);
}

// ---- Web identity and owner elevation ----

// An elevation belongs to one session and one tab (its token); it lapses after 15 idle minutes.
export function elevate(ctx: Context, sessionHash: string): {elevation: string; idleUntil: number} {
  const t = token();
  const idleUntil = Date.now() + ELEVATION_IDLE;
  ctx.db.prepare('DELETE FROM elevations WHERE idle_until < ?').run(Date.now());
  ctx.db.prepare('INSERT INTO elevations (hash, session_hash, idle_until) VALUES (?, ?, ?)').run(sha256(t), sessionHash, idleUntil);
  return {elevation: t, idleUntil};
}

function elevated(ctx: Context, sessionHash: string, elevation: string | undefined, touch = true): boolean {
  if (!elevation) return false;
  const hash = sha256(elevation);
  const row = ctx.db.prepare('SELECT idle_until FROM elevations WHERE hash = ? AND session_hash = ?').get(hash, sessionHash) as {idle_until: number} | undefined;
  if (!row || row.idle_until < Date.now()) { ctx.db.prepare('DELETE FROM elevations WHERE hash = ?').run(hash); return false; }
  if (touch) ctx.db.prepare('UPDATE elevations SET idle_until = ? WHERE hash = ?').run(Date.now() + ELEVATION_IDLE, hash);
  return true;
}

// The identity of a web connection or request: checked on every connection and every request.
// `as` is one of the account's USER nodes, a LEASE held by one of them, or (for an elevated owner) `~`.
export function resolveWebIdentity(ctx: Context, req: {cookie?: string; as?: string | null; elevation?: string}, opts: {touch?: boolean} = {}): import('./connection.ts').Identity {
  const touch = opts.touch !== false;
  const session = sessionOf(ctx, req.cookie, touch);
  if (!session) throw new PappaiError('pappai.invalid_request', 'Not signed in');
  const denied = () => new PappaiError('pappai.permission_denied', 'This identity is not available to your account');
  const as = req.as ?? '';
  const base = {account: session.account, session: session.hash};
  const account = getAccount(ctx, session.account);
  if (!account) throw new PappaiError('pappai.invalid_request', 'Not signed in');
  if (as === '~') {
    if (!account.owner || !elevated(ctx, session.hash, req.elevation, touch)) throw denied();
    return {nodeId: '~', owner: true, ...base};
  }
  const node = ctx.tree.get(as);
  // One of the account's USERs; a stopped one is refused with its own message.
  const mine = (id: string) => (ctx.db.prepare("SELECT account FROM nodes WHERE id = ? AND type = 'user'").get(id) as {account: string} | undefined)?.account === session.account;
  const usable = (id: string) => mine(id) && ctx.users.status(id).status === 'running';
  const stopped = (id: string) => mine(id) && ctx.users.status(id).status === 'stopped';
  if (node?.type === 'user' && usable(as)) return {nodeId: as, owner: false, ...base};
  if (node?.type === 'user' && stopped(as)) throw userStopped();
  if (node?.type === 'lease') {
    const row = ctx.leases.get(as);
    const holder = row?.holders.find(h => usable(h.node));
    if (row && !holder && row.holders.some(h => stopped(h.node))) throw userStopped();
    if (row && holder) {
      ctx.leases.check(as);
      return {nodeId: as, owner: false, lease: {id: as, lessor: row.lessor, holder: holder.node}, ...base};
    }
  }
  throw denied();
}
