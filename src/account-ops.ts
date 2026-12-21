// Self-service of a signed-in web connection: its own account, passkeys, sessions and email. No permits apply;
// sockets and connections through a lease have no account and get permission_denied.
import { accountView, normalizeEmail, requireAccount, setEmail } from './accounts.ts';
import { authenticationOptions, findLink, registerPasskey, registrationOptions, requestLink, unauthorized, verifyPasskey } from './auth.ts';
import type { Connection, Op } from './connection.ts';
import type { Context } from './context.ts';
import { mailer } from './mail.ts';
import { PappaiError } from './protocol.ts';

// The leases the account's USERs hold, inactive ones with a reason: account.leases and GET /api/auth/session (a tab that
// acts through a lease, or has lost its identity, still lists them in its switcher).
export function heldLeases(ctx: Context, account: string) {
  const users = new Set((ctx.db.prepare("SELECT id FROM nodes WHERE type = 'user' AND account = ?").all(account) as {id: string}[]).map(r => r.id));
  const rows = ctx.db.prepare("SELECT n.id FROM nodes n JOIN leases l ON l.node_id = n.id WHERE n.type = 'lease' ORDER BY n.created_at").all() as {id: string}[];
  const leases = [];
  for (const {id} of rows) {
    const row = ctx.leases.get(id);
    const holder = row?.holders.find(h => users.has(h.node))?.node;
    if (!row || !holder || row.setup || row.ephemeral) continue;
    const lease = ctx.tree.get(id)!, lessor = ctx.tree.get(row.lessor);
    let reason: string | undefined;
    try { ctx.leases.check(id); } catch {
      // An expired lease is revoked by the check and is gone.
      if (!ctx.leases.get(id)) continue;
      reason = row.suspended ? 'suspended' : lessor?.type === 'app' || (lessor?.type === 'user' && ctx.users.status(row.lessor).status === 'stopped') ? 'lessorStopped' : 'lessorUnavailable';
    }
    leases.push({id, name: lease.name, lessor: row.lessor, lessorName: lessor?.name ?? null, holder, holderStatus: ctx.users.status(holder).status, active: !reason, ...(reason ? {reason} : {})});
  }
  return leases;
}

const object = (params: unknown): Record<string, any> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new PappaiError('pappai.invalid_input', 'Parameters must be an object');
  return params as Record<string, any>;
};
function accountOf(conn: Connection): string {
  const a = conn.identity.account;
  if (!a || conn.identity.lease) throw new PappaiError('pappai.permission_denied', 'Only a signed-in web connection manages its account');
  return a;
}
// POST /api/auth/email/confirm: the emailed link alone is the proof, no session is needed. setEmail drops the
// account's pending links, this one included, so it works once. The old address is told, best effort.
export async function confirmEmail(ctx: Context, token: unknown): Promise<{}> {
  const {account, email} = findLink(ctx, token, 'email');
  const old = requireAccount(ctx, account).email;
  setEmail(ctx, account, email);
  ctx.bus.emit('~', '$.accounts.changed', {account});
  // The change is made; the notice to the old address never turns it into a failure.
  try {
    await mailer(ctx)?.({to: old, subject: 'Your pappai email changed',
      text: `The email address of your pappai account was changed to ${email}. If you did not do this, contact the operator.`});
  } catch (e: any) { console.error('[pappai] cannot tell the old address about an email change:', e?.message ?? e); }
  return {};
}

// A fresh passkey confirmation for a change a stolen session must not make alone (adding or deleting a passkey,
// changing the email). Without challengeId the answer is {confirm: 'passkey', challengeId, options}: the caller repeats
// the call with {challengeId, response}. Returns null once confirmed. An account without passkeys cannot confirm: an
// enroll link goes to its current address and the answer is {confirm: 'email'}.
async function confirmation(conn: Connection, account: string, p: Record<string, any>): Promise<object | null> {
  const ctx = conn.ctx;
  if (!ctx.db.prepare('SELECT 1 FROM passkeys WHERE account_id = ?').get(account)) {
    await requestLink(ctx, requireAccount(ctx, account).email);
    return {confirm: 'email'};
  }
  if (p.challengeId === undefined) return {confirm: 'passkey', ...await authenticationOptions(ctx, 'confirm', account)};
  if (await verifyPasskey(ctx, p.challengeId, p.response, 'confirm') !== account) throw unauthorized();
  return null;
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
  // Deleting a passkey needs a fresh confirmation (any passkey of the account, the one being deleted included): a stolen
  // session must not remove the owner's keys.
  ['account.passkeys.delete', async (p, conn) => {
    const account = accountOf(conn);
    const params = object(p);
    const id = String(params.id);
    if (!conn.ctx.db.prepare('SELECT 1 FROM passkeys WHERE id = ? AND account_id = ?').get(id, account)) throw notFound();
    const ask = await confirmation(conn, account, params);
    if (ask) return ask;
    if (!conn.ctx.db.prepare('DELETE FROM passkeys WHERE id = ? AND account_id = ?').run(id, account).changes) throw notFound();
    return {};
  }],
  // Adding a passkey in a session needs a fresh confirmation with an existing passkey of the account: without it the
  // answer is {confirm: 'passkey', challengeId, options}; with it, the registration options for account.passkeys.register.
  // An account whose passkeys were all removed cannot confirm: an enroll link goes to its address ({confirm: 'email'})
  // and the passkey is created on the link's page, as in recovery.
  ['account.passkeys.add', async (p, conn) => {
    const account = accountOf(conn);
    const ask = await confirmation(conn, account, p === undefined || p === null ? {} : object(p));
    return ask ?? registrationOptions(conn.ctx, account);
  }],
  ['account.passkeys.register', async (p, conn) => {
    const account = accountOf(conn);
    const {challengeId, response, name} = object(p);
    const row = conn.ctx.db.prepare("SELECT account_id FROM challenges WHERE id = ? AND purpose = 'register'").get(String(challengeId)) as any;
    if (!row || row.account_id !== account) throw unauthorized();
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
  // After a fresh passkey confirmation a link goes to the new address; the change applies when the link is opened
  // (confirmEmail), and the old address is told. Without the confirmation a stolen session could move the account to an
  // address of the thief and enroll a passkey there. An account without passkeys gets an enroll link at its current
  // address instead ({confirm: 'email'}) and changes the email once it has a passkey. The answer never tells whether
  // another account uses the address: that address gets a notice instead of a link.
  ['account.email.change', async (p, conn) => {
    const account = accountOf(conn);
    const params = object(p);
    const email = normalizeEmail(params.email);
    const ask = await confirmation(conn, account, params);
    return ask ?? requestLink(conn.ctx, email, {purpose: 'email', account});
  }],
  // The leases one of the account's USERs holds, for the identity switcher. Listed whatever the tab's identity can
  // see, because each USER may use its own leases.
  ['account.leases', (_p, conn) => ({leases: heldLeases(conn.ctx, accountOf(conn))})],
];
