// cgroup v2 groups that mirror the node tree: /sys/fs/cgroup/pappai/<node chain>. A node's limits apply to the node
// and everything below it; its own processes run in the leaf "procs" (cgroup v2 forbids processes in inner groups).
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// memory and tmp in bytes, cpu in cores, processes a count.
export type Limits = {memory?: number; cpu?: number; processes?: number; tmp?: number};
// The smallest memory or tmp limit.
export const MIN_SIZE = 1024 * 1024;
// The JSON Schema of limits, shared by $.limits.set and the configuration file.
export const limitsSchema = (describe = false) => {
  const d = (text: string) => describe ? {description: text} : {};
  return {
    type: 'object', additionalProperties: false,
    properties: {
      memory: {type: 'integer', minimum: MIN_SIZE, ...d('Memory in bytes, at least 1048576 (1 MiB); for example 1073741824 is 1 GiB.')},
      cpu: {type: 'number', exclusiveMinimum: 0, ...d('CPU cores, for example 1.5.')},
      processes: {type: 'integer', minimum: 1, ...d('The most processes and threads at once.')},
      tmp: {type: 'integer', minimum: MIN_SIZE, ...d('Size of /tmp in bytes, at least 1048576 (1 MiB).')},
    },
  };
};
// busybox mount (the Alpine image) finds a remount target only when the source is given too.
export const remountArgs = (root: string) => ['-o', 'remount,rw', 'cgroup', root];

export const cpuMax = (cpu: number) => `${Math.round(cpu * 100000)} 100000`;
const CONTROLLERS = '+memory +cpu +pids';

export class Cgroups {
  readonly root: string;
  readonly base: string;
  private constructor(root: string, base: string) { this.root = root; this.base = base; }

  // base names the group under the root that mirrors the tree ("pappai"; tests use their own).
  static init(root = '/sys/fs/cgroup', base = 'pappai'): Cgroups | null {
    try {
      if (process.platform !== 'linux' || !existsSync(join(root, 'cgroup.controllers'))) throw new Error('cgroup v2 is not mounted');
      try { accessSync(join(root, 'cgroup.subtree_control'), constants.W_OK); writeFileSync(join(root, 'cgroup.subtree_control'), CONTROLLERS); } catch {
        const r = spawnSync('mount', remountArgs(root), {encoding: 'utf8'});
        if (r.status !== 0) throw new Error(`cannot remount ${root} read-write: ${(r.stderr || r.error?.message || '').trim()}`);
      }
      const init = join(root, 'pappai-init');
      mkdirSync(init, {recursive: true});
      // Other processes may enter the root group meanwhile; move them and retry until the controllers are enabled.
      for (let attempt = 0; ; attempt++) {
        for (const pid of readFileSync(join(root, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean)) {
          try { writeFileSync(join(init, 'cgroup.procs'), pid); } catch { /* kernel threads and exited processes */ }
        }
        try { writeFileSync(join(root, 'cgroup.subtree_control'), CONTROLLERS); break; } catch (e) {
          if (attempt >= 20) throw e;
        }
      }
      const dir = join(root, base);
      mkdirSync(dir, {recursive: true});
      writeFileSync(join(dir, 'cgroup.subtree_control'), CONTROLLERS);
      return new Cgroups(root, base);
    } catch (e: any) {
      console.warn(`[pappai] resource limits are disabled: ${e.message}`);
      return null;
    }
  }

  pathFor(chain: string[]): string {
    return join(this.root, this.base, ...chain.map(id => id === '~' ? 'workspace' : id));
  }

  procPath(chain: string[]): string {
    this.#ensure(chain);
    const leaf = join(this.pathFor(chain), 'procs');
    mkdirSync(leaf, {recursive: true});
    return leaf;
  }

  #ensure(chain: string[]) {
    for (let i = 1; i <= chain.length; i++) {
      const dir = this.pathFor(chain.slice(0, i));
      mkdirSync(dir, {recursive: true});
      writeFileSync(join(dir, 'cgroup.subtree_control'), CONTROLLERS);
    }
  }

  // A leaf for one process, so that an OOM kill is attributed to that process only.
  runPath(chain: string[], id: string): string {
    this.#ensure(chain);
    const leaf = join(this.pathFor(chain), `run-${id}`);
    mkdirSync(leaf, {recursive: true});
    return leaf;
  }

  oomKillsAt(path: string): number {
    try { const m = /oom_kill (\d+)/.exec(readFileSync(join(path, 'memory.events'), 'utf8')); return m ? Number(m[1]) : 0; } catch { return 0; }
  }

  removeRun(path: string): void {
    for (let i = 0; i < 20; i++) { try { rmdirSync(path); return; } catch { /* processes still leaving */ } }
  }

  apply(chain: string[], limits: Limits): void {
    this.#ensure(chain);
    const dir = this.pathFor(chain);
    writeFileSync(join(dir, 'memory.max'), limits.memory ? String(limits.memory) : 'max');
    // Without this a process over its limit swaps instead of being killed.
    try { writeFileSync(join(dir, 'memory.swap.max'), limits.memory ? '0' : 'max'); } catch { /* no swap accounting */ }
    writeFileSync(join(dir, 'cpu.max'), limits.cpu ? cpuMax(limits.cpu) : 'max 100000');
    writeFileSync(join(dir, 'pids.max'), limits.processes ? String(limits.processes) : 'max');
  }

  // Live changes: a node's group gets new limits at once when it exists; otherwise the next launch creates it.
  applyIfPresent(chain: string[], limits: Limits): void {
    if (existsSync(this.pathFor(chain))) this.apply(chain, limits);
  }

  // Removes the group of a deleted node and everything below it, leaf first. A group that still holds processes stays;
  // the launch that ends last removes it then.
  remove(chain: string[]): void {
    const walk = (dir: string) => {
      let entries;
      try { entries = readdirSync(dir, {withFileTypes: true}); } catch { return; }
      for (const e of entries) if (e.isDirectory()) walk(join(dir, e.name));
      try { rmdirSync(dir); } catch { /* processes still inside */ }
    };
    walk(this.pathFor(chain));
  }

  usage(chain: string[]): {memory: number; pids: number; cpuUsec: number} | null {
    const dir = this.pathFor(chain);
    if (!existsSync(dir)) return null;
    const read = (f: string) => readFileSync(join(dir, f), 'utf8');
    const cpu = /usage_usec (\d+)/.exec(read('cpu.stat'));
    return {memory: Number(read('memory.current')), pids: Number(read('pids.current')), cpuUsec: cpu ? Number(cpu[1]) : 0};
  }

  oomKills(chain: string[]): number {
    try {
      const m = /oom_kill (\d+)/.exec(readFileSync(join(this.pathFor(chain), 'memory.events'), 'utf8'));
      return m ? Number(m[1]) : 0;
    } catch { return 0; }
  }
}
