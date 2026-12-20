import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { appWorld } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

// A lessor USER with two keys (data, other) and a network permit, and a holder APP.
function filesWorld() {
  const w = appWorld();
  const base = `/workspace/lf-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (const d of ['data', 'other']) { mkdirSync(join(base, d), {recursive: true}); writeFileSync(join(base, d, 'f'), d.toUpperCase()); }
  const sub = base.slice('/workspace'.length);
  const holder = w.ctx.tree.create('~', 'app', {name: 'h', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: holder, lease: true}, {network: true}], files: {open: [], keys: {
    data: {origin: '~', key: 'workspace', path: sub + '/data', access: 'RW'},
    other: {origin: '~', key: 'workspace', path: sub + '/other', access: 'RW'},
  }}}).id;
  const tmp = join(w.dir, 't', lessor);
  mkdirSync(tmp, {recursive: true});
  const lease = async (input: object) => {
    const r = await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], ...input});
    if (r.error) throw new Error(JSON.stringify(r.error));
    const c = w.open(holder);
    assert.equal((await c.req('as', {node: r.result.id})).result.id, lessor);
    return c;
  };
  const sh = async (c: Awaited<ReturnType<typeof lease>>, script: string) => {
    const r = await c.req('run', {argv: ['sh', '-c', script]});
    return r.error ? r.error.code + ':' + (r.error.data?.reason ?? '') : r.result.exitCode;
  };
  return {...w, base, holder, lessor, tmp, lease, sh};
}

test('processes through a lease need exec and see only the lent keys', {skip: !linux}, async t => {
  const w = filesWorld(); t.after(() => w.stopAll());
  const open = {open: [{origin: w.lessor, key: 'data', action: 'open'}]};
  const noExec = await w.lease({files: open});
  assert.equal(await w.sh(noExec, 'true'), 'pappai.permission_denied:');
  const c = await w.lease({files: open, exec: true});
  assert.equal(await w.sh(c, `grep -q DATA ${w.base}/data/f`), 0);
  assert.equal(await w.sh(c, `test -e ${w.base}/other/f`), 1);
  assert.equal(Buffer.from((await c.req('files.read', {path: `${w.base}/data/f`})).result?.content ?? '', 'base64').toString(), 'DATA');
  assert.ok((await c.req('files.read', {path: `${w.base}/other/f`})).error, 'files through the lease see the same keys');
});

test('the lessor\'s /tmp: everything with files: true, single paths by key, no links out', {skip: !linux}, async t => {
  const w = filesWorld(); t.after(() => w.stopAll());
  writeFileSync(join(w.tmp, 'report.md'), 'REPORT');
  writeFileSync(join(w.tmp, 'private'), 'P');
  const all = await w.lease({files: true, exec: true});
  assert.equal(await w.sh(all, 'grep -q REPORT /tmp/report.md && test -e /tmp/private'), 0);
  const one = await w.lease({files: {open: [], keys: {r: {path: '/tmp/report.md', access: 'R'}}}, exec: true});
  assert.equal(await w.sh(one, 'grep -q REPORT /tmp/report.md && ! test -e /tmp/private && ! echo x > /tmp/report.md'), 0);
  writeFileSync(join(w.dir, 'outside'), 'OUT');
  symlinkSync(join(w.dir, 'outside'), join(w.tmp, 'link'));
  const link = await w.lease({files: {open: [], keys: {l: {path: '/tmp/link', access: 'R'}}}, exec: true});
  assert.match(String(await w.sh(link, 'cat /tmp/link')), /permission_denied|unsafe_path/);
});

test('exec without network', {skip: !linux}, async t => {
  const w = filesWorld(); t.after(() => w.stopAll());
  const net = await w.lease({files: true, exec: true});
  const none = await w.lease({files: true, exec: {network: false}});
  assert.equal(await w.sh(net, 'grep -q eth0 /proc/net/dev'), 0);
  assert.equal(await w.sh(none, 'grep -q eth0 /proc/net/dev'), 1);
});
