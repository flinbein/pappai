// The administrator socket: a unix socket in a root-only directory, acting as the workspace with owner rights.
import { chmodSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { Connection, type Context, type Op } from './connection.ts';
import { builtinOps } from './ops.ts';
import { McpSession } from './mcp.ts';
import { LineReader, PappaiError } from './protocol.ts';

// A connection whose first line is {"mcp": {as?, tag?, tools?}} speaks MCP JSON-RPC lines with the socket's identity
// (pappai mcp). When it cannot start so, the first request is answered with the reason and the connection ends.
function serveMcp(socket: Socket, ctx: Context, identity: Connection['identity'], rest: Buffer, opts: {as?: unknown; tag?: unknown; tools?: unknown}) {
  // An MCP client's terminals are its own; nobody sees them in the panel. That of a call that lent the lease stays.
  const session = new McpSession(ctx, {...identity, terminal: undefined});
  session.conn.onClose(() => socket.destroy());
  let refused: {code: string; message: string} | undefined;
  const start = async () => {
    if (opts.tools !== undefined) session.limitTools(opts.tools);
    if (typeof opts.as === 'string') await session.as(opts.as, opts.tag);
    else if (opts.tag !== undefined) throw new PappaiError('pappai.invalid_input', 'A tag applies to a lease');
  };
  let chain: Promise<unknown> = start().catch(e => { refused = e?.pappai ?? (e instanceof PappaiError ? e.toJSON() : {code: 'pappai.failed', message: 'Internal error'}); });
  const reader = new LineReader(line => {
    let m: any;
    try { m = JSON.parse(line); } catch { socket.write(JSON.stringify({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}}) + '\n'); return; }
    chain = chain.then(async () => {
      if (refused) {
        if (m?.id !== undefined && m.id !== null && socket.writable) socket.end(JSON.stringify({jsonrpc: '2.0', id: m.id, error: {code: -32000, message: refused.message, data: refused}}) + '\n');
        return;
      }
      const done = session.handle(m).then(reply => { if (reply && !socket.destroyed) socket.write(JSON.stringify(reply) + '\n'); });
      // The other tools go on while a person decides about a file.
      if (!session.waitsForPerson(m)) await done;
    });
  });
  socket.on('data', d => { try { reader.push(d); } catch { socket.destroy(); } });
  socket.on('close', () => session.close());
  socket.on('error', () => session.close());
  if (rest.length) reader.push(rest);
}

// Serves protocol connections on a listening server. Reading pauses while replies wait for the client to read them.
// A connection whose first line is a stream header becomes a byte stream for a pending request.
export function serveConnections(server: Server, ctx: Context, identity: Connection['identity'], ops: Map<string, Op> = builtinOps) {
  server.on('connection', socket => {
    let head = Buffer.alloc(0);
    const first = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(10);
      // A first line over 4 KiB is no stream or MCP header: serve it as protocol, whose own limit answers a line
      // over 16 MiB with an error instead of a silent disconnect.
      if (nl < 0) { if (head.length > 4096) { socket.off('data', first); serveProtocol(socket, ctx, identity, head, ops); } return; }
      socket.off('data', first);
      let header: any;
      try { header = JSON.parse(head.subarray(0, nl).toString('utf8')); } catch { header = null; }
      if (header && typeof header === 'object' && header.stream) {
        socket.pause();
        const rest = head.subarray(nl + 1);
        if (rest.length) socket.unshift(rest);
        const accepted = header.stream.call !== undefined
          ? ctx.apps?.acceptCallStream?.(socket, identity, header.stream) ?? false
          : ctx.streams.accept(socket, identity, header.stream);
        if (!accepted) socket.destroy();
        return;
      }
      if (header && typeof header === 'object' && header.mcp) { serveMcp(socket, ctx, identity, head.subarray(nl + 1), header.mcp); return; }
      serveProtocol(socket, ctx, identity, head, ops);
    };
    socket.on('data', first);
    socket.on('error', () => socket.destroy());
  });
  server.on('error', e => console.error('[pappai] socket server error:', e));
}

function serveProtocol(socket: Socket, ctx: Context, identity: Connection['identity'], initial: Buffer, ops: Map<string, Op>) {
  const conn = new Connection(ctx, identity, line => {
    if (!socket.write(line) && !socket.isPaused()) {
      socket.pause();
      socket.once('drain', () => socket.resume());
    }
  }, ops);
  ctx.bus.attach(conn);
  // A connection closed by the controller (a line over the limit) ends its side after the error reply and keeps
  // reading and discarding what the client still sends: destroying it with unread input would reset the
  // connection and lose the reply. A client that does not hang up within 5 seconds is disconnected.
  // The same happens when the controller closes the connection for another reason (a stopped USER, a revoked lease).
  let ending = false;
  conn.onClose(() => {
    if (ending || socket.destroyed) return;
    ending = true;
    socket.end();
    if (socket.isPaused()) socket.resume();
    setTimeout(() => socket.destroy(), 5000).unref();
  });
  const onData = (chunk: Buffer) => conn.receive(chunk);
  socket.on('data', onData);
  socket.on('close', () => conn.close());
  socket.on('error', () => conn.close());
  onData(initial);
}

// Resolves to true when a server already accepts connections on the path.
function isListening(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = connect(path);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
}

export async function listenAdminSocket(path: string, ctx: Context): Promise<Server> {
  const dir = dirname(path);
  // Only a directory the controller creates is made private; an existing one (such as /tmp with --admin-socket)
  // keeps its mode, and is refused when someone else owns it or others may write to it.
  if (mkdirSync(dir, {recursive: true, mode: 0o700}) !== undefined) chmodSync(dir, 0o700);
  else {
    const st = statSync(dir);
    if (process.getuid && st.uid !== process.getuid()) throw new Error(`The socket directory ${dir} belongs to another user`);
    if (st.mode & 0o022) throw new Error(`The socket directory ${dir} is writable by others; use a private directory`);
  }
  if (await isListening(path)) throw new Error(`Another controller is already listening on ${path}`);
  rmSync(path, {force: true});
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      try { chmodSync(path, 0o600); } catch (e) { server.close(); reject(e); return; }
      resolve();
    });
  });
  ctx.adminSocket = path;
  serveConnections(server, ctx, {nodeId: '~', owner: true});
  return server;
}
