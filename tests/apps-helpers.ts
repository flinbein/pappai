import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppsRuntime } from '../src/apps.ts';
import { loadConfig } from '../src/config.ts';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';

export function appWorld(extraConfig: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-apps-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({origin: 'http://localhost:3000', paths: {data: dir, sockets: join(dir, 's'), tmp: join(dir, 't')}, ...extraConfig}));
  const ctx = createContext(openDatabase(join(dir, 'pappai.sqlite')), {config: loadConfig(join(dir, 'c.json')).config});
  ctx.apps = new AppsRuntime(ctx, builtinOps);
  let n = 0;
  const open = (nodeId: string, owner = false) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner}, l => out.push(JSON.parse(l)), builtinOps);
    ctx.bus.attach(conn);
    const req = async (method: string, params: unknown, waitMs = 20000) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      for (let i = 0; i < waitMs / 20 && !out.some(m => m.id === id); i++) await new Promise(r => setTimeout(r, 20));
      return out.find(m => m.id === id);
    };
    const call = (node: string, method: string, input: unknown = {}) => req('call', {node, method, input});
    return {conn, out, req, call};
  };
  const owner = open('~', true);
  const created: string[] = [];
  const stopAll = () => { for (const id of created) { try { ctx.apps!.stop(id); } catch { /* already stopped */ } } };
  const app = async (manifest: unknown, extra: object = {}) => {
    const id = ctx.tree.create('~', 'app', {name: 'app', permissions: null, ...extra}).id;
    created.push(id);
    const r = await owner.call(id, '$.app.configure', {manifest});
    if (r.error) throw new Error(JSON.stringify(r.error));
    await owner.call(id, '$.lifecycle.start');
    return id;
  };
  return {dir, ctx, open, owner, app, stopAll};
}

export const sh = (script: string, extra: object = {}) => ({run: {command: '/bin/sh', args: ['-c', script, 'sh'], ...extra}});
export const method = (handler = 'main', extra: object = {}) => ({type: 'method', handler, description: 'A test method.', ...extra});
