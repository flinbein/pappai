import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Keys a and b are separate bind mounts (moving between them is EXDEV); ro is read-only.
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-batch-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({origin: 'http://localhost:3000', paths: {data: dir, sockets: join(dir, 's'), tmp: join(dir, 't')}}));
  const ctx = createContext(openDatabase(join(dir, 'pappai.sqlite')), {config: loadConfig(join(dir, 'c.json')).config});
  ctx.batchDetachMs = 400;
  const base = `/workspace/batch-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (const d of ['a', 'b', 'ro']) mkdirSync(join(base, d), {recursive: true});
  const sub = base.slice('/workspace'.length);
  const team = ctx.tree.create('~', 'team', {name: 'T', files: {open: [], keys: {
    a: {origin: '~', key: 'workspace', path: sub + '/a', access: 'RW'},
    b: {origin: '~', key: 'workspace', path: sub + '/b', access: 'RW'},
    ro: {origin: '~', key: 'workspace', path: sub + '/ro', access: 'R'},
  }}}).id;
  const app = ctx.tree.create(team, 'app', {name: 'a', files: {open: [{action: 'open'}]}}).id;
  const other = ctx.tree.create(team, 'app', {name: 'b', files: {open: [{action: 'open'}]}}).id;
  let n = 0;
  const open = (nodeId: string) => {
    const out: any[] = [];
    const conn = new Connection(ctx, {nodeId, owner: false}, l => out.push(JSON.parse(l)), builtinOps);
    const req = async (method: string, params: unknown) => {
      const id = ++n;
      conn.receive(Buffer.from(JSON.stringify({id, method, params}) + '\n'));
      for (let i = 0; i < 400 && !out.some(m => m.id === id); i++) await sleep(25);
      const m = out.find(m => m.id === id);
      return m;
    };
    const done = async (batch: string) => {
      for (let i = 0; i < 800; i++) {
        const m = out.find(m => m.method === '$.files.batch.done' && m.params.id === batch);
        if (m) return m.params;
        await sleep(25);
      }
      throw new Error('the batch did not finish');
    };
    return {conn, out, req, done};
  };
  const tab = open(app);
  // plan, then start with the given resolutions, then wait for the result.
  const run = async (plan: object, resolutions?: object, t = tab) => {
    const p = (await t.req('files.batch.plan', plan)).result;
    const s = await t.req('files.batch.start', {planId: p.planId, ...(resolutions ? {resolutions} : {})});
    if (s.error) throw new Error(JSON.stringify(s.error));
    return {plan: p, start: s.result, result: await t.done(s.result.id)};
  };
  return {ctx, base, app, other, open, tab, run};
}

const put = (path: string, text: string) => { mkdirSync(join(path, '..'), {recursive: true}); writeFileSync(path, text); };

test('move a file within one key and a directory between keys', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/f.txt`, 'F');
  put(`${w.base}/a/dir/inner/x`, 'X');
  const one = await w.run({op: 'move', items: [`${w.base}/a/f.txt`], to: `${w.base}/a`});
  assert.deepEqual(one.plan.conflicts, []);
  assert.equal(one.result.skipped, 1, 'moving into its own directory does nothing');
  const r = await w.run({op: 'move', items: [`${w.base}/a/f.txt`, `${w.base}/a/dir`], to: `${w.base}/b`});
  assert.equal(r.plan.bytes, 2);
  assert.deepEqual(r.plan.conflicts, []);
  assert.equal(r.result.status, 'done');
  assert.equal(r.result.done, 2);
  assert.deepEqual(r.result.failed, []);
  assert.equal(readFileSync(`${w.base}/b/f.txt`, 'utf8'), 'F');
  assert.equal(readFileSync(`${w.base}/b/dir/inner/x`, 'utf8'), 'X');
  assert.equal(existsSync(`${w.base}/a/f.txt`) || existsSync(`${w.base}/a/dir`), false);
  assert.deepEqual([...r.result.touched].sort(), [`${w.base}/a`, `${w.base}/b`]);
});

