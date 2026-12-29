import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// A lessor USER with an RW key `data` and an R key `docs`, a holder USER working through its lease, and a reader APP
// whose methods work with the lease given to the call. `w.lease` opens a connection of the holder through a lease.
async function world() {
  const w = appWorld();
  const base = `/workspace/ll-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (const d of ['data', 'docs', 'other']) { mkdirSync(join(base, d), {recursive: true}); writeFileSync(join(base, d, 'f'), d.toUpperCase()); }
  const sub = base.slice('/workspace'.length);
  const env = {LEASE: '{{call.lent}}', P: '{{input.path}}'};
  const lend = {lease: true};
  const reader = await w.app({handlers: {
    read: sh('pappai --as "$LEASE" files read "$P"', {stdout: 'text', env}),
    write: sh('printf NEW | pappai --as "$LEASE" files write --append "$P"', {env}),
    put: sh('printf N | pappai --as "$LEASE" files write "$P"', {env}),
    late: sh('touch /tmp/started; while ! test -e /tmp/go; do sleep 0.05; done; pappai --as "$LEASE" files read "$P" 2>&1 || true', {stdout: 'text', env}),
    chain: sh('pappai --as "$LEASE" call "$T" x.read "{\\"path\\":\\"$P\\"}" --read "$P" 2>&1 || true', {stdout: 'text', env: {...env, T: '{{input.target}}'}}),
  }, features: {'x.read': method('read', lend), 'x.write': method('write', lend), 'x.put': method('put', lend), 'x.late': method('late', lend), 'x.chain': method('chain', lend)}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const key = (name: string, access: 'R' | 'RW') => ({origin: '~', key: 'workspace', path: `${sub}/${name}`, access});
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: true, lease: true}, {node: reader, methods: true}],
    files: {open: [], keys: {data: key('data', 'RW'), docs: key('docs', 'R'), other: key('other', 'RW')}}}).id;
  const lease = async (input: object = {}) => {
    const r = await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true, exec: true,
      files: {open: [{origin: lessor, key: 'data', action: 'open'}, {origin: lessor, key: 'docs', action: 'open'}]}, ...input});
    if (r.error) throw new Error(JSON.stringify(r.error));
    const c = w.open(holder);
    assert.equal((await c.req('as', {node: r.result.id})).result.id, lessor);
    const call = (name: string, path: string, given: object) => c.req('call', {node: reader, method: name, input: {path}, lease: given});
    return {...c, id: r.result.id as string, lend: call};
  };
  const key1 = (path: string, access = 'R') => ({files: {open: [], keys: {k: {path, access}}}});
  // Starts x.late and waits until its handler runs; go() lets it read.
  const flags = join(w.dir, 't', reader);
  const late = async (c: Awaited<ReturnType<typeof lease>>, path: string) => {
    const pending = c.lend('x.late', path, key1(path));
    for (let i = 0; i < 200 && !existsSync(join(flags, 'started')); i++) await sleep(25);
    return {pending, go: () => writeFileSync(join(flags, 'go'), '')};
  };
  return {...w, base, reader, holder, lessor, lease, key1, late};
}

test('a connection through a lease lends files within that lease for one call', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.lease();
  const f = `${w.base}/data/f`;
  assert.equal((await c.lend('x.read', f, w.key1(f))).result, 'DATA');
  // The form the CLI makes: the origin and key that files.access names through the lease.
  const src = (await c.req('files.access', {path: f})).result.sources[0];
  assert.equal((await c.lend('x.read', f, {files: {open: [], keys: {k: {origin: src.origin, key: src.key, path: f.slice(src.root.length), access: 'R'}}}})).result, 'DATA');
  const wr = await c.lend('x.write', f, w.key1(f, 'RW')); assert.deepEqual(wr.result, {}, JSON.stringify(wr));
  assert.equal((await c.lend('x.read', f, w.key1(f))).result, 'DATANEW');
  assert.deepEqual(w.ctx.leases.ofLessor(w.lessor).map(l => l.id), [c.id], 'the lent leases end with their calls');
});

test('a key defined by the lease itself can be lent', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.lease({files: {open: [], keys: {one: {path: `${w.base}/data`, access: 'R'}}}});
  const f = `${w.base}/data/f`;
  const src = (await c.req('files.access', {path: f})).result.sources[0];
  assert.equal(src.origin, c.id);
  assert.equal((await c.lend('x.read', f, {files: {open: [], keys: {k: {origin: src.origin, key: src.key, path: '/f', access: 'R'}}}})).result, 'DATA');
});

test('a lent lease cannot be wider than the lease', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.lease();
  for (const given of [w.key1(`${w.base}/docs/f`, 'RW'), w.key1(`${w.base}/other/f`), {files: {open: [], keys: {k: {origin: w.lessor, key: 'other', path: '/f', access: 'R'}}}}]) {
    const r = await c.lend('x.read', `${w.base}/docs/f`, given);
    assert.equal(r.error?.code, 'pappai.permission_denied', JSON.stringify([given, r]));
  }
  // Open rules name no path: they give what the lease has and nothing else.
  const all = {files: {open: [{action: 'open'}]}};
  assert.equal((await c.lend('x.read', `${w.base}/docs/f`, all)).result, 'DOCS');
  assert.ok((await c.lend('x.write', `${w.base}/docs/f`, all)).error);
  assert.ok((await c.lend('x.read', `${w.base}/other/f`, all)).error);
  assert.deepEqual(w.ctx.leases.ofLessor(w.lessor).map(l => l.id), [c.id]);
});

test('narrowing the lease narrows what it lent during the call', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.lease();
  const {pending, go} = await w.late(c, `${w.base}/data/f`);
  assert.deepEqual((await w.owner.call(c.id, '$.files.set', {files: {open: [{origin: w.lessor, key: 'docs', action: 'open'}]}})).error, undefined);
  go();
  const r = await pending;
  assert.doesNotMatch(JSON.stringify(r), /DATA/);
  assert.match(JSON.stringify(r), /pappai\./);
});

test('suspending or closing the lease ends the calls and leases it made', {skip: !linux}, async t => {
  for (const act of ['$.lifecycle.stop', '$.node.delete']) {
    const w = await world(); t.after(() => w.stopAll());
    const c = await w.lease();
    await w.late(c, `${w.base}/data/f`);
    const lent = w.ctx.leases.ofLessor(w.lessor).find(l => l.id !== c.id)!;
    assert.equal(lent.parentLease, c.id);
    const R = w.open(w.reader);
    assert.ok((await R.req('as', {node: lent.id})).result);
    await w.owner.call(c.id, act);
    assert.ok(R.conn.closed, `${act} closes connections through the lent lease`);
    assert.ok((await w.open(w.reader).req('as', {node: lent.id})).error, act);
    await sleep(100);
    assert.equal(w.ctx.leases.get(lent.id), undefined, `${act} ends the call and its lease`);
  }
});

test('no rpc or exec through a lease, and no lending through a lent lease without delegate', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.lease();
  const f = `${w.base}/data/f`;
  for (const extra of [{rpc: true}, {exec: true}, {rpc: [{node: w.reader, methods: true}]}]) {
    const r = await c.lend('x.read', f, {...w.key1(f), ...extra});
    assert.equal(r.error?.code, 'pappai.permission_denied');
    assert.equal(r.error.message, 'A connection through a lease lends only files');
  }
  // A lent lease that could call at all: one with rpc, given by the lessor itself.
  const own = await w.open(w.lessor).req('call', {node: w.reader, method: 'x.chain', input: {path: f, target: w.reader}, lease: {...w.key1(f), rpc: true}});
  assert.match(String(own.result), /A lease for one call lends files only when it has `delegate`/);
});

test('a lease for one call with delegate lends files within it, for calls inside of that call', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const f = `${w.base}/data/f`, docs = `${w.base}/docs/f`;
  const chain = (path: string, given: object) => w.open(w.lessor).req('call', {node: w.reader, method: 'x.chain', input: {path, target: w.reader}, lease: {rpc: true, delegate: 1, ...given}});
  assert.equal(JSON.parse((await chain(f, w.key1(f))).result), 'DATA');
  assert.equal(JSON.parse((await chain(f, {files: true})).result), 'DATA');
  // Only what the lease of the outer call gives, though the lessor has more.
  assert.match(String((await chain(f, w.key1(docs))).result), /No access to/);
  // A selector names the targets.
  assert.equal(JSON.parse((await chain(f, {files: true, delegate: w.reader})).result), 'DATA');
  for (const delegate of [w.holder, 0, false]) assert.match(String((await chain(f, {files: true, delegate})).result), /only when it has `delegate`/, String(delegate));
  assert.deepEqual(w.ctx.leases.ofLessor(w.lessor), [], 'nothing stays when the calls have ended');
});

test('a process of the lease lends paths of its own /tmp', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const lent = join(w.dir, 't', w.lessor);
  mkdirSync(lent, {recursive: true});
  writeFileSync(join(lent, 'given.txt'), 'GIVEN');
  const c = await w.lease({files: {open: [], keys: {g: {path: '/tmp/given.txt', access: 'R'}}}});
  const go = (script: string) => c.req('run', {rpc: true, argv: ['sh', '-c', script]});
  const read = (path: string) => `test "$(pappai call ${w.reader} x.read '{"path":"${path}"}' --read ${path})"`;
  assert.equal((await go(`printf MINE > /tmp/out.txt; ${read('/tmp/out.txt')} = '"MINE"'`)).result?.exitCode, 0);
  assert.equal((await go(`${read('/tmp/given.txt')} = '"GIVEN"'`)).result?.exitCode, 0, 'a path of the lessor\'s /tmp that the lease names');
  assert.notEqual((await go(`pappai call ${w.reader} x.write '{"path":"/tmp/given.txt"}' --write /tmp/given.txt`)).result?.exitCode, 0, 'the lease gives it read-only');
  assert.notEqual((await go(`ln -s /etc/passwd /tmp/link; pappai call ${w.reader} x.read '{"path":"/tmp/link"}' --read /tmp/link`)).result?.exitCode, 0, 'no links out');
  const runs = join(w.dir, 't', '.runs');
  assert.deepEqual(existsSync(runs) ? readdirSync(runs) : [], [], 'its /tmp goes away with the process');
});

test('exclusions of a /tmp key hold for what is lent from it', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const tmp = join(w.dir, 't', w.lessor);
  mkdirSync(join(tmp, 'd/secret'), {recursive: true});
  writeFileSync(join(tmp, 'd/ok'), 'OK'); writeFileSync(join(tmp, 'd/secret/s'), 'SECRET');
  const c = await w.lease({files: {open: [], keys: {d: {path: '/tmp/d', access: 'R', exclude: ['/secret']}}}});
  assert.equal((await c.lend('x.read', '/tmp/d/ok', w.key1('/tmp/d'))).result, 'OK');
  assert.ok((await c.lend('x.read', '/tmp/d/secret/s', w.key1('/tmp/d'))).error);
  assert.equal((await c.lend('x.read', '/tmp/d/secret/s', w.key1('/tmp/d/secret/s'))).error?.code, 'pappai.permission_denied');
});

test('the holder\'s own /tmp and the lessor\'s unnamed /tmp are never lent through a lease', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const path = join(w.dir, 'admin.sock');
  const server = await listenAdminSocket(path, w.ctx);
  t.after(() => server.close());
  mkdirSync(join(w.dir, 't', w.lessor), {recursive: true});
  writeFileSync(join(w.dir, 't', w.lessor, 'x.txt'), 'LESSOR');
  const c = await w.lease();
  // The holder's own process, with its own /tmp, enters the lease.
  const H = w.open(w.holder);
  const r = await H.req('run', {rpc: true, argv: ['sh', '-c', `printf HOLDER > /tmp/x.txt; pappai --as ${c.id} call ${w.reader} x.read '{"path":"/tmp/x.txt"}' --read /tmp/x.txt 2>/tmp/err; grep -q 'No access to /tmp/x.txt' /tmp/err`]});
  assert.equal(r.result?.exitCode, 0, JSON.stringify(r));
  assert.equal((await c.lend('x.read', '/tmp/x.txt', {files: true})).error?.code, 'pappai.permission_denied');
  const whole = await w.lease({files: true});
  assert.equal((await whole.lend('x.read', '/tmp/x.txt', w.key1('/tmp/x.txt'))).result, 'LESSOR', 'files: true lends the lessor\'s /tmp');
});

test('the controller creates nothing through a link that a process of the lease planted in its /tmp', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.lease();
  const target = join(w.dir, 'outside');
  mkdirSync(target);
  const given = (key: object) => JSON.stringify({files: {open: [], keys: {k: key}}});
  const call = (key: object) => `pappai call ${w.reader} x.read '{"path":"/tmp/d"}' --lease '${given(key)}' || true`;
  const r = await c.req('run', {rpc: true, argv: ['sh', '-c', `mkdir /tmp/d; ln -s ${target} /tmp/d/a; ln -s ${target}/file /tmp/f
    ${call({path: '/tmp/d', access: 'R', exclude: ['/a/pwned']})}
    ${call({path: '/tmp/d/a/new', access: 'RW'})}
    ${call({path: '/tmp/f', access: 'RW'})}`]});
  assert.equal(r.result?.exitCode, 0, JSON.stringify(r));
  assert.deepEqual(readdirSync(target), []);
  // Missing exclusions in real directories are still created and hidden.
  const f = `mkdir -p /tmp/e; printf OK > /tmp/e/ok; test "$(pappai call ${w.reader} x.read '{"path":"/tmp/e/ok"}' --lease '${given({path: '/tmp/e', access: 'R', exclude: ['/x/y']})}')" = '"OK"' && test -d /tmp/e/x/y`;
  assert.equal((await c.req('run', {rpc: true, argv: ['sh', '-c', f]})).result?.exitCode, 0);
});

test('--read keeps a key of the same name given in --lease; --lease reads @FILE', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.lease();
  const lease = JSON.stringify({files: {open: [], keys: {cli0: {path: `${w.base}/data/f`, access: 'R'}}}});
  const script = `printf '%s' '${lease}' > /tmp/lease; printf X > /tmp/x; pappai call ${w.reader} x.read '{"path":"${w.base}/data/f"}' --lease @/tmp/lease --read /tmp/x | grep -q DATA`;
  assert.equal((await c.req('run', {rpc: true, argv: ['sh', '-c', script]})).result?.exitCode, 0);
});

test('a starting controller removes the /tmp directories of processes that a killed one left', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const runs = join(w.ctx.config!.paths.tmp, '.runs');
  mkdirSync(join(runs, 'left'), {recursive: true}); writeFileSync(join(runs, 'left/f'), 'x');
  await w.ctx.tmp.sweep();
  assert.deepEqual(readdirSync(runs), []);
});

test('files write replaces a single file that is lent or opened on its own', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const f = `${w.base}/data/f`;
  const given = {files: {open: [], keys: {k: {origin: '..', key: 'data', path: '/f', access: 'RW'}}}};
  const put = await w.open(w.lessor).req('call', {node: w.reader, method: 'x.put', input: {path: f}, lease: given});
  assert.deepEqual(put.result, {}, JSON.stringify(put));
  assert.equal(readFileSync(f, 'utf8'), 'N');
  // Alone in a directory the node has no key for, in one it may only read, and lent from /tmp.
  const sub = w.base.slice('/workspace'.length);
  const key = (path: string, access: 'R' | 'RW') => ({origin: '~', key: 'workspace', path: sub + path, access});
  const node = w.ctx.tree.create('~', 'user', {name: 'n', account: 'a3', permissions: [], files: {open: [], keys: {one: key('/data/f', 'RW'), dir: key('/docs', 'R'), two: key('/docs/f', 'RW')}}}).id;
  const n = w.open(node);
  for (const path of [f, `${w.base}/docs/f`]) {
    const r = await n.req('files.write', {path, mode: 'replace', content: 'LONGER THAN BEFORE'});
    assert.ok(r.result, JSON.stringify(r));
    assert.ok((await n.req('files.write', {path, mode: 'replace', content: 'S'})).result);
    assert.equal(readFileSync(path, 'utf8'), 'S');
    assert.ok((await n.req('files.write', {path, mode: 'replace', content: 'A', atomic: true})).error, 'atomic: true is a promise');
    assert.equal(readFileSync(path, 'utf8'), 'S');
  }
  const c = await w.lease();
  const tmp = await c.req('run', {rpc: true, argv: ['sh', '-c', `printf OLD > /tmp/o; pappai call ${w.reader} x.put '{"path":"/tmp/o"}' --write /tmp/o; test "$(cat /tmp/o)" = N`]});
  assert.equal(tmp.result?.exitCode, 0);
  assert.deepEqual(readdirSync(join(w.base, 'docs')), ['f']);
});
