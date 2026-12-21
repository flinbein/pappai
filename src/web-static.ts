// The panel's static files: a read-only directory mounted from the host (paths.web), usually an installed @flinbein/pappai-web dist.
// A path serves its file, the file with ".html" added, or index.html so the panel router handles it (/connect, /nodes/...).
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, sep } from 'node:path';

export const DEFAULT_WEB_ROOT = '/run/pappai/web';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};

// xterm sets inline styles and decodes inline images with WebAssembly; WebSockets go to the same origin; nothing may frame the panel (the consent page above all).
export const PANEL_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const NOT_INSTALLED = '<!doctype html><title>pappai</title><p>Panel is not installed. Install @flinbein/pappai-web into the web directory.</p>';

function plain(res: ServerResponse, status: number, text: string, headers: Record<string, string> = {}) {
  res.writeHead(status, {'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...headers}).end(text);
}

// Decoded path segments, or null when the raw path is not acceptable (traversal, hidden names, bad escapes).
function segments(rawPath: string): string[] | null {
  if (rawPath.includes('\\')) return null;
  const out: string[] = [];
  for (const part of rawPath.split('/').slice(1)) {
    let s: string;
    try { s = decodeURIComponent(part); } catch { return null; }
    if (s.includes('/') || s.includes('\\') || s.includes('\0')) return null;
    if (s.startsWith('.')) return null;
    if (s) out.push(s);
  }
  return out;
}

// The real path of a regular file inside the root, null when there is none, or 'outside' for an entry (such as a
// symbolic link) that resolves out of the root.
async function file(realRoot: string, path: string): Promise<{path: string; size: number} | null | 'outside'> {
  try {
    const real = await realpath(path);
    if (!real.startsWith(realRoot + sep)) return 'outside';
    const st = await stat(real);
    return st.isFile() ? {path: real, size: st.size} : null;
  } catch { return null; }
}

export async function serveWeb(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') { plain(res, 405, 'Method not allowed', {allow: 'GET, HEAD'}); return; }
  const rawPath = (req.url ?? '/').split('?')[0];
  const segs = segments(rawPath);
  if (!segs) { plain(res, 400, 'Bad path'); return; }
  let realRoot: string;
  try { realRoot = await realpath(root); } catch { realRoot = ''; }
  const indexFile = realRoot ? await file(realRoot, join(realRoot, 'index.html')) : null;
  const index = indexFile === 'outside' ? null : indexFile;
  let found: {path: string; size: number} | null = null;
  if (realRoot && segs.length) {
    const target = join(realRoot, ...segs);
    const own = await file(realRoot, target);
    // An entry that leads out of the root is refused, never replaced by the panel page.
    if (own === 'outside') { plain(res, 404, 'Not found'); return; }
    found = own;
    // Under /assets/ a missing name is a stale chunk of a replaced release: fail loudly, never answer with HTML.
    // Elsewhere a dot is just part of a page path (/nodes/ID/features/tool.shell).
    if (!found && segs[0] === 'assets') { plain(res, 404, 'Not found'); return; }
    if (!found) { const page = await file(realRoot, `${target}.html`); found = page === 'outside' ? null : page; }
  }
  found ??= index;
  if (!found) {
    if (!index) { res.writeHead(503, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': PANEL_CSP}).end(NOT_INSTALLED); return; }
    plain(res, 404, 'Not found');
    return;
  }
  const type = TYPES[extname(found.path).toLowerCase()] ?? 'application/octet-stream';
  const headers: Record<string, string | number> = {
    'content-type': type, 'content-length': found.size, 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
    'cache-control': segs[0] === 'assets' && segs.length > 1 ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (type.startsWith('text/html')) headers['content-security-policy'] = PANEL_CSP;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(found.path);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}
