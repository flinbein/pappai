// The administrator socket: a unix socket in a root-only directory, acting as the workspace with owner rights.
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname } from 'node:path';
import { Connection, type Context } from './connection.ts';
import { builtinOps } from './ops.ts';

export function serveConnections(server: Server, ctx: Context, identity: Connection['identity']) {
  server.on('connection', socket => {
    const conn = new Connection(ctx, identity, line => socket.write(line), builtinOps);
    socket.on('data', chunk => {
      conn.receive(chunk);
      if (conn.closed) socket.end();
    });
    socket.on('close', () => conn.close());
    socket.on('error', () => conn.close());
  });
}

export function listenAdminSocket(path: string, ctx: Context): Promise<Server> {
  const dir = dirname(path);
  mkdirSync(dir, {recursive: true, mode: 0o700});
  chmodSync(dir, 0o700);
  rmSync(path, {force: true});
  const server = createServer();
  serveConnections(server, ctx, {nodeId: '~', owner: true});
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
