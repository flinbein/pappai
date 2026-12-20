// Self-service of a signed-in web connection: its own account, passkeys, sessions and email. No permits apply;
// sockets and connections through a lease have no account and get permission_denied.
import { accountByEmail, accountView, normalizeEmail, requireAccount, setEmail } from './accounts.ts';
import { registerPasskey, registrationOptions, requestCode, verifyCode } from './auth.ts';
import type { Connection, Op } from './connection.ts';
import { requireMailer } from './mail.ts';
import { PappaiError } from './protocol.ts';

const object = (params: unknown): Record<string, any> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new PappaiError('pappai.invalid_input', 'Parameters must be an object');
  return params as Record<string, any>;
};
function accountOf(conn: Connection): string {
  const a = conn.identity.account;
  if (!a || conn.identity.lease) throw new PappaiError('pappai.permission_denied', 'Only a signed-in web connection manages its account');
  return a;
}
const notFound = () => new PappaiError('pappai.not_found', 'No such item of your account');
// Sessions are shown by a prefix of their stored hash, never by the cookie value.
const sessionId = (hash: string) => hash.slice(0, 16);

export const ACCOUNT_OPS: [string, Op][] = [
  ['account.get', (_p, conn) => accountView(conn.ctx, requireAccount(conn.ctx, accountOf(conn)))],
  ['account.passkeys.list', (_p, conn) => ({passkeys: (conn.ctx.db.prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE account_id = ? ORDER BY created_at').all(accountOf(conn)) as any[])
    .map(k => ({id: k.id, name: k.name, createdAt: k.created_at, lastUsedAt: k.last_used_at}))})],
  ['account.passkeys.rename', (p, conn) => {
    const {id, name} = object(p);
    if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new PappaiError('pappai.invalid_input', 'A name is 1-100 characters');
    if (!conn.ctx.db.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND account_id = ?').run(name.trim(), String(id), accountOf(conn)).changes) throw notFound();
    return {};
  }],
  ['account.passkeys.delete', (p, conn) => {
    if (!conn.ctx.db.prepare('DELETE FROM passkeys WHERE id = ? AND account_id = ?').run(String(object(p).id), accountOf(conn)).changes) throw notFound();
    return {};
  }],
  ['account.passkeys.add', (_p, conn) => registrationOptions(conn.ctx, accountOf(conn))],
  ['account.passkeys.register', async (p, conn) => {
    const account = accountOf(conn);
    const {challengeId, response, name} = object(p);
    const row = conn.ctx.db.prepare("SELECT account_id FROM challenges WHERE id = ? AND purpose = 'register'").get(String(challengeId)) as any;
    if (!row || row.account_id !== account) throw new PappaiError('pappai.permission_denied', 'Invalid passkey, code or session');
    await registerPasskey(conn.ctx, challengeId, response, name);
    return {};
  }],
  ['account.sessions.list', (_p, conn) => ({sessions: (conn.ctx.db.prepare('SELECT hash, created_at, idle_until, agent FROM sessions WHERE account_id = ? ORDER BY created_at').all(accountOf(conn)) as any[])
    .map(s => ({id: sessionId(s.hash), createdAt: s.created_at, idleUntil: s.idle_until, agent: s.agent, current: s.hash === conn.identity.session}))})],
  ['account.sessions.end', (p, conn) => {
    const id = String(object(p).id);
    if (!/^[0-9a-f]{16}$/.test(id) || !conn.ctx.db.prepare("DELETE FROM sessions WHERE account_id = ? AND substr(hash, 1, 16) = ?").run(accountOf(conn), id).changes) throw notFound();
    return {};
  }],
  // A code goes to the new address; the change applies after account.email.confirm, and the old address is told.
  ['account.email.change', async (p, conn) => {
    const account = accountOf(conn);
    const email = normalizeEmail(object(p).email);
    const other = accountByEmail(conn.ctx, email);
    if (other && other.id !== account) throw new PappaiError('pappai.conflict', 'An account with this email exists');
    return requestCode(conn.ctx, email, {purpose: 'email', account});
  }],
  ['account.email.confirm', async (p, conn) => {
    const account = accountOf(conn);
    const {email, code} = object(p);
    if (await verifyCode(conn.ctx, email, code, 'email') !== account) throw new PappaiError('pappai.permission_denied', 'Invalid or expired code');
    const old = requireAccount(conn.ctx, account).email;
    setEmail(conn.ctx, account, email);
    await requireMailer(conn.ctx)({to: old, subject: 'Your pappai email changed',
      text: `The email address of your pappai account was changed to ${normalizeEmail(email)}. If you did not do this, contact the operator.`});
    conn.ctx.bus.emit('~', '$.accounts.changed', {account});
    return {};
  }],
];
