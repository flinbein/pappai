// /apps/NAME/…: public HTTP to an APP's HTTP handler over its http.sock. A stopped APP, or a socket that does not
// appear within 10 s, answers 503. The panel's session cookie and credentials never reach the APP.
import { existsSync } from 'node:fs';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { authorize } from './authorize.ts';
import type { Context } from './context.ts';
import { HttpError } from './http.ts';

function stripPanelCookies(cookie: string | undefined): string | undefined {
  const kept = (cookie ?? '').split(';').map(c => c.trim()).filter(c => c && !c.startsWith('pappai_session='));
  return kept.length ? kept.join('; ') : undefined;
}

export async function proxyApp(ctx: Context, req: IncomingMessage, res: ServerResponse) {
  const raw = req.url ?? '/';
  const m = /^\/apps\/([a-z0-9][a-z0-9-]{0,62})(\/[^]*)?$/.exec(raw);
  if (!m) throw new HttpError(404, 'Not found');
  const row = ctx.db.prepare("SELECT id FROM nodes WHERE type = 'app' AND json_extract(http, '$.name') = ?").get(m[1]) as {id: string} | undefined;
  if (!row || authorize(ctx.tree.snapshot(), row.id, {type: 'http'}, {isReadOnly: () => false}) !== 'allowed') throw new HttpError(404, 'Not found');
  let socket: string;
  try { socket = await ctx.apps!.httpSocket!(row.id); } catch { throw new HttpError(503, 'The app is not running'); }
  const deadline = Date.now() + (ctx.httpWaitMs ?? 10_000);
  while (!existsSync(socket)) {
    if (Date.now() > deadline) throw new HttpError(503, 'The app did not open its HTTP socket');
    await new Promise(r => setTimeout(r, 50));
  }
  const headers = {...req.headers};
  delete headers.authorization;
  const cookie = stripPanelCookies(req.headers.cookie);
  if (cookie) headers.cookie = cookie; else delete headers.cookie;
  await new Promise<void>((resolve, reject) => {
    const up = request({socketPath: socket, method: req.method, path: m[2] || '/', headers}, upstream => {
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.pipe(res);
      upstream.on('end', resolve);
      upstream.on('error', resolve);
    });
    up.on('error', () => reject(new HttpError(503, 'The app did not answer')));
    req.pipe(up);
  });
}
