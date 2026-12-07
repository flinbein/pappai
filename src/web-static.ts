import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';

const require = createRequire(import.meta.url);
const webPackage = '@flinbein/pappai-web/package.json';
const bundledDist = join(dirname(require.resolve(webPackage)), 'dist');
const bundledVersion: string = require(webPackage).version;
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;
const contentTypes: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

async function readOptional(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function isWebPage(path: string) {
  return path === '/' || path === '/connect/mcp' || path === '/terminal' || path === '/console' || path === '/rpc' || path === '/runners' ||
    /^\/nodes\/[^/]+(?:\/[^/]+)*$/.test(path);
}

export async function serveWeb(path: string, res: ServerResponse, releaseRoot?: string) {
  const page = isWebPage(path);
  const sharedWorker = path === '/api/web-worker-v1.js' || path === '/api/web-worker-v2.js';
  if (!page && !sharedWorker && !path.startsWith('/_web/')) return false;
  try {
    if (page || sharedWorker) {
      let dist = bundledDist;
      let version = bundledVersion;
      if (releaseRoot) {
        const pointer = await readOptional(join(releaseRoot, 'current'));
        if (pointer) {
          version = pointer.toString('utf8').trim();
          if (!versionPattern.test(version)) throw Error('Invalid web release version');
          dist = join(releaseRoot, 'releases', version);
        }
      }
      if (sharedWorker) {
        res.writeHead(200, {'Content-Type':contentTypes['.js'], 'Cache-Control':'no-store'})
          .end(`import "/_web/${version}/assets/shared-worker.js";\n`);
        return true;
      }
      // Older releases ship a standalone terminal under this entry name.
      const standaloneConsole = path === '/console' || path === '/rpc';
      const entry = path === '/terminal' ? 'terminal.html' : standaloneConsole ? 'console.html' : 'index.html';
      const html = await readOptional(join(dist, entry)) ?? (standaloneConsole ? await readFile(join(dist, 'index.html')) : await readFile(join(dist, entry)));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return true;
    }

    // Only generated filenames and version components can reach the filesystem.
    const asset = /^\/_web\/([^/]+)\/assets\/([a-zA-Z0-9_-][a-zA-Z0-9._-]*\.[a-zA-Z0-9]+)$/.exec(path);
    if (!asset || !versionPattern.test(asset[1])) {
      res.writeHead(404).end();
      return true;
    }
    const [, version, name] = asset;
    let content = releaseRoot
      ? await readOptional(join(releaseRoot, 'releases', version, 'assets', name))
      : undefined;
    if (!content && version === bundledVersion) content = await readOptional(join(bundledDist, 'assets', name));
    if (content) {
      res.writeHead(200, {
        'Content-Type': contentTypes[extname(name)] ?? 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable',
      }).end(content);
    } else {
      res.writeHead(404).end();
    }
  } catch (error) {
    console.error('Cannot serve web release', error);
    res.writeHead(503).end();
  }
  return true;
}
