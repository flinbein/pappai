// Controller entry point: node src/server.ts [--config PATH] [--admin-socket PATH]
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { listenAdminSocket } from './admin-socket.ts';
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig } from './config.ts';
import { AppsRuntime } from './apps.ts';
import { builtinOps } from './ops.ts';
import { Cgroups } from './cgroups.ts';
import { createContext } from './context.ts';
import { openDatabase } from './db.ts';
import { createHttpServer } from './http.ts';
import { attachWebSockets } from './web-socket.ts';

const ADMIN_SOCKET = '/run/pappai-admin/rpc.sock';

async function main() {
  const {values} = parseArgs({options: {config: {type: 'string'}, 'admin-socket': {type: 'string'}}});
  let loaded;
  try {
    loaded = loadConfig(values.config ?? DEFAULT_CONFIG_PATH);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`error: ${e.message}\n`);
      process.exit(1);
    }
    throw e;
  }
  const {config, warnings} = loaded;
  if (!existsSync(join(config.paths.web, 'index.html'))) warnings.push(`The panel is not installed: ${config.paths.web}/index.html is missing.`);
  for (const w of warnings) process.stderr.write(`warning: ${w}\n`);
  mkdirSync(config.paths.data, {recursive: true});
  const db = openDatabase(join(config.paths.data, 'pappai.sqlite'));
  const adminPath = values['admin-socket'] ?? ADMIN_SOCKET;
  const cgroups = Cgroups.init();
  if (cgroups) cgroups.apply(['~'], config.limits ?? {});
  const ctx = createContext(db, {cgroups, config});
  ctx.apps = new AppsRuntime(ctx, builtinOps);
  const admin = await listenAdminSocket(adminPath, ctx);
  const http = createHttpServer(ctx);
  attachWebSockets(http, ctx);
  http.listen(config.listen.port, config.listen.host);
  process.stderr.write(`pappai controller listening on ${adminPath} and http://${config.listen.host}:${config.listen.port}
`);
  const stop = () => {
    admin.close();
    http.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch(e => {
  process.stderr.write(`error: ${e?.message ?? e}\n`);
  process.exit(1);
});
