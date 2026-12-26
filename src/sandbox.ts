// Bubblewrap sandboxes built from a node's mount plan. Every path is checked on the host before launch;
// a failed check is a launch error, never a launch without the sandbox.
import { spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Mount } from './mount-plan.ts';
import { PappaiError } from './protocol.ts';

export type SandboxSpec = {
  node: string; plan: Mount[];
  tmp: string | {size?: number};   // a host directory bound as /tmp, or a fresh tmpfs of that size
  network: boolean; cwd: string; env: Record<string, string>;
  // fd: the forward is bound from this descriptor of the sandbox process (see pinPath), not by its path.
  socket?: string; forward?: {src: string; dst: string; mode: 'ro' | 'rw'; fd?: number}[];
  masks?: {path: string; file: boolean}[];   // sandbox paths hidden after the forwards: an empty tmpfs, or /dev/null over a file
  httpDir?: string;   // a host directory mounted as /run/pappai, where an HTTP handler creates http.sock
  seccompFd?: number; // a descriptor of the child that carries userNamespaceFilter()
};

const SYSTEM = ['/bin', '/sbin', '/lib', '/lib64', '/usr', '/etc'];
export const BASE_PATH = '/usr/local/bin:/usr/bin:/bin';
const failed = (reason: string, path: string) => new PappaiError('pappai.failed', `Cannot launch: ${reason.replace('_', ' ')} at ${path}`, {reason, path});

// The path must exist, contain no symbolic link in any component and be a directory or a regular file.
function checkSafe(path: string, missingReason: string) {
  let stat;
  try { stat = lstatSync(path); } catch (e: any) {
    if (e.code === 'ENOENT') throw failed(missingReason, path);
    throw failed('unsafe_path', path);
  }
  if (stat.isSymbolicLink()) throw failed('unsafe_path', path);
  let real: string;
  try { real = realpathSync(path); } catch { throw failed('unsafe_path', path); }
  if (real !== path) throw failed('unsafe_path', path);
  if (!stat.isDirectory() && !stat.isFile()) throw failed('unsafe_path', path);
  return stat;
}

// Remembers which directory an exclusion hid, so that a directory moved away (for example by renaming a parent)
// is noticed instead of being replaced by a fresh empty one while the original sits unmasked elsewhere.
export type ExclusionRecords = {get(path: string): {dev: string; ino: string} | undefined; set(path: string, dev: string, ino: string): void};

// Checks every mount point; creates a missing exclusion directory when the node may write its parent and has never
// seen that exclusion before.
export function prepareMounts(plan: Mount[], canCreate: (dir: string) => boolean, records?: ExclusionRecords): void {
  for (const m of plan) {
    if (m.type === 'bind') { checkSafe(m.path, 'key_missing'); continue; }
    const known = records?.get(m.path);
    if (!existsSync(m.path)) {
      if (known) throw failed('exclude_missing', m.path);
      let parent = dirname(m.path);
      while (!existsSync(parent)) parent = dirname(parent);
      if (!canCreate(parent)) throw failed('exclude_missing', m.path);
      checkSafe(parent, 'exclude_missing');
      createWithin(parent, m.path, 'directory', 0o777);
    }
    const stat = checkSafe(m.path, 'exclude_missing');
    if (!stat.isDirectory()) throw failed('unsafe_path', m.path);
    const id = {dev: String(stat.dev), ino: String(stat.ino)};
    if (known && (known.dev !== id.dev || known.ino !== id.ino)) throw failed('exclude_changed', m.path);
    if (!known) records?.set(m.path, id.dev, id.ino);
  }
}

// Checks a host path given by a caller: it must exist and contain no symbolic link in any component.
export function checkForwardSource(path: string): void {
  let real: string;
  try { real = realpathSync(path); } catch { throw new PappaiError('pappai.not_found', `No such path: ${path}`); }
  if (real !== path) throw new PappaiError('pappai.permission_denied', `A forwarded path cannot contain symbolic links: ${path}`);
}

// Opens a checked host path so that bubblewrap binds the very inode that was checked: the last component is opened
// without following a link, and the kernel's name for the descriptor must be the path itself, so no component was a
// symbolic link at that moment. Renaming or replacing anything afterwards no longer changes what gets bound.
export function pinPath(path: string): number {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw failed('unsafe_path', path); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() && !stat.isDirectory()) throw failed('unsafe_path', path);
    const name = process.platform === 'linux' ? readlinkSync(`/proc/self/fd/${fd}`) : realpathSync(path);
    if (name !== path) throw failed('unsafe_path', path);
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}