test('copy a file and a directory between keys keeps the sources', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/f.txt`, 'F');
  put(`${w.base}/a/dir/x`, 'X');
  const r = await w.run({op: 'copy', items: [`${w.base}/a/f.txt`, `${w.base}/a/dir`], to: `${w.base}/b`});
  assert.equal(r.result.done, 2);
  assert.equal(readFileSync(`${w.base}/b/dir/x`, 'utf8'), 'X');
  assert.equal(readFileSync(`${w.base}/a/dir/x`, 'utf8'), 'X');
  const same = await w.run({op: 'copy', items: [`${w.base}/a/f.txt`], to: `${w.base}/a`}, {default: 'keep-both'});
  assert.equal(same.plan.conflicts.length, 1, 'a copy into its own directory conflicts with itself');
  assert.equal(readFileSync(`${w.base}/a/f (2).txt`, 'utf8'), 'F');
});

test('every conflict resolution, one list of conflicts and choices by path', {skip: !linux}, async () => {
  const w = world();
  for (const name of ['skip', 'replace', 'keep']) { put(`${w.base}/a/${name}.txt`, 'new'); put(`${w.base}/b/${name}.txt`, 'old'); }
  put(`${w.base}/a/d/same`, 'new'); put(`${w.base}/a/d/fresh`, 'fresh'); put(`${w.base}/a/d/deep/z`, 'z');
  put(`${w.base}/b/d/same`, 'old'); put(`${w.base}/b/d/keep-me`, 'kept');
  put(`${w.base}/a/rd/n`, 'n'); put(`${w.base}/b/rd/o`, 'o');
  const items = ['skip.txt', 'replace.txt', 'keep.txt', 'd', 'rd'].map(x => `${w.base}/a/${x}`);
  const r = await w.run({op: 'move', items, to: `${w.base}/b`}, {default: 'skip', byPath: {
    [`${w.base}/a/replace.txt`]: 'replace', [`${w.base}/a/keep.txt`]: 'keep-both', [`${w.base}/a/d`]: 'merge', [`${w.base}/a/rd`]: 'replace',
  }});
  assert.deepEqual(r.plan.conflicts.map((c: any) => [c.path.split('/').pop(), c.kind]).sort(),
    [['d', 'directory'], ['keep.txt', 'file'], ['rd', 'directory'], ['replace.txt', 'file'], ['skip.txt', 'file']]);
  assert.equal(r.plan.conflicts.find((c: any) => c.path.endsWith('/skip.txt')).existing.type, 'file');
  assert.equal(r.result.skipped, 1);
  assert.equal(r.result.done, 4);
  assert.equal(readFileSync(`${w.base}/b/skip.txt`, 'utf8'), 'old');
  assert.equal(readFileSync(`${w.base}/a/skip.txt`, 'utf8'), 'new', 'a skipped move keeps the source');
  assert.equal(readFileSync(`${w.base}/b/replace.txt`, 'utf8'), 'new');
  assert.equal(readFileSync(`${w.base}/b/keep.txt`, 'utf8'), 'old');
  assert.equal(readFileSync(`${w.base}/b/keep (2).txt`, 'utf8'), 'new');
  // merge: new entries arrive, the target's own stay, a clash inside keeps both
  assert.equal(readFileSync(`${w.base}/b/d/fresh`, 'utf8'), 'fresh');
  assert.equal(readFileSync(`${w.base}/b/d/deep/z`, 'utf8'), 'z');
  assert.equal(readFileSync(`${w.base}/b/d/keep-me`, 'utf8'), 'kept');
  assert.equal(readFileSync(`${w.base}/b/d/same`, 'utf8'), 'old');
  assert.equal(readFileSync(`${w.base}/b/d/same (2)`, 'utf8'), 'new');
  assert.equal(existsSync(`${w.base}/a/d`), false);
  // replace of a directory: the old one's entries are gone
  assert.equal(existsSync(`${w.base}/b/rd/o`), false);
  assert.equal(readFileSync(`${w.base}/b/rd/n`, 'utf8'), 'n');
});

test('conflicts need a resolution; merge is only for two directories', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/f`, '1'); put(`${w.base}/b/f`, '2');
  const p = (await w.tab.req('files.batch.plan', {op: 'copy', items: [`${w.base}/a/f`], to: `${w.base}/b`})).result;
  assert.equal((await w.tab.req('files.batch.start', {planId: p.planId})).error.code, 'pappai.invalid_input');
  assert.equal((await w.tab.req('files.batch.start', {planId: p.planId, resolutions: {default: 'merge'}})).error.code, 'pappai.invalid_input');
});

