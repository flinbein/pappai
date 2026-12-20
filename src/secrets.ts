// Application secrets: written by administrators and configurators, read only by substitution at launch.
import type { DatabaseSync } from 'node:sqlite';
import { PappaiError } from './protocol.ts';

export const SECRET_KEY = /^[A-Za-z0-9_-]{1,64}$/;

export function listSecrets(db: DatabaseSync, node: string): {key: string; updatedAt: number}[] {
  return (db.prepare('SELECT key, updated_at FROM secrets WHERE node_id = ? ORDER BY key').all(node) as any[]).map(r => ({key: r.key, updatedAt: r.updated_at}));
}

export function setSecret(db: DatabaseSync, node: string, key: string, value: string | null): void {
  if (!SECRET_KEY.test(key)) throw new PappaiError('pappai.invalid_input', 'Secret keys use letters, digits, - and _ (up to 64)', {path: '/key'});
  if (value !== null && (typeof value !== 'string' || value.length > 65536)) throw new PappaiError('pappai.invalid_input', 'A secret is a string of at most 64 KiB', {path: '/value'});
  if (value === null) db.prepare('DELETE FROM secrets WHERE node_id = ? AND key = ?').run(node, key);
  else db.prepare('INSERT OR REPLACE INTO secrets (node_id, key, value, updated_at) VALUES (?, ?, ?, ?)').run(node, key, value, Date.now());
}

export function readSecret(db: DatabaseSync, node: string, key: string): string | undefined {
  return (db.prepare('SELECT value FROM secrets WHERE node_id = ? AND key = ?').get(node, key) as {value: string} | undefined)?.value;
}
