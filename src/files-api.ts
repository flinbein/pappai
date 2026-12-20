// File operations seen exactly as a process of the identity would see them: the work runs in a short-lived helper
// inside the identity's sandbox. The owner on the administrator socket works on the real filesystem.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import type { Connection } from './connection.ts';
import { isAbsolutePath } from './files-format.ts';
import { accessOf, computeKeys } from './keys.ts';
import { launch } from './process.ts';
import { PappaiError } from './protocol.ts';

const HELPER = fileURLToPath(new URL('./files-helper.py', import.meta.url));
const OPS = ['stat', 'list', 'read', 'write', 'mkdir', 'remove', 'move', 'copy'];

export function runHelper(conn: Pick<Connection, "ctx" | "identity">, request: object): Promise<any> {
  const input = JSON.stringify(request) + '\n';
  const collect = (out: NodeJS.ReadableStream) => new Promise<string>(r => { let s = ''; out.on('data', d => { s += d; }); out.on('end', () => r(s)); });
  if (conn.identity.owner) {
    const child = spawn('python3', ['-I', HELPER], {stdio: ['pipe', 'pipe', 'ignore']});
    const failed = new Promise<never>((_, reject) => child.once('error', e => reject(new PappaiError('pappai.io', `Cannot run the file helper: ${e.message}`))));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    return Promise.race([collect(child.stdout).then(parse), failed]);
  }
  const stdin = new PassThrough(), stdout = new PassThrough();
  stdin.end(input);
  const text = collect(stdout);
  return launch(conn.ctx, conn.identity, ['python3', '-I', '/run/pappai-files-helper.py'], {
    stdio: {stdin, stdout}, network: false, fileHelper: true, trustedForward: [{src: HELPER, dst: '/run/pappai-files-helper.py', mode: 'ro'}],
  }).then(() => text).then(parse);
}

function parse(text: string) {
  let reply: any;
  try { reply = JSON.parse(text.trim().split('\n').pop() ?? ''); } catch { throw new PappaiError('pappai.io', 'The file helper did not answer'); }
  if (reply.error) throw new PappaiError(reply.error.code, reply.error.message, reply.error.data);
  return reply.result;
}

export async function fileOperation(conn: Connection, op: string, params: Record<string, unknown>): Promise<unknown> {
  const paths = ['path', 'from', 'to'].filter(k => k in params);
  for (const k of paths) if (!isAbsolutePath(params[k])) throw new PappaiError('pappai.invalid_input', `${k} must be an absolute path`);
  if (!conn.identity.owner || op === 'access') {
    const keys = computeKeys(conn.ctx.tree.snapshot()).get(conn.identity.nodeId);
    if (!keys) throw new PappaiError('pappai.not_found', 'The connection identity no longer exists');
    if (op === 'access') return conn.identity.owner ? {mode: 'RW', sources: [], masked: false} : accessOf(keys, params.path as string);
    for (const k of paths) if (accessOf(keys, params[k] as string).masked) throw new PappaiError('pappai.permission_denied', 'Permission denied');
    const result = await runHelper(conn, {...params, op});
    if (op === 'list') for (const e of result.entries) e.access = accessOf(keys, `${params.path === '/' ? '' : params.path}/${e.name}`).mode;
    if (op === 'stat') result.access = accessOf(keys, params.path as string).mode;
    return result;
  }
  if (!OPS.includes(op)) throw new PappaiError('pappai.not_found', `Unknown operation files.${op}`);
  return runHelper(conn, {...params, op});
}

export const FILE_OPS = [...OPS, 'access'];