test('moving a folder into itself or below it is an error of the plan', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/d/e/x`, 'x');
  const p = (await w.tab.req('files.batch.plan', {op: 'move', items: [`${w.base}/a/d`], to: `${w.base}/a/d/e`})).result;
  assert.deepEqual(p.errors.map((e: any) => [e.path, e.code]), [[`${w.base}/a/d`, 'pappai.invalid_input']]);
  const q = (await w.tab.req('files.batch.plan', {op: 'copy', items: [`${w.base}/a/d`], to: `${w.base}/a/d`})).result;
  assert.equal(q.errors.length, 1);
});

test('replace and merge are refused when the target holds the source; skip and keep-both work', {skip: !linux}, async () => {
  const w = world();
  // /a/x/x moved or copied to /a: the target /a/x is the source's own parent.
  put(`${w.base}/a/x/x/f`, 'F');
  for (const op of ['move', 'copy']) {
    const p = (await w.tab.req('files.batch.plan', {op, items: [`${w.base}/a/x/x`], to: `${w.base}/a`})).result;
    assert.deepEqual(p.conflicts.map((c: any) => [c.target, c.holdsSource]), [[`${w.base}/a/x`, true]]);
    for (const r of ['replace', 'merge']) {
      const s = await w.tab.req('files.batch.start', {planId: p.planId, resolutions: {default: r}});
      assert.equal(s.error?.code, 'pappai.invalid_input', `${op} with ${r}`);
    }
    assert.equal(readFileSync(`${w.base}/a/x/x/f`, 'utf8'), 'F');
  }
  // A folder copied into its own folder: the target is the source itself.
  put(`${w.base}/a/d/g`, 'G');
  const q = (await w.tab.req('files.batch.plan', {op: 'copy', items: [`${w.base}/a/d`], to: `${w.base}/a`})).result;
  assert.equal(q.conflicts[0].holdsSource, true);
  assert.equal((await w.tab.req('files.batch.start', {planId: q.planId, resolutions: {default: 'replace'}})).error?.code, 'pappai.invalid_input');
  assert.equal(readFileSync(`${w.base}/a/d/g`, 'utf8'), 'G');
  const kept = await w.run({op: 'copy', items: [`${w.base}/a/d`], to: `${w.base}/a`}, {default: 'keep-both'});
  assert.deepEqual(kept.result.failed, []);
  assert.equal(readFileSync(`${w.base}/a/d (2)/g`, 'utf8'), 'G');
  assert.equal(readFileSync(`${w.base}/a/d/g`, 'utf8'), 'G');
  // An ordinary conflict in the same plan still accepts replace through byPath.
  put(`${w.base}/b/x/old`, 'o');
  const both = await w.run({op: 'copy', items: [`${w.base}/a/x/x`], to: `${w.base}/b`}, {default: 'replace'});
  assert.equal(both.plan.conflicts[0].holdsSource, undefined);
  assert.deepEqual(both.result.failed, []);
});

test('a target that comes to hold the source after the plan is not removed', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/s/y/f`, 'F');
  put(`${w.base}/a/t/y/old`, 'o');
  const p = (await w.tab.req('files.batch.plan', {op: 'move', items: [`${w.base}/a/s/y`], to: `${w.base}/a/t`})).result;
  assert.equal(p.conflicts[0].holdsSource, undefined);
  // After the plan a/s becomes a link to the target a/t/y: the source a/s/y is now a/t/y/y, inside the target.
  rmSync(`${w.base}/a/s`, {recursive: true});
  put(`${w.base}/a/t/y/y/f`, 'F');
  symlinkSync(`${w.base}/a/t/y`, `${w.base}/a/s`);
  const s = await w.tab.req('files.batch.start', {planId: p.planId, resolutions: {default: 'replace'}});
  const r = await w.tab.done(s.result.id);
  assert.deepEqual(r.failed.map((f: any) => f.code), ['pappai.invalid_input']);
  assert.equal(readFileSync(`${w.base}/a/t/y/y/f`, 'utf8'), 'F');
});

