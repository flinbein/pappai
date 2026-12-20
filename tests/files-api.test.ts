import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-fapi-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({origin: 'http://localhost:3000', paths: {data: dir, sockets: join(dir, 's'), tmp: join(dir, 't')}}));
  const ctx = createContext(openDatabase(join(dir, 'pappai.sqlite')), {config: loadConfig(join(dir, 'c.json')).config});
  const base = `/workspace/fapi-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(join(base, 'data', 'secrets'), {recursive: true});
  mkdirSync(join(base, 'docs'), {recursive: true});
  mkdirSync(join(base, 'hidden'), {recursive: true});
  writeFileSync(join(base, 'data', 'secrets', 'pw'), 'x');
  writeFileSync(join(base, 'docs', 'readme'), 'README');
  writeFileSync(join(base, 'hidden', 'h'), 'HIDDEN');
  symlinkSync(join(base, 'hidden', 'h'), join(base, 'data', 'link'));
  const sub = base.slice('/workspace'.length);
  const team = ctx.tree.create('~', 'team', {name: 'T', files: {open: [], keys: {
    data: {origin: '~', key: 'workspace', path: sub + '/data', access: 'RW', exclude: ['/secrets']},
    docs: {origin: '~', key: 'workspace', path: sub + '/docs', access: 'R'},
  }}}).id;
  const app = ctx.tree.create(team, 'app', {name: 'a', files: {open: [{action: 'open'}]}}).id;
  let n = 0;
  const open = (nodeId: string, owner = false) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner}, l => out.push(JSON.parse(l)), builtinOps);
    return async (method: string, params: unknown) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      for (let i = 0; i < 200 && !out.some(m => m.id === id); i++) await new Promise(r => setTimeout(r, 25));
      return out.find(m => m.id === id);
    };
  };
  return {base, app, req: open(app), owner: open('~', true)};
}

test('list, stat, read and write through the identity\'s view', {skip: !linux}, async () => {
  const {base, req} = world();
  const names = (await req('files.list', {path: base})).result.entries.map((e: any) => e.name).sort();
  assert.deepEqual(names, ['data', 'docs']);
  const ws = (await req('files.list', {path: '/workspace'})).result.entries.map((e: any) => e.name);
  assert.ok(ws.length === 1 && base.endsWith(ws[0]));
  assert.equal((await req('files.read', {path: base + '/docs/readme', encoding: 'utf8'})).result.content, 'README');
  assert.equal((await req('files.stat', {path: base + '/docs/readme'})).result.access, 'R');
  assert.equal((await req('files.write', {path: base + '/docs/new', mode: 'create', content: 'x', encoding: 'utf8'})).error.code, 'pappai.permission_denied');
  assert.deepEqual((await req('files.write', {path: base + '/data/f', mode: 'create', content: 'one', encoding: 'utf8'})).result, {});
  assert.equal((await req('files.write', {path: base + '/data/f', mode: 'create', content: 'two', encoding: 'utf8'})).error.code, 'pappai.file_exists');
  await req('files.write', {path: base + '/data/f', mode: 'replace', content: 'three', encoding: 'utf8'});
  assert.equal(readFileSync(base + '/data/f', 'utf8'), 'three');
  await req('files.mkdir', {path: base + '/data/d/e', parents: true});
  await req('files.write', {path: base + '/data/d/e/g', mode: 'create', content: 'g', encoding: 'utf8'});
  assert.equal((await req('files.remove', {path: base + '/data/d'})).error.code, 'pappai.not_empty');
  assert.deepEqual((await req('files.remove', {path: base + '/data/d', recursive: true})).result, {});
  await req('files.copy', {from: base + '/docs/readme', to: base + '/data/copy'});
  await req('files.move', {from: base + '/data/copy', to: base + '/data/moved'});
  assert.equal(readFileSync(base + '/data/moved', 'utf8'), 'README');
  assert.deepEqual((await req('files.access', {path: base + '/data/x'})).result.mode, 'RW');
});

test('exclusions and symbolic links', {skip: !linux}, async () => {
  const {base, req} = world();
  assert.equal((await req('files.read', {path: base + '/data/secrets/pw', encoding: 'utf8'})).error.code, 'pappai.permission_denied');
  assert.equal((await req('files.stat', {path: base + '/data/secrets/missing'})).error.code, 'pappai.permission_denied');
  const link = await req('files.read', {path: base + '/data/link', encoding: 'utf8'});
  assert.ok(link.error, 'the link target is outside the view');
  assert.ok(!JSON.stringify(link).includes('HIDDEN'));
  assert.equal((await req('files.stat', {path: base + '/data/link'})).result.type, 'symlink');
  assert.equal(existsSync(base + '/hidden/h'), true);
});

test('the owner on the administrator socket sees the real filesystem', {skip: !linux}, async () => {
  const {owner} = world();
  const r = await owner('files.list', {path: '/etc'});
  assert.ok(r.result.entries.some((e: any) => e.name === 'passwd'));
});
