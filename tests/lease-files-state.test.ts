import assert from 'node:assert/strict';
import test from 'node:test';
import { appWorld } from './apps-helpers.ts';

async function world() {
  const w = appWorld();
  const key = (path: string, access: 'R' | 'RW') => ({origin: '~', key: 'workspace', path, access});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}],
    files: {open: [], keys: {data: key('/data', 'RW'), docs: key('/docs', 'R')}}}).id;
  const lease = async (files: unknown) => {
    const r = await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'x', to: [holder], files});
    assert.ok(r.result, JSON.stringify(r));
    return r.result.id as string;
  };
  return {...w, holder, lessor, lease};
}
const rows = (state: any) => state.tree.map((r: any) => [r.path, r.mode]);

test('$.files.state of a lease shows what it lends', async t => {
  const w = await world(); t.after(() => w.stopAll());
  const id = await w.lease({open: [{origin: w.lessor, key: 'docs', action: 'open'}], keys: {
    sub: {origin: '..', key: 'data', path: '/sub', access: 'R'},
    out: {path: '/tmp/out', access: 'RW', exclude: ['/secret']},
  }});
  const L = w.open(w.lessor);
  const {result: s} = await L.call(id, '$.files.state');
  assert.deepEqual(s.received.map((r: any) => [r.key, r.opened]).sort(), [['data', null], ['docs', 'R']]);
  assert.deepEqual(rows(s), [['/tmp/out', 'RW'], ['/tmp/out/secret', 'none'], ['/workspace/data/sub', 'R'], ['/workspace/docs', 'R']]);
  assert.deepEqual(s.tree[0].source, {origin: id, key: 'out'});
  assert.deepEqual(s.own.find((k: any) => k.name === 'out'), {name: 'out', root: '/tmp/out', paths: ['/tmp/out'], mode: 'RW'});
  assert.deepEqual(s.warnings, []);
  assert.ok((await w.owner.req('help', {node: id, features: '$.files.*'})).result['$.files.state'], 'help lists it');
  // The same parties as $.files.get: not the holder.
  assert.equal((await w.open(w.holder).call(id, '$.files.state')).error.code, 'pappai.permission_denied');
});

test('a lease of all files reads back as true, so saving it unchanged keeps the whole /tmp', async t => {
  const w = await world(); t.after(() => w.stopAll());
  const id = await w.lease(true);
  const L = w.open(w.lessor);
  const s = (await L.call(id, '$.files.state')).result;
  assert.deepEqual(rows(s), [['/tmp', 'RW'], ['/workspace/data', 'RW'], ['/workspace/docs', 'R']]);
  const got = (await L.call(id, '$.files.get')).result;
  assert.equal(got.files, true);
  assert.ok((await L.call(id, '$.files.set', {files: got.files, baseVersion: got.version})).result);
  assert.equal((await L.call(id, '$.lease.get')).result.tmp, true);
  assert.ok((await L.call(id, '$.files.set', {files: {open: [{action: 'open'}]}})).result);
  assert.deepEqual((await L.call(id, '$.files.get')).result.files, {open: [{action: 'open'}]});
  assert.deepEqual(rows((await L.call(id, '$.files.state')).result), [['/workspace/data', 'RW'], ['/workspace/docs', 'R']]);
});