test('a symbolic link moves and copies as a link', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/target`, 'T');
  symlinkSync('target', `${w.base}/a/link`);
  await w.run({op: 'copy', items: [`${w.base}/a/link`], to: `${w.base}/b`});
  await w.run({op: 'move', items: [`${w.base}/a/link`], to: `${w.base}/b`}, {default: 'keep-both'});
  for (const l of [`${w.base}/b/link`, `${w.base}/b/link (2)`]) {
    assert.ok(lstatSync(l).isSymbolicLink(), l);
    assert.equal(readlinkSync(l), 'target');
  }
  assert.equal(existsSync(`${w.base}/a/link`), false);
});

test('items without access are errors of the plan; the rest runs', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/ok`, 'ok'); put(`${w.base}/ro/locked`, 'l');
  const r = await w.run({op: 'move', items: [`${w.base}/ro/locked`, `${w.base}/a/ok`, `${w.base}/hidden/x`], to: `${w.base}/b`});
  assert.deepEqual(r.plan.errors.map((e: any) => [e.path.split('/').pop(), e.code]), [['locked', 'pappai.permission_denied'], ['x', 'pappai.permission_denied']]);
  assert.equal(r.result.done, 1);
  assert.equal(existsSync(`${w.base}/ro/locked`), true);
  const denied = (await w.tab.req('files.batch.plan', {op: 'copy', items: [`${w.base}/a/ok`], to: `${w.base}/ro`})).result;
  assert.equal(denied.errors[0].code, 'pappai.permission_denied');
});

test('a change after the plan fails only that item, without new questions', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/late`, 'L'); put(`${w.base}/a/gone`, 'G'); put(`${w.base}/a/fine`, 'F');
  const p = (await w.tab.req('files.batch.plan', {op: 'move', items: ['late', 'gone', 'fine'].map(x => `${w.base}/a/${x}`), to: `${w.base}/b`})).result;
  assert.deepEqual(p.conflicts, []);
  put(`${w.base}/b/late`, 'appeared');
  writeFileSync(`${w.base}/a/gone`, ''); await import('node:fs').then(fs => fs.unlinkSync(`${w.base}/a/gone`));
  const s = (await w.tab.req('files.batch.start', {planId: p.planId})).result;
  const r = await w.tab.done(s.id);
  assert.equal(r.done, 1);
  assert.deepEqual(r.failed.map((f: any) => [f.path.split('/').pop(), f.code]).sort(), [['gone', 'pappai.not_found'], ['late', 'pappai.file_exists']]);
  assert.equal(readFileSync(`${w.base}/b/late`, 'utf8'), 'appeared');
});

test('remove deletes files and folders', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/f`, 'f'); put(`${w.base}/a/d/e/x`, 'x');
  const r = await w.run({op: 'remove', items: [`${w.base}/a/f`, `${w.base}/a/d`]});
  assert.equal(r.result.done, 2);
  assert.equal(existsSync(`${w.base}/a/f`) || existsSync(`${w.base}/a/d`), false);
});

test('cancel stops a running batch between items', {skip: !linux}, async () => {
  const w = world();
  const items = Array.from({length: 40}, (_, i) => { put(`${w.base}/a/f${i}`, String(i)); return `${w.base}/a/f${i}`; });
  const p = (await w.tab.req('files.batch.plan', {op: 'copy', items, to: `${w.base}/b`})).result;
  const s = (await w.tab.req('files.batch.start', {planId: p.planId})).result;
  await sleep(150);
  assert.deepEqual((await w.tab.req('files.batch.cancel', {id: s.id})).result, {});
  const r = await w.tab.done(s.id);
  assert.equal(r.status, 'cancelled');
  assert.ok(r.done < 40, `done ${r.done}`);
  assert.ok(w.tab.out.some(m => m.method === '$.files.batch.progress' && m.params.id === s.id));
});

