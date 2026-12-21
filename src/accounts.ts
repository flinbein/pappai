// Accounts: people outside the tree. An account signs in and picks one of its USER nodes; it has no rights itself.
import { randomUUID } from 'node:crypto';
import type { Context } from './context.ts';
import { PappaiError } from './protocol.ts';

export type Account = {id: string; email: string; owner: boolean; createdBy: {user: string | null; account: string | null} | null; createdAt: number;
  lastSignInAt: number | null};

const invalid = (message: string) => new PappaiError('pappai.invalid_input', message);

export function normalizeEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('Invalid email address');
  return email;
}

const row = (r: any): Account => ({id: r.id, email: r.email, owner: !!r.owner, createdBy: r.created_by ? JSON.parse(r.created_by) : null, createdAt: r.created_at, lastSignInAt: r.last_sign_in_at ?? null});

export function getAccount(ctx: Context, id: string): Account | undefined {
  const r = ctx.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return r ? row(r) : undefined;
}

export function accountByEmail(ctx: Context, email: string): Account | undefined {
  const r = ctx.db.prepare('SELECT * FROM accounts WHERE email = ?').get(email);
  return r ? row(r) : undefined;
}

// Accounts whose email contains the text (case-insensitive), or all of them, oldest first.
export function listAccounts(ctx: Context, email?: string): Account[] {
  const q = email?.trim().toLowerCase();
  const rows = q ? ctx.db.prepare('SELECT * FROM accounts WHERE instr(email, ?) > 0 ORDER BY created_at, rowid').all(q) : ctx.db.prepare('SELECT * FROM accounts ORDER BY created_at, rowid').all();
  return rows.map(row);
}

export function requireAccount(ctx: Context, id: string): Account {
  const a = getAccount(ctx, id);
  if (!a) throw new PappaiError('pappai.not_found', `No account ${id}`);
  return a;
}

export function usersOf(ctx: Context, account: string): string[] {
  return (ctx.db.prepare("SELECT id FROM nodes WHERE type = 'user' AND account = ? ORDER BY created_at, rowid").all(account) as {id: string}[]).map(r => r.id);
}

export function accountView(ctx: Context, a: Account) {
  const users = usersOf(ctx, a.id);
  return {...a, users, userStatus: Object.fromEntries(users.map(u => [u, ctx.users.status(u).status]))};
}

const owners = (ctx: Context) => (ctx.db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE owner = 1').get() as {n: number}).n;

export function createAccount(ctx: Context, email: string, owner: boolean, createdBy: Account['createdBy']): Account {
  const e = normalizeEmail(email);
  if (accountByEmail(ctx, e)) throw new PappaiError('pappai.conflict', 'An account with this email exists');
  const id = randomUUID();
  ctx.db.prepare('INSERT INTO accounts (id, email, owner, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(id, e, owner ? 1 : 0, createdBy ? JSON.stringify(createdBy) : null, Date.now());
  return getAccount(ctx, id)!;
}

export function setEmail(ctx: Context, id: string, email: string): void {
  requireAccount(ctx, id);
  const e = normalizeEmail(email);
  const holder = accountByEmail(ctx, e);
  if (holder && holder.id !== id) throw new PappaiError('pappai.conflict', 'An account with this email exists');
  ctx.db.prepare('UPDATE accounts SET email = ? WHERE id = ?').run(e, id);
  dropPending(ctx, id);
}

// Emailed links and passkey challenges issued for the account stop working (after revoke or an email change).
function dropPending(ctx: Context, id: string) {
  ctx.db.prepare('DELETE FROM email_links WHERE account_id = ?').run(id);
  ctx.db.prepare('DELETE FROM challenges WHERE account_id = ?').run(id);
}

export function setOwner(ctx: Context, id: string, owner: boolean): void {
  const a = requireAccount(ctx, id);
  if (a.owner && !owner && owners(ctx) <= 1) throw invalid('The last owner cannot be removed');
  ctx.db.prepare('UPDATE accounts SET owner = ? WHERE id = ?').run(owner ? 1 : 0, id);
}

// Ends every session and removes every passkey; the person asks for an enroll link, creates a passkey and signs in.
export function revokeAccount(ctx: Context, id: string): void {
  requireAccount(ctx, id);
  ctx.db.prepare('DELETE FROM sessions WHERE account_id = ?').run(id);
  ctx.db.prepare('DELETE FROM passkeys WHERE account_id = ?').run(id);
  dropPending(ctx, id);
}

// The account's USER nodes stay, in error for good.
export function deleteAccount(ctx: Context, id: string): string[] {
  const a = requireAccount(ctx, id);
  if (a.owner && owners(ctx) <= 1) throw invalid('The last owner cannot be deleted');
  const users = usersOf(ctx, id);
  ctx.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  for (const u of users) ctx.tree.setStatus(u, 'error', 'account deleted');
  return users;
}
