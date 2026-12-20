// Sign-in: one-time email codes, passkeys, sessions and owner elevation.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { accountByEmail, getAccount, normalizeEmail } from './accounts.ts';
import type { Context } from './context.ts';
import { requireMailer } from './mail.ts';
import { PappaiError } from './protocol.ts';

const MINUTE = 60_000;
export const CODE_TTL = 10 * MINUTE;
// Wrong attempts are counted per address over a rolling hour, not per code: a new code does not reset them.
const CODE_FAILURES_PER_HOUR = 25;
const CODE_REQUESTS_PER_HOUR = 5;
// Unauthenticated routes store pending entries; these caps bound the tables whatever the traffic (no per-IP limits:
// behind a proxy the address is unreliable).
export const MAX_PENDING_CODE_REQUESTS = 10_000;
export const MAX_PENDING_CHALLENGES = 10_000;

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const badCode = () => new PappaiError('pappai.permission_denied', 'Invalid or expired code');
export type CodePurpose = 'signin' | 'email' | 'passkey';

// Drops what has outlived its use: request and failure records older than an hour, expired codes and challenges.
export function pruneAuth(ctx: Context, now = Date.now()): void {
  ctx.db.prepare('DELETE FROM code_requests WHERE at < ?').run(now - 60 * MINUTE);
  ctx.db.prepare('DELETE FROM code_failures WHERE at < ?').run(now - 60 * MINUTE);
  ctx.db.prepare('DELETE FROM email_codes WHERE expires < ?').run(now);
  ctx.db.prepare('DELETE FROM challenges WHERE expires < ?').run(now);
}

// Sends a code when the address belongs to an account (or, for an email change, to the new address). The answer
// never tells whether an account exists. At most five codes an hour per address; the newest code replaces older ones.
// An email change to an address another account uses sends that address a notice instead of a code.
export async function requestCode(ctx: Context, address: unknown, opts: {purpose?: CodePurpose; account?: string} = {}): Promise<{sent: true}> {
  const send = requireMailer(ctx);
  const email = normalizeEmail(address);
  const purpose = opts.purpose ?? 'signin';
  const now = Date.now();
  pruneAuth(ctx, now);
  if ((ctx.db.prepare('SELECT COUNT(*) AS n FROM code_requests').get() as {n: number}).n >= MAX_PENDING_CODE_REQUESTS) {
    console.warn('[pappai] too many code requests in the last hour; ignoring new ones');
    return {sent: true};
  }
  const recent = (ctx.db.prepare('SELECT COUNT(*) AS n FROM code_requests WHERE email = ?').get(email) as {n: number}).n;
  ctx.db.prepare('INSERT INTO code_requests (email, at) VALUES (?, ?)').run(email, now);
  if (recent >= CODE_REQUESTS_PER_HOUR) return {sent: true};
  // Sent in the background: waiting for SMTP would tell a known address from an unknown one.
  const mail = (subject: string, text: string) => { send({to: email, subject, text}).catch(e => console.error('[pappai] cannot send a code:', e?.message ?? e)); };
  if (purpose === 'email') {
    const holder = accountByEmail(ctx, email);
    if (holder && holder.id !== opts.account) {
      mail('pappai email change', 'Someone asked to move a pappai account to this email address. It already belongs to a pappai account, so nothing was changed. If you did not expect this, ignore this message.');
      return {sent: true};
    }
  }
  const account = purpose === 'signin' ? accountByEmail(ctx, email)?.id : opts.account;
  if (!account) return {sent: true};
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  ctx.db.prepare('INSERT OR REPLACE INTO email_codes (email, purpose, account_id, hash, expires, attempts) VALUES (?, ?, ?, ?, ?, 0)')
    .run(email, purpose, account, sha256(`${email}:${code}`), now + CODE_TTL);
  if (purpose === 'signin') mail('pappai sign-in code', `Your pappai sign-in code is ${code}. It expires in 10 minutes. If you did not ask for it, ignore this message.`);
  else if (purpose === 'passkey') mail('Add a pappai passkey', `Your pappai code to add a passkey is ${code}. It expires in 10 minutes. If you did not ask for it, someone may be using your session: end your other sessions.`);
  else mail('Confirm your pappai email', `Your pappai code to confirm this email address is ${code}. It expires in 10 minutes.`);
  return {sent: true};
}

// Returns the account the code was issued for. A code works once. Wrong attempts count per address and purpose over
// a rolling hour (25 at most); a new code does not reset them, and they do not burn the code already sent.
export async function verifyCode(ctx: Context, address: unknown, code: unknown, purpose: CodePurpose = 'signin'): Promise<string> {
  let email: string;
  try { email = normalizeEmail(address); } catch { throw badCode(); }
  const now = Date.now();
  const row = ctx.db.prepare('SELECT * FROM email_codes WHERE email = ? AND purpose = ?').get(email, purpose) as any;
  if (!row || row.expires < now || typeof code !== 'string') throw badCode();
  const failures = (ctx.db.prepare('SELECT COUNT(*) AS n FROM code_failures WHERE email = ? AND purpose = ? AND at >= ?').get(email, purpose, now - 60 * MINUTE) as {n: number}).n;
  if (failures >= CODE_FAILURES_PER_HOUR) throw badCode();
  const given = Buffer.from(sha256(`${email}:${code.trim()}`)), stored = Buffer.from(row.hash);
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
    // Recorded only while a code exists, so that the table grows only for real accounts.
    ctx.db.prepare('INSERT INTO code_failures (email, purpose, at) VALUES (?, ?, ?)').run(email, purpose, now);
    throw badCode();
  }
  ctx.db.prepare('DELETE FROM email_codes WHERE email = ? AND purpose = ?').run(email, purpose);
  return row.account_id;
}

