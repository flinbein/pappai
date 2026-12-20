// Sign-in: one-time email codes, passkeys, sessions and owner elevation.
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { accountByEmail, normalizeEmail } from './accounts.ts';
import type { Context } from './context.ts';
import { requireMailer } from './mail.ts';
import { PappaiError } from './protocol.ts';

const MINUTE = 60_000;
export const CODE_TTL = 10 * MINUTE;
const CODE_ATTEMPTS = 5;
const CODE_REQUESTS_PER_HOUR = 5;

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const badCode = () => new PappaiError('pappai.permission_denied', 'Invalid or expired code');

// Sends a code when the address belongs to an account (or, for an email change, to the new address). The answer
// never tells whether an account exists. At most five codes an hour per address.
export async function requestCode(ctx: Context, address: unknown, opts: {purpose?: 'signin' | 'email'; account?: string} = {}): Promise<{sent: true}> {
  const send = requireMailer(ctx);
  const email = normalizeEmail(address);
  const purpose = opts.purpose ?? 'signin';
  const now = Date.now();
  ctx.db.prepare('DELETE FROM code_requests WHERE at < ?').run(now - 60 * MINUTE);
  const recent = (ctx.db.prepare('SELECT COUNT(*) AS n FROM code_requests WHERE email = ?').get(email) as {n: number}).n;
  ctx.db.prepare('INSERT INTO code_requests (email, at) VALUES (?, ?)').run(email, now);
  const account = purpose === 'signin' ? accountByEmail(ctx, email)?.id : opts.account;
  if (recent >= CODE_REQUESTS_PER_HOUR || !account) return {sent: true};
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  ctx.db.prepare('INSERT OR REPLACE INTO email_codes (email, purpose, account_id, hash, expires, attempts) VALUES (?, ?, ?, ?, ?, 0)')
    .run(email, purpose, account, sha256(`${email}:${code}`), now + CODE_TTL);
  const text = purpose === 'signin'
    ? `Your pappai sign-in code is ${code}. It expires in 10 minutes. If you did not ask for it, ignore this message.`
    : `Your pappai code to confirm this email address is ${code}. It expires in 10 minutes.`;
  await send({to: email, subject: purpose === 'signin' ? 'pappai sign-in code' : 'Confirm your pappai email', text});
  return {sent: true};
}

// Returns the account the code was issued for. A code works once; five wrong attempts burn it.
export async function verifyCode(ctx: Context, address: unknown, code: unknown, purpose: 'signin' | 'email' = 'signin'): Promise<string> {
  let email: string;
  try { email = normalizeEmail(address); } catch { throw badCode(); }
  const row = ctx.db.prepare('SELECT * FROM email_codes WHERE email = ? AND purpose = ?').get(email, purpose) as any;
  if (!row || row.expires < Date.now() || typeof code !== 'string') throw badCode();
  const given = Buffer.from(sha256(`${email}:${code.trim()}`)), stored = Buffer.from(row.hash);
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
    if (row.attempts + 1 >= CODE_ATTEMPTS) ctx.db.prepare('DELETE FROM email_codes WHERE email = ? AND purpose = ?').run(email, purpose);
    else ctx.db.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?').run(email, purpose);
    throw badCode();
  }
  ctx.db.prepare('DELETE FROM email_codes WHERE email = ? AND purpose = ?').run(email, purpose);
  return row.account_id;
}