test('a batch belongs to its identity: attach after a reload, cancel 30 s after the last tab left', {skip: !linux}, async () => {
  const w = world();
  const items = Array.from({length: 12}, (_, i) => { put(`${w.base}/a/g${i}`, String(i)); return `${w.base}/a/g${i}`; });
  const p = (await w.tab.req('files.batch.plan', {op: 'copy', items, to: `${w.base}/b`})).result;
  const s = (await w.tab.req('files.batch.start', {planId: p.planId})).result;
  w.tab.conn.close();
  const tab2 = w.open(w.app);
  const state = (await tab2.req('files.batch.attach', {id: s.id})).result;
  assert.equal(state.id, s.id);
  assert.equal(state.total, 12);
  assert.ok(['running', 'done'].includes(state.status));
  const r = state.status === 'running' ? await tab2.done(s.id) : state;
  assert.equal(r.status, 'done');
  assert.equal(r.done, 12);
  // Another identity does not see it.
  assert.equal((await w.open(w.other).req('files.batch.attach', {id: s.id})).error.code, 'pappai.not_found');
  // Left alone longer than the grace time (shortened in this test), a batch is cancelled.
  const more = Array.from({length: 30}, (_, i) => { put(`${w.base}/a/h${i}`, String(i)); return `${w.base}/a/h${i}`; });
  const tab3 = w.open(w.app);
  const p3 = (await tab3.req('files.batch.plan', {op: 'copy', items: more, to: `${w.base}/b`})).result;
  const s3 = (await tab3.req('files.batch.start', {planId: p3.planId})).result;
  tab3.conn.close();
  await sleep(1200);
  const later = (await w.open(w.app).req('files.batch.attach', {id: s3.id})).result;
  assert.equal(later.status, 'cancelled');
});

test('an upload plan: conflicts, names that keep both, folders created, uploads listed', {skip: !linux}, async () => {
  const w = world();
  put(`${w.base}/a/y.txt`, 'old');
  const p = (await w.tab.req('files.batch.plan', {op: 'upload', items: [{path: 'dir/x.txt', size: 3}, {path: 'y.txt', size: 1}, {path: '../evil', size: 1}], to: `${w.base}/a`})).result;
  assert.deepEqual(p.conflicts.map((c: any) => c.path), ['y.txt']);
  assert.deepEqual(p.errors.map((e: any) => [e.path, e.code]), [['../evil', 'pappai.invalid_input']]);
  assert.equal(p.bytes, 4);
  const s = (await w.tab.req('files.batch.start', {planId: p.planId, resolutions: {default: 'keep-both'}})).result;
  assert.deepEqual(s.uploads, [
    {path: 'dir/x.txt', target: `${w.base}/a/dir/x.txt`, mode: 'create'},
    {path: 'y.txt', target: `${w.base}/a/y (2).txt`, mode: 'create'},
  ]);
  assert.ok(lstatSync(`${w.base}/a/dir`).isDirectory());
  const r = await w.tab.done(s.id);
  assert.equal(r.status, 'done');
  const p2 = (await w.tab.req('files.batch.plan', {op: 'upload', items: [{path: 'y.txt', size: 1}], to: `${w.base}/a`})).result;
  const s2 = (await w.tab.req('files.batch.start', {planId: p2.planId, resolutions: {default: 'replace'}})).result;
  assert.deepEqual(s2.uploads, [{path: 'y.txt', target: `${w.base}/a/y.txt`, mode: 'replace'}]);
  const p3 = (await w.tab.req('files.batch.plan', {op: 'upload', items: [{path: 'y.txt', size: 1}], to: `${w.base}/a`})).result;
  assert.deepEqual((await w.tab.req('files.batch.start', {planId: p3.planId, resolutions: {default: 'skip'}})).result.uploads, []);
});
