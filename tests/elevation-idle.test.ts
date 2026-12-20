import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccount } from '../src/accounts.ts';
import { createSession, elevate, resolveWebIdentity, sha256 } from '../src/auth.ts';
import { appWorld } from './apps-helpers.ts';

test('background identity checks do not keep an elevation or a session alive', async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const acc = createAccount(w.ctx, 'o@example.test', true, null);
  const token = createSession(w.ctx, acc.id);
  const {elevation} = elevate(w.ctx, sha256(token));
  const cookie = `pappai_session=${token}`;
  w.ctx.db.prepare('UPDATE elevations SET idle_until = ?').run(Date.now() + 1000);
  w.ctx.db.prepare('UPDATE sessions SET idle_until = ?').run(Date.now() + 1000);
  resolveWebIdentity(w.ctx, {cookie, as: '~', elevation}, {touch: false});
  assert.ok((w.ctx.db.prepare('SELECT idle_until FROM elevations').get() as any).idle_until < Date.now() + 2000);
  assert.ok((w.ctx.db.prepare('SELECT idle_until FROM sessions').get() as any).idle_until < Date.now() + 2000);
  resolveWebIdentity(w.ctx, {cookie, as: '~', elevation});
  assert.ok((w.ctx.db.prepare('SELECT idle_until FROM elevations').get() as any).idle_until > Date.now() + 60_000, 'a request does extend it');
});
