import { once } from 'node:events';
import type { Server } from 'node:http';
import WebSocket from 'ws';

export async function listen(server: Server): Promise<number> {
  if (!server.listening) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  return (server.address() as {port: number}).port;
}

// A protocol client over the web socket: replies by id, notifications collected.
export function wsClient(port: number, path: string, headers: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {headers});
  const out: any[] = [];
  let status: number | undefined;
  ws.on('message', d => { try { out.push(JSON.parse(String(d))); } catch { out.push({raw: String(d)}); } });
  const opened = new Promise<boolean>(r => {
    ws.once('open', () => r(true));
    ws.once('error', () => r(false));
    // With this listener ws emits no error for a refused upgrade.
    ws.on('unexpected-response', (_req, res) => { status = res.statusCode; res.resume(); r(false); });
  });
  let n = 0;
  const req = async (method: string, params: unknown = {}) => {
    const id = ++n;
    ws.send(JSON.stringify({id, method, params}));
    for (let i = 0; i < 300 && !out.some(m => m.id === id) && ws.readyState === WebSocket.OPEN; i++) await new Promise(r => setTimeout(r, 10));
    return out.find(m => m.id === id);
  };
  return {ws, out, req, opened, get status() { return status; }};
}