// ---- Passkeys and sessions ----


const DAY = 24 * 60 * MINUTE;
export const SESSION_TTL = 30 * DAY;
export const SESSION_IDLE = 7 * DAY;
export const ELEVATION_IDLE = 15 * MINUTE;
const CHALLENGE_TTL = 5 * MINUTE;
export const unauthorized = () => new PappaiError('pappai.permission_denied', 'Invalid passkey, code or session');

const site = (ctx: Context) => {
  const url = new URL(ctx.config?.origin ?? 'http://localhost:3000');
  return {origin: url.origin, rpID: url.hostname};
};
const token = () => randomBytes(32).toString('base64url');

function saveChallenge(ctx: Context, challenge: string, purpose: string, account: string | null): string {
  const id = randomUUID();
  pruneAuth(ctx);
  // Anyone may ask for passkey options; a full table refuses new sign-ins for a while instead of growing.
  if ((ctx.db.prepare('SELECT COUNT(*) AS n FROM challenges').get() as {n: number}).n >= MAX_PENDING_CHALLENGES)
    throw new PappaiError('pappai.failed', 'Too many sign-ins are in progress. Try again in a few minutes');
  ctx.db.prepare('INSERT INTO challenges (id, challenge, purpose, account_id, expires) VALUES (?, ?, ?, ?, ?)').run(id, challenge, purpose, account, Date.now() + CHALLENGE_TTL);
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

// Registration options for a new passkey of the account (after an email code, or from a signed-in session).
export async function registrationOptions(ctx: Context, account: string) {
  const a = getAccount(ctx, account);
  if (!a) throw unauthorized();
  const {rpID} = site(ctx);
  const existing = (ctx.db.prepare('SELECT id FROM passkeys WHERE account_id = ?').all(account) as {id: string}[]).map(r => ({id: r.id}));
  const options = await generateRegistrationOptions({rpName: 'pappai', rpID, userID: new TextEncoder().encode(account), userName: a.email,
    attestationType: 'none', excludeCredentials: existing, authenticatorSelection: {residentKey: 'required', userVerification: 'required'}});
  return {challengeId: saveChallenge(ctx, options.challenge, 'register', account), options};
}

export async function registerPasskey(ctx: Context, challengeId: unknown, response: unknown, name: unknown): Promise<string> {
  const {challenge, account} = takeChallenge(ctx, challengeId, 'register');
  const {origin, rpID} = site(ctx);
  const v = await verifyRegistrationResponse({response: response as RegistrationResponseJSON, expectedChallenge: challenge, expectedOrigin: origin,
    expectedRPID: rpID, requireUserVerification: true}).catch(() => { throw unauthorized(); });
  if (!v.verified || !v.registrationInfo || !account || !getAccount(ctx, account)) throw unauthorized();
  const c = v.registrationInfo.credential;
  if (ctx.db.prepare('SELECT 1 FROM passkeys WHERE id = ?').get(c.id)) throw unauthorized();
  const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : 'Passkey';
  ctx.db.prepare('INSERT INTO passkeys (id, account_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(c.id, account, Buffer.from(c.publicKey), c.counter, JSON.stringify(c.transports ?? []), label, Date.now());
  return account;
}

export async function authenticationOptions(ctx: Context, purpose: 'login' | 'elevate' | 'confirm' = 'login', account: string | null = null) {
  const options = await generateAuthenticationOptions({rpID: site(ctx).rpID, userVerification: 'required',
    ...(account ? {allowCredentials: (ctx.db.prepare('SELECT id FROM passkeys WHERE account_id = ?').all(account) as {id: string}[]).map(r => ({id: r.id}))} : {})});
  return {challengeId: saveChallenge(ctx, options.challenge, purpose, account), options};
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
  const usable = (id: string) => {
    const r = ctx.db.prepare("SELECT account, status FROM nodes WHERE id = ? AND type = 'user'").get(id) as {account: string; status: string | null} | undefined;
    return !!r && r.account === session.account && r.status !== 'error';
  };
  if (node?.type === 'user' && usable(as)) return {nodeId: as, owner: false, ...base};
  if (node?.type === 'lease') {
    const row = ctx.leases.get(as);
    const holder = row?.holders.find(h => usable(h.node));
    if (row && holder) {
      ctx.leases.check(as);
      return {nodeId: as, owner: false, lease: {id: as, lessor: row.lessor, holder: holder.node}, ...base};
    }
  }
  throw denied();
}
