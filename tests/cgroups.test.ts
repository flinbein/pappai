import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Cgroups, cpuMax, remountArgs } from '../src/cgroups.ts';
import { Connection } from '../src/connection.ts';
import { createContext } from '../src/context.ts';
import { openDatabase } from '../src/db.ts';
import { builtinOps } from '../src/ops.ts';

const cgroup = process.env.PAPPAI_TEST_CGROUP === '1';

test('limit values', () => {
  assert.equal(cpuMax(1.5), '150000 100000');
});

test('$.limits methods', async () => {
  const ctx = createContext(openDatabase(join(mkdtempSync(join(tmpdir(), 'pappai-lim-')), 'pappai.sqlite')));
  const out: any[] = [];
  const conn = new Connection(ctx, {nodeId: '~', owner: true}, l => out.push(JSON.parse(l)), builtinOps);
  ctx.bus.attach(conn);
  let n = 0;
  const call = async (node: string, method: string, input: unknown = {}) => {
    const id = ++n;
    conn.receive(Buffer.from(JSON.stringify({id, method: 'call', params: {node, method, input}}) + '\n'));
    await new Promise(r => setImmediate(r));
    return out.find(m => m.id === id);
  };
  const team = ctx.tree.create('~', 'team', {name: 'T'}).id;
  assert.deepEqual((await call(team, '$.limits.get')).result, {limits: {}, version: 1});
  conn.receive(Buffer.from(JSON.stringify({id: 99, method: 'subscriptions.add', params: {subscriptions: [{id: 'a'}]}}) + '\n'));
  assert.deepEqual((await call(team, '$.limits.set', {limits: {memory: 1024 ** 3, cpu: 0.5, processes: 64, tmp: 256 * 1024 * 1024}, baseVersion: 1})).result, {version: 2});
  assert.ok(out.some(m => m.method === '$.event' && m.params.name === '$.limits.changed'));
  // Sizes are integers in bytes, at least 1 MiB; no unit strings.
  for (const bad of [{memory: '1GiB'}, {tmp: '256MiB'}, {memory: 1048575}, {tmp: 1048576.5}, {cpu: 0}, {processes: 0}, {processes: 1.5}])
    assert.equal((await call(team, '$.limits.set', {limits: bad})).error.code, 'pappai.invalid_input', JSON.stringify(bad));
  assert.ok((await call(team, '$.limits.set', {limits: {memory: 1048576, tmp: 1048576}})).result);
  assert.equal((await call(team, '$.limits.set', {limits: {}, baseVersion: 1})).error.code, 'pappai.conflict');
  assert.ok('usage' in (await call(team, '$.limits.state')).result);
});

test('a node group kills a process over its memory limit', {skip: !cgroup}, () => {
  const groups = Cgroups.init('/sys/fs/cgroup', `pappai-test-${Date.now()}`)!;
  assert.ok(groups, 'cgroups available');
  const chain = ['~', 'team-x', 'app-y'];
  groups.apply(chain, {memory: 30 * 1024 * 1024, processes: 16});
  const before = groups.oomKills(chain);
  const path = groups.procPath(chain);
  const r = spawnSync('sh', ['-c', `echo $$ > ${path}/cgroup.procs; x=$(head -c 104857600 /dev/zero | tr '\\0' a); echo survived`], {encoding: 'utf8'});
  assert.ok(!r.stdout.includes('survived'));
  assert.ok(groups.oomKills(chain) > before);
  const p = spawnSync('sh', ['-c', `echo $$ > ${path}/cgroup.procs; for i in $(seq 1 40); do sleep 1 & done 2>&1; wait`], {encoding: 'utf8'});
  assert.match(p.stdout + p.stderr, /fork|Resource temporarily unavailable/);
});

test('remounting the cgroup root read-write names the source, as busybox mount requires', () => {
  assert.deepEqual(remountArgs('/sys/fs/cgroup'), ['-o', 'remount,rw', 'cgroup', '/sys/fs/cgroup']);
});
