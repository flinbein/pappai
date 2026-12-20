// Bubblewrap sandboxes built from a node's mount plan. Every path is checked on the host before launch;
// a failed check is a launch error, never a launch without the sandbox.
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Mount } from './mount-plan.ts';
import { PappaiError } from './protocol.ts';

export type SandboxSpec = {
  node: string; plan: Mount[]; tmp: string; network: boolean; cwd: string; env: Record<string, string>;
  socket?: string; forward?: {src: string; dst: string; mode: 'ro' | 'rw'}[];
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

// Checks every mount point; creates a missing exclusion directory when the node may write its parent.
export function prepareMounts(plan: Mount[], canCreate: (dir: string) => boolean): void {
  for (const m of plan) {
    if (m.type === 'bind') { checkSafe(m.path, 'key_missing'); continue; }
    if (!existsSync(m.path)) {
      let parent = dirname(m.path);
      while (!existsSync(parent)) parent = dirname(parent);
      if (!canCreate(parent)) throw failed('exclude_missing', m.path);
      checkSafe(parent, 'exclude_missing');
      mkdirSync(m.path, {recursive: true});
    }
    if (!checkSafe(m.path, 'exclude_missing').isDirectory()) throw failed('unsafe_path', m.path);
  }
}

export function privateTmp(root: string, node: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(node) && node !== '~') throw new PappaiError('pappai.invalid_input', 'Invalid node ID');
  mkdirSync(root, {recursive: true, mode: 0o700});
  const path = join(root, node === '~' ? 'workspace' : node);
  mkdirSync(path, {recursive: true, mode: 0o700});
  return path;
}

export function bwrapArgs(spec: SandboxSpec): string[] {
  const args = ['--unshare-all', '--unshare-user', '--die-with-parent', '--new-session', '--cap-drop', 'ALL'];
  if (spec.network) args.push('--share-net');
  for (const p of SYSTEM) if (existsSync(p)) args.push('--ro-bind', p, p);
  args.push('--proc', '/proc', '--dev', '/dev', '--bind', spec.tmp, '/tmp');
  for (const m of spec.plan) {
    if (m.type === 'tmpfs') args.push('--tmpfs', m.path);
    else args.push(m.mode === 'RW' ? '--bind' : '--ro-bind', m.path, m.path);
  }
  if (spec.socket) args.push('--bind', spec.socket, '/run/pappai/rpc.sock');
  for (const f of spec.forward ?? []) args.push(f.mode === 'rw' ? '--bind' : '--ro-bind', f.src, f.dst);
  args.push('--chdir', spec.cwd, '--clearenv', '--setenv', 'PATH', BASE_PATH);
  for (const [k, v] of Object.entries(spec.env)) args.push('--setenv', k, v);
  return args;
}
