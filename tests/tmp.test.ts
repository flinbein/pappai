// The /tmp of a node: always on disk, deleted with the node once nothing sees it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { bwrapArgs } from '../src/sandbox.ts';
import { openDatabase } from '../src/db.ts';
import { loadConfig } from '../src/config.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const until = async (fn: () => boolean, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (fn()) return true; await new Promise(r => setTimeout(r, 20)); } return fn(); };

test('no sandbox has a tmpfs as /tmp', () => {
  const args = bwrapArgs({node: 'n', plan: [], tmp: '/t', network: false, cwd: '/tmp', env: {}});
  assert.equal(args[args.indexOf('/tmp') - 1], '/t');
  assert.ok(!args.includes('--tmpfs'));
});

test('a tmp limit in an old configuration is a warning; one stored on a node goes away', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-tmp-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({origin: 'http://localhost:3000', limits: {tmp: 1073741824, cpu: 1}}));
  const {config, warnings} = loadConfig(file);
  assert.deepEqual(config.limits, {cpu: 1});
  assert.ok(warnings.some(w => /limits\.tmp/.test(w)), warnings.join());
  const db = join(dir, 'p.sqlite');
  openDatabase(db).close();
  const old = new DatabaseSync(db);
  const {user_version: v} = old.prepare('PRAGMA user_version').get() as {user_version: number};
  old.exec(`UPDATE nodes SET limits = '{"tmp":1048576,"cpu":2}'; PRAGMA user_version = ${v - 1}`);
  old.close();
  const now = openDatabase(db);
  assert.deepEqual(JSON.parse((now.prepare("SELECT limits FROM nodes WHERE id = '~'").get() as {limits: string}).limits), {cpu: 2});
  now.close();
});

test('every /tmp is on the disk of paths.tmp; one-off ones go with their process', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const team = w.ctx.tree.create('~', 'team', {name: 't', permissions: null}).id;
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a', permissions: null}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'b', permissions: null}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], files: {open: []}, exec: true})).result.id;
  const through = w.open(holder);
  await through.req('as', {node: lease});
  const check = '! grep -q " /tmp tmpfs " /proc/mounts && echo x > /tmp/x';
  for (const [name, c] of [['user', w.open(holder)], ['team', w.open(team)], ['lease', through]] as const) {
    const r = await c.req('run', {argv: ['sh', '-c', check]});
    assert.equal(r.result?.exitCode, 0, `${name}: ${JSON.stringify(r)}`);
  }
  assert.ok(existsSync(join(w.dir, 't', holder, 'x')), 'a USER keeps it');
  const {readdirSync} = await import('node:fs');
  assert.ok(await until(() => readdirSync(join(w.dir, 't', '.runs')).length === 0), 'one-off directories are gone');
});

test('/tmp goes with its node, after the last process that sees it', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a', permissions: null}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'b', permissions: null}).id;
  const dir = join(w.dir, 't', holder);
  assert.equal((await w.open(holder).req('run', {argv: ['sh', '-c', 'echo DATA > /tmp/data']})).result.exitCode, 0);
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], files: {open: []}, exec: true})).result.id;
  // The owner holds the lease here, so that deleting the USER does not end the process that sees its /tmp.
  const c = w.open('~', true);
  await c.req('as', {node: lease});
  const running = c.req('run', {argv: ['sh', '-c', 'sleep 1.5; grep -q DATA /seen/data'], forward: [{src: dir, dst: '/seen', mode: 'ro', source: 'holder'}]});
  await new Promise(r => setTimeout(r, 500));
  await w.owner.call(holder, '$.node.delete');
  await new Promise(r => setTimeout(r, 200));
  assert.ok(existsSync(join(dir, 'data')), 'still seen by a process');
  const r = await running;
  assert.equal(r.result?.exitCode, 0, JSON.stringify(r));
  assert.ok(await until(() => !existsSync(dir)), 'deleted after that process');
  // Without such a process it goes at once.
  const plain = w.ctx.tree.create('~', 'user', {name: 'p', account: 'c', permissions: null}).id;
  await w.open(plain).req('run', {argv: ['true']});
  assert.ok(existsSync(join(w.dir, 't', plain)));
  await w.owner.call(plain, '$.node.delete');
  assert.ok(await until(() => !existsSync(join(w.dir, 't', plain))));
});

test('a starting controller sweeps what deleted nodes left, and nothing else', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const kept = w.ctx.tree.create('~', 'user', {name: 'k', account: 'a', permissions: null}).id;
  const root = join(w.dir, 't'), gone = randomUUID();
  for (const d of [kept, gone, 'workspace', 'someone-elses', '.runs/left']) mkdirSync(join(root, d, 'sub'), {recursive: true});
  await w.ctx.tmp.sweep();
  assert.deepEqual([kept, 'workspace', 'someone-elses', gone, '.runs/left'].map(d => existsSync(join(root, d))), [true, true, true, false, false]);
});
