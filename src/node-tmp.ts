// /tmp directories on the host, always on the disk of paths.tmp: one per USER and APP, which lives as long as its node,
// and one-off ones for single processes under .runs.
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { Context } from './connection.ts';
import { PappaiError } from './protocol.ts';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const remove = (path: string) => rm(path, {recursive: true, force: true}).catch(e => console.warn(`[pappai] cannot remove ${path}: ${e.message}`));

export class NodeTmp {
  readonly root: string;
  readonly runs: string;
  #ctx: Context;
  #users = new Map<string, number>();   // node ID → processes that see its /tmp

  constructor(ctx: Context) {
    this.#ctx = ctx;
    this.root = ctx.config?.paths.tmp ?? join(tmpdir(), 'pappai-tmp');
    this.runs = join(this.root, '.runs');
    ctx.bus.listen((from, name) => { if (name === '$.node.deleted') this.#drop(from); });
  }

  // The node's /tmp, made when missing.
  dir(node: string): string {
    if (node !== '~' && !/^[A-Za-z0-9_-]+$/.test(node)) throw new PappaiError('pappai.invalid_input', 'Invalid node ID');
    const path = join(this.root, node === '~' ? 'workspace' : node);
    mkdirSync(path, {recursive: true, mode: 0o700});
    return path;
  }

  // A one-off /tmp for one process; the caller removes it.
  oneOff(id: string): {dir: string; remove(): Promise<void>} {
    const dir = join(this.runs, id);
    mkdirSync(dir, {recursive: true, mode: 0o700});
    return {dir, remove: () => remove(dir)};
  }

  // A process is about to see these host paths. Every node whose /tmp is among them keeps it until the release, even
  // when the node is deleted meanwhile.
  claim(paths: string[]): () => void {
    const nodes = new Set(paths.filter(p => p.startsWith(this.root + sep)).map(p => p.slice(this.root.length + 1).split(sep)[0]).filter(n => UUID.test(n)));
    for (const n of nodes) this.#users.set(n, (this.#users.get(n) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const n of nodes) {
        const left = this.#users.get(n)! - 1;
        if (left) this.#users.set(n, left); else { this.#users.delete(n); this.#drop(n); }
      }
    };
  }

  // Node IDs are never used again, so nothing makes the directory anew while it is being removed.
  #drop(node: string) {
    if (!UUID.test(node) || this.#users.has(node) || this.#ctx.tree.get(node)) return;
    const path = join(this.root, node);
    if (existsSync(path)) void remove(path);
  }

  // At start: what processes of a killed controller and deleted nodes left. Only names that pappai itself gives go:
  // paths.tmp may hold something else.
  async sweep(): Promise<void> {
    if (!existsSync(this.root)) return;
    const stale = readdirSync(this.root).filter(n => UUID.test(n) && !this.#ctx.tree.get(n)).map(n => join(this.root, n));
    if (existsSync(this.runs)) stale.push(...readdirSync(this.runs).map(n => join(this.runs, n)));
    await Promise.all(stale.map(remove));
  }
}