// Creates path beneath base, an existing directory, one component at a time. Each is made through the descriptor of its
// pinned parent, so a link planted or swapped in by a sandboxed process never leads the controller elsewhere.
export function createWithin(base: string, path: string, kind: 'file' | 'directory', mode: number): void {
  const names = path.slice(base.length).split('/').filter(Boolean);
  let at = base;
  for (const [i, name] of names.entries()) {
    const fd = pinPath(at);
    try {
      const target = join(process.platform === 'linux' ? `/proc/self/fd/${fd}` : at, name);
      if (kind === 'file' && i === names.length - 1) writeFileSync(target, '', {flag: 'wx', mode});
      else try { mkdirSync(target, {mode}); } catch (e: any) { if (e.code !== 'EEXIST') throw failed('unsafe_path', path); }
    } finally { closeSync(fd); }
    at = join(at, name);
  }
}

// The node's private /tmp on the host. With a size, it is a tmpfs of that size so that a node cannot fill the data volume.
// busybox mount (the Alpine image) finds a remount target only when the source is given too.
export function tmpMountArgs(path: string, size: number, mounted: boolean): string[] {
  return mounted ? ['-o', `remount,size=${size}`, 'tmpfs', path] : ['-t', 'tmpfs', '-o', `size=${size},mode=0700`, 'tmpfs', path];
}

// The size of the tmpfs mounted at path from /proc/self/mountinfo: bytes, null when mounted without a size, undefined
// when nothing is mounted there. The super options after " - " carry size=Nk.
export function mountedTmpSize(mountinfo: string, path: string): number | null | undefined {
  const line = mountinfo.split('\n').reverse().find(l => l.split(' ')[4] === path);
  if (!line) return undefined;
  const m = /(?:^|,)size=(\d+)k(?:,|$)/.exec(line.split(' - ')[1]?.split(' ')[2] ?? '');
  return m ? Number(m[1]) * 1024 : null;
}

// What a private /tmp of the wanted size needs: a mount, a remount, or nothing when the mounted size already matches
// (the kernel rounds the size up to whole pages, at most 64 KiB here).
export function tmpMountNeeded(mountinfo: string, path: string, size: number): 'mount' | 'remount' | null {
  const current = mountedTmpSize(mountinfo, path);
  if (current === undefined) return 'mount';
  return current !== null && current >= size && current - size < 65536 ? null : 'remount';
}

export function privateTmp(root: string, node: string, size?: number): string {
  if (!/^[A-Za-z0-9_-]+$/.test(node) && node !== '~') throw new PappaiError('pappai.invalid_input', 'Invalid node ID');
  mkdirSync(root, {recursive: true, mode: 0o700});
  const path = join(root, node === '~' ? 'workspace' : node);
  mkdirSync(path, {recursive: true, mode: 0o700});
  if (size && process.platform === 'linux') {
    const need = tmpMountNeeded(readFileSync('/proc/self/mountinfo', 'utf8'), path, size);
    if (need) {
      const r = spawnSync('mount', tmpMountArgs(path, size, need === 'remount'));
      if (r.status !== 0) console.warn(`[pappai] cannot limit /tmp of ${node}: ${String(r.stderr).trim()}`);
    }
  }
  return path;
}

// Removes a private /tmp made for one process: its tmpfs, when it has one, and the directory.
export function removeTmp(path: string): void {
  if (process.platform === 'linux' && mountedTmpSize(readFileSync('/proc/self/mountinfo', 'utf8'), path) !== undefined) spawnSync('umount', ['-l', path]);
  try { rmSync(path, {recursive: true, force: true}); } catch (e: any) { console.warn(`[pappai] cannot remove ${path}: ${e.message}`); }
}

export function sandboxEnv(spec: SandboxSpec): Record<string, string> {
  return {PATH: BASE_PATH, ...spec.env};
}

