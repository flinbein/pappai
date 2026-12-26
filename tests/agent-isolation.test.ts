// What an agent can reach, end to end: MAIN (an APP) holds a lease of a USER and starts the agent's process through it,
// as the agent applications do. Every check runs inside that process.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

async function world(userPermissions: object[] = []) {
  const w = appWorld();
  const base = `/workspace/ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (const d of ['project', 'private', 'login']) { mkdirSync(join(base, d), {recursive: true}); writeFileSync(join(base, d, 'f'), d.toUpperCase()); }
  const key = (name: string) => ({origin: '~', key: 'workspace', path: `${base.slice('/workspace'.length)}/${name}`, access: 'RW' as const});
  const net = sh('grep -c : /proc/net/dev', {stdout: 'json'});
  const tool = await w.app({handlers: {net, who: sh('cat', {stdout: 'json', stdin: {$json: {$: 'call'}}})}, features: {'t.net': method('net'), 't.who': method('who')}}, {permissions: [{network: true}]});
  const other = await w.app({handlers: {net}, features: {'t.net': method('net')}});
  const main = await w.app({handlers: {}, features: {}}, {permissions: [], files: {open: [], keys: {login: key('login')}}});
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a', permissions: [{node: main, lease: true}, {node: [tool, other], methods: true}, ...userPermissions],
    files: {open: [], keys: {project: key('project'), private: key('private')}}}).id;
  const lease = (await w.owner.call(`${user}/+`, '$.new.lease', {name: 'session', to: [main], exec: true, rpc: [{node: tool, methods: 't.*'}],
    files: {open: [{origin: user, key: 'project', action: 'open'}]}})).result.id as string;
  const M = w.open(main);
  assert.ok((await M.req('as', {node: lease, tag: {session: 's'}})).result);
  // Runs a shell script as the agent; it fails unless every check in it holds. `no CMD` checks that CMD
  // fails: `! CMD` would not stop a script under -e.
  const agent = async (script: string, extra: object = {}) => {
    const r = await M.req('run', {rpc: true, argv: ['sh', '-ec', `exec 2>/tmp/err; no() { if "$@"; then exit 9; fi; }; ${script}`], ...extra});
    assert.equal(r.result?.exitCode, 0, JSON.stringify([script, r]));
  };
  return {...w, base, tool, other, main, user, lease, M, agent};
}

test('the agent sees the files of the lease only', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  await w.agent(`test "$(ls ${w.base})" = project; grep -q PROJECT ${w.base}/project/f; echo x > ${w.base}/project/new`);
  await w.agent(`no pappai files read ${w.base}/private/f; grep -q 'pappai\\.' /tmp/err`);
  await w.agent(`no pappai files read ${w.base}/login/f`);
  await w.agent(`no pappai call ${w.user} '$.files.set' '{"files": {"open": [{"action": "open"}]}}'`);
});

test('the agent acts as the lessor through the lease, under the holder\'s tag', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const has = (s: string) => `grep -qF '${s}' /tmp/out`;
  await w.agent(`pappai me > /tmp/out; ${[`"id": "${w.user}"`, `"lease": "${w.lease}"`, `"holder": "${w.main}"`, '"tag": {"session": "s"}'].map(has).join('; ')}`);
  await w.agent(`pappai call ${w.tool} t.who > /tmp/out; ${[`"from": "${w.user}"`, `"lease": "${w.lease}"`, '"session": "s"'].map(has).join('; ')}`);
  await w.agent(`no pappai call ${w.other} t.net; grep -q permission_denied /tmp/err`);
  await w.agent(`no pappai --as ${w.lease} --tag session=other me; grep -q 'cannot switch again' /tmp/err`);
  await w.agent(`no pappai --as ${w.main} me`);
  await w.agent('test "$(ls /run/pappai)" = rpc.sock; no test -e /run/pappai-admin');
});

test('the network is the lessor\'s; an application called by the agent has its own', {skip: !linux}, async t => {
  const none = await world(); t.after(() => none.stopAll());
  await none.agent(`test "$(grep : /proc/net/dev | cut -d: -f1 | tr -d ' ')" = lo`);
  await none.agent(`test "$(pappai call ${none.tool} t.net)" -gt 1`);
  const some = await world([{network: true}]); t.after(() => some.stopAll());
  await some.agent('grep -q eth0 /proc/net/dev');
});

test('what the holder forwards is the only thing the agent has beyond the lease', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const forward = [{src: `${w.base}/login`, dst: '/opt/login', source: 'holder'}];
  await w.agent(`grep -q LOGIN /opt/login/f; no sh -c 'echo x > /opt/login/f'; no test -e ${w.base}/login`, {forward});
  await w.agent(`no pappai run --forward-holder ${w.base}/login:/mnt/l true; no pappai run --forward /opt/login:/mnt/l true`, {forward});
});

test('a suspended or closed lease stops the agent and says so to the holder', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const H = w.open(w.main);
  assert.deepEqual((await H.call(w.lease, '$.lease.get')).result.to, [w.main]);
  const running = w.M.req('run', {rpc: true, argv: ['sleep', '30']});
  await new Promise(r => setTimeout(r, 300));
  const started = Date.now();
  await w.owner.call(w.lease, '$.lifecycle.stop');
  assert.ok(w.M.conn.closed);
  assert.equal((await H.call(w.lease, '$.lease.get')).result.suspended, true);
  assert.equal((await H.req('as', {node: w.lease})).error.code, 'pappai.lease_suspended');
  await w.owner.call(w.lease, '$.node.delete');
  // A node that is gone answers like one the caller has no right to: its absence is not disclosed.
  assert.match((await H.call(w.lease, '$.lease.get')).error.code, /^pappai\.(not_found|permission_denied)$/);
  assert.equal((await H.req('as', {node: w.lease})).error.code, 'pappai.not_found');
  assert.ok(Date.now() - started < 10_000);
  void running;
});
