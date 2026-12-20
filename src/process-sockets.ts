// A pappai RPC socket for one process: the process connects to it as /run/pappai/rpc.sock with the identity bound here.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { serveConnections } from './admin-socket.ts';
import type { Context, Identity, Op } from './connection.ts';
import { builtinOps } from './ops.ts';

export async function openProcessSocket(ctx: Context, identity: Identity, dir: string, extraOps?: Map<string, Op>): Promise<{path: string; close(): void}> {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const path = join(dir, `${randomUUID()}.sock`);
  const server = createServer();
  serveConnections(server, ctx, {nodeId: identity.nodeId, owner: false}, extraOps ? new Map([...builtinOps, ...extraOps]) : builtinOps);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, () => resolve()); });
  chmodSync(path, 0o666);
  return {path, close: () => { server.close(); rmSync(path, {force: true}); }};
}