export function bwrapArgs(spec: SandboxSpec): string[] {
  const args = ['--unshare-all', '--unshare-user', '--die-with-parent', '--new-session', '--cap-drop', 'ALL'];
  if (spec.network) args.push('--share-net');
  for (const p of SYSTEM) if (existsSync(p)) args.push('--ro-bind', p, p);
  args.push('--proc', '/proc', '--dev', '/dev');
  if (typeof spec.tmp === 'string') args.push('--bind', spec.tmp, '/tmp');
  else args.push(...(spec.tmp.size ? ['--size', String(spec.tmp.size)] : []), '--tmpfs', '/tmp');
  const mounted = new Set<string>();
  for (const m of spec.plan) {
    if (m.type === 'tmpfs') {
      // Pin the directories between the enclosing key and the exclusion: a mount point cannot be renamed, so the
      // sandbox cannot move the hidden directory out from under its mask.
      const enclosing = [...spec.plan].filter(o => o.type === 'bind' && m.path.startsWith(o.path + '/')).sort((a, b) => b.path.length - a.path.length)[0];
      if (enclosing && enclosing.type === 'bind') {
        const parts = m.path.slice(enclosing.path.length + 1).split('/').slice(0, -1);
        let dir = enclosing.path;
        for (const part of parts) {
          dir += '/' + part;
          if (!mounted.has(dir)) { args.push(enclosing.mode === 'RW' ? '--bind' : '--ro-bind', dir, dir); mounted.add(dir); }
        }
      }
      args.push('--tmpfs', m.path);
    } else args.push(m.mode === 'RW' ? '--bind' : '--ro-bind', m.path, m.path);
    mounted.add(m.path);
  }
  if (spec.httpDir) args.push('--bind', spec.httpDir, '/run/pappai');
  if (spec.socket) args.push('--bind', spec.socket, '/run/pappai/rpc.sock');
  for (const f of spec.forward ?? []) {
    if (f.fd !== undefined) args.push(f.mode === 'rw' ? '--bind-fd' : '--ro-bind-fd', String(f.fd), f.dst);
    else args.push(f.mode === 'rw' ? '--bind' : '--ro-bind', f.src, f.dst);
  }
  for (const m of spec.masks ?? []) args.push(...(m.file ? ['--ro-bind', '/dev/null', m.path] : ['--tmpfs', m.path]));
  // The environment is not passed as arguments (they are visible in /proc/*/cmdline): bwrap passes its own
  // environment to the sandboxed process, and the launcher gives bwrap exactly sandboxEnv(spec).
  if (spec.seccompFd !== undefined) args.push('--seccomp', String(spec.seccompFd));
  args.push('--chdir', spec.cwd);
  return args;
}

// A classic BPF seccomp program that refuses new user namespaces inside the sandbox: unshare and clone with
// CLONE_NEWUSER fail with EPERM, clone3 (whose flags BPF cannot read) fails with ENOSYS so libc falls back to clone.
// bwrap --disable-userns would do this too, but it writes /proc/sys/user/max_user_namespaces, which is read-only in
// a container. Other architectures pass unfiltered.
export function userNamespaceFilter(): Buffer {
  const LD = 0x20, JEQ = 0x15, JGE = 0x35, JSET = 0x45, RET = 0x06;
  const ALLOW = 0x7fff0000, ERRNO = 0x00050000, EPERM = 1, ENOSYS = 38, CLONE_NEWUSER = 0x10000000;
  type Ins = {code: number; k: number; jt?: string; jf?: string; label?: string};
  const arch = (label: string, audit: number, unshare: number, clone: number, clone3: number, next: string, x32 = false): Ins[] => [
    {label, code: JEQ, k: audit, jf: next},
    {code: LD, k: 0},
    ...(x32 ? [{code: JGE, k: 0x40000000, jt: 'deny'}] : []),
    {code: JEQ, k: unshare, jt: 'flags'},
    {code: JEQ, k: clone, jt: 'flags'},
    {code: JEQ, k: clone3, jt: 'nosys'},
    {code: RET, k: ALLOW},
  ];
  const prog: Ins[] = [
    {code: LD, k: 4},
    ...arch('x86_64', 0xc000003e, 272, 56, 435, 'aarch64', true),
    ...arch('aarch64', 0xc00000b7, 97, 220, 435, 'allow'),
    {label: 'flags', code: LD, k: 16},   // low word of the first argument (little-endian)
    {code: JSET, k: CLONE_NEWUSER, jt: 'deny'},
    {label: 'allow', code: RET, k: ALLOW},
    {label: 'deny', code: RET, k: ERRNO | EPERM},
    {label: 'nosys', code: RET, k: ERRNO | ENOSYS},
  ];
  const at = new Map(prog.map((ins, i) => [ins.label, i]));
  const jump = (from: number, label?: string) => label === undefined ? 0 : at.get(label)! - from - 1;
  const out = Buffer.alloc(prog.length * 8);
  prog.forEach((ins, i) => {
    out.writeUInt16LE(ins.code, i * 8);
    out.writeUInt8(jump(i, ins.jt), i * 8 + 2);
    out.writeUInt8(jump(i, ins.jf), i * 8 + 3);
    out.writeUInt32LE(ins.k >>> 0, i * 8 + 4);
  });
  return out;
}
