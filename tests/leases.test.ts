import assert from 'node:assert/strict';
import test from 'node:test';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const events = (c: {out: any[]}, name: string) => c.out.filter(m => m.method === '$.event' && m.params.name === name).map(m => m.params.data);

// A lessor APP that may lend to `holder`, a holder USER that may lend onwards, and an unrelated user.
function leaseWorld() {
  const w = appWorld();
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: [{node: '~/**', lease: true}]}).id;
  const third = w.ctx.tree.create('~', 'user', {name: 'third', account: 'a2', permissions: []}).id;
  const stranger = w.ctx.tree.create('~', 'user', {name: 's', account: 'a3', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'app', {name: 'L', permissions: [{node: holder, lease: true}, {node: '~/**', methods: 'x.*'}]}).id;
  const newLease = (by: ReturnType<typeof w.open>, input: object) => by.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], ...input});
  const startLessor = async () => {
    await w.owner.call(lessor, '$.app.configure', {manifest: {handlers: {}, features: {}}});
    await w.owner.call(lessor, '$.lifecycle.start');
  };
  return {...w, holder, third, stranger, lessor, newLease, startLessor};
}

test('leases are created on the lessor\'s + by the lessor or an administrator, within the lend permit', async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const H = w.open(w.holder);
  const byOwner = await w.newLease(w.owner, {rpc: true});
  const lease = byOwner.result.id;
  assert.ok(lease);
  assert.equal((await w.owner.call(lease, '$.permissions.get')).result.permissions, null);
  assert.deepEqual(events(H, 'pappai.lease.added'), [{lease}]);
  const L = w.open(w.lessor);
  const own = await w.newLease(L, {rpc: [{node: '.', methods: 'x.*'}], files: true});
  assert.ok(own.result?.id, JSON.stringify(own));
  assert.deepEqual((await w.owner.call(own.result.id, '$.files.get')).result.files, {open: [{action: 'open'}]});
  assert.equal((await w.newLease(L, {to: [w.stranger]})).error.code, 'pappai.permission_denied', 'no lend permit for the stranger');
  assert.equal((await w.newLease(w.open(w.stranger), {})).error.code, 'pappai.permission_denied', 'not the lessor, no right on +');
  const info = (await H.call(lease, '$.lease.get')).result;
  assert.deepEqual({to: info.to, createdBy: info.createdBy, exec: info.exec, delegate: info.delegate, expires: info.expires, bind: info.bind},
    {to: [w.holder], createdBy: '~', exec: null, delegate: false, expires: null, bind: null});
  assert.equal((await L.call(own.result.id, '$.lease.get')).result.createdBy, w.lessor);
  assert.equal((await w.open(w.stranger).call(lease, '$.lease.get')).error.code, 'pappai.permission_denied');
});

test('holders add holders when delegation allows; nobody removes one', async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const H = w.open(w.holder);
  const closed = (await w.newLease(w.owner, {})).result.id;
  assert.equal((await H.call(closed, '$.lease.holders.add', {node: w.third})).error.code, 'pappai.permission_denied');
  const open = (await w.newLease(w.owner, {delegate: true})).result.id;
  assert.deepEqual((await H.call(open, '$.lease.holders.add', {node: w.third})).result, {});
  assert.deepEqual((await H.call(open, '$.lease.get')).result.to, [w.holder, w.third]);
  assert.equal((await w.open(w.third).call(open, '$.lease.holders.add', {node: w.stranger})).error.code, 'pappai.permission_denied', 'third has no lend permit');
  assert.equal((await w.owner.call(open, '$.lease.set', {to: [w.holder]})).error.code, 'pappai.invalid_input');
  const depth = (await w.newLease(w.owner, {delegate: 0})).result.id;
  assert.equal((await H.call(depth, '$.lease.holders.add', {node: w.third})).error.code, 'pappai.permission_denied', 'depth 0 adds nobody');
});

test('leases are not cloned and are visible to the lessor, holders and administrators', async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const lease = (await w.newLease(w.owner, {})).result.id;
  const copy = (await w.owner.call('~/+', '$.new.clone', {node: w.lessor})).result.id;
  assert.deepEqual(w.ctx.tree.snapshot().children.get(copy), []);
  const sees = async (node: string) => (await w.open(node).req('discover', {})).result.nodes.some((n: any) => n.id === lease);
  assert.ok(await sees(w.lessor));
  assert.ok(await sees(w.holder));
  assert.ok(!(await sees(w.stranger)));
  assert.ok((await w.owner.req('discover', {})).result.nodes.some((n: any) => n.id === lease));
});

test('acting through a lease: the lessor\'s rights narrowed by rpc, call metadata', {skip: !linux}, async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const target = await w.app({handlers: {who: sh('cat', {stdout: 'json', stdin: {$json: {$: 'call'}}})}, features: {'x.who': method('who'), 'y.other': method('who')}});
  await w.startLessor();
  const lease = (await w.newLease(w.owner, {rpc: [{node: target, methods: true}]})).result.id;
  const wide = (await w.newLease(w.owner, {rpc: true})).result.id;
  const H = w.open(w.holder);
  assert.equal((await H.call(target, 'x.who')).error.code, 'pappai.permission_denied', 'the holder itself has no right');
  assert.equal((await H.req('as', {node: lease})).result.id, w.lessor);
  const meta = (await H.call(target, 'x.who')).result;
  assert.deepEqual({from: meta.from, lease: meta.lease, holder: meta.holder, createdBy: meta.createdBy, lent: meta.lent}, {from: w.lessor, lease, holder: w.holder, createdBy: '~', lent: null});
  assert.equal((await H.call(target, 'y.other')).error.code, 'pappai.permission_denied', 'the lessor has no right on y.*');
  assert.equal((await H.req('as', {node: wide})).error.code, 'pappai.permission_denied', 'no second switch through a lease');
  const W = w.open(w.holder);
  await W.req('as', {node: wide});
  assert.equal((await W.call(target, 'y.other')).error.code, 'pappai.permission_denied', 'rpc: true is not wider than the lessor');
  assert.equal((await w.open(w.stranger).req('as', {node: lease})).error.code, 'pappai.permission_denied');
});

test('limits of a lease: no leases, holders or own operations through it; secrets need an explicit rule', async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  w.ctx.tree.setPermissions(w.lessor, null);
  await w.startLessor();
  const wide = (await w.newLease(w.owner, {rpc: true, delegate: true})).result.id;
  const secrets = (await w.newLease(w.owner, {rpc: [{node: '.', methods: '$.secrets.*'}]})).result.id;
  const H = w.open(w.holder);
  await H.req('as', {node: wide});
  assert.equal((await w.newLease(H, {})).error.code, 'pappai.permission_denied');
  assert.equal((await H.call(wide, '$.lease.holders.add', {node: w.third})).error.code, 'pappai.permission_denied');
  assert.equal((await H.req('fail', {reason: 'x'})).error?.code ?? 'none', 'pappai.not_found');
  assert.equal((await H.call(w.lessor, '$.secrets.list')).error.code, 'pappai.permission_denied');
  const S = w.open(w.holder);
  await S.req('as', {node: secrets});
  assert.deepEqual((await S.call(w.lessor, '$.secrets.list')).result, {secrets: []});
  assert.equal((await w.newLease(w.owner, {bind: 'process'})).error.code, 'pappai.invalid_input');
});

test('lifecycle: suspend, lessor stop, revoke and expiry', {skip: !linux}, async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const target = await w.app({handlers: {ok: sh('true')}, features: {'x.ok': method('ok')}});
  w.ctx.tree.setPermissions(w.lessor, [{node: w.holder, lease: true}, {node: target, methods: true}]);
  await w.owner.call(w.lessor, '$.app.configure', {manifest: {handlers: {}, features: {}}});
  await w.owner.call(w.lessor, '$.lifecycle.start');
  const lease = (await w.newLease(w.owner, {rpc: true})).result.id;
  const H = w.open(w.holder);
  const T = w.open(w.holder);
  await T.req('as', {node: lease});
  assert.ok((await T.call(target, '$.node.get')).result);
  await w.owner.call(lease, '$.lifecycle.stop');
  assert.ok(T.conn.closed, 'suspending closes connections through the lease');
  const U = w.open(w.holder);
  assert.equal((await U.req('as', {node: lease})).error.code, 'pappai.lease_suspended');
  await w.owner.call(lease, '$.lifecycle.start');
  assert.equal((await U.req('as', {node: lease})).result.id, w.lessor);
  assert.deepEqual((await U.call(target, 'x.ok')).result, {});
  await w.owner.call(w.lessor, '$.lifecycle.stop');
  assert.ok(U.conn.closed);
  assert.deepEqual(events(H, 'pappai.lease.suspended').map(d => d.reason), ['suspended', 'lessorStopped']);
  await w.owner.call(w.lessor, '$.lifecycle.start');
  assert.equal(events(H, 'pappai.lease.resumed').length, 2);
  const bound = (await w.newLease(w.owner, {bind: 'app'})).result.id;
  await w.owner.call(w.lessor, '$.lifecycle.stop');
  assert.equal(w.ctx.tree.get(bound), undefined, 'bind: app ends with the lessor');
  await w.owner.call(w.lessor, '$.lifecycle.start');
  const V = w.open(w.holder);
  await V.req('as', {node: lease});
  assert.deepEqual((await H.call(lease, '$.node.delete')).result, {}, 'a holder may close the lease');
  assert.ok(V.conn.closed);
  assert.equal((await w.open(w.holder).req('as', {node: lease})).error.code, 'pappai.not_found');
  const soon = (await w.newLease(w.owner, {expires: new Date(Date.now() + 1000).toISOString()})).result.id;
  await sleep(2500);
  assert.equal(w.ctx.tree.get(soon), undefined);
  assert.deepEqual(events(H, 'pappai.lease.revoked').map(d => d.reason).sort(), ['expired', 'lessorStopped', 'revoked']);
});

test('narrowing exec through $.lease.set; holders may only move expiry earlier', async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const later = new Date(Date.now() + 3600_000).toISOString();
  const lease = (await w.newLease(w.owner, {files: true, exec: true, expires: later})).result.id;
  const H = w.open(w.holder);
  assert.equal((await H.call(lease, '$.lease.set', {expires: new Date(Date.now() + 7200_000).toISOString()})).error.code, 'pappai.permission_denied');
  assert.deepEqual((await H.call(lease, '$.lease.set', {expires: new Date(Date.now() + 1800_000).toISOString()})).result, {});
  assert.equal((await H.call(lease, '$.lease.set', {exec: false})).error.code, 'pappai.permission_denied');
  const closedKinds: string[] = [];
  w.ctx.leases!.register(lease, 'process', () => closedKinds.push('process'));
  await w.owner.call(lease, '$.lease.set', {exec: true});
  assert.deepEqual(closedKinds, []);
  await w.owner.call(lease, '$.lease.set', {exec: {network: false}});
  assert.deepEqual(closedKinds, ['process']);
  assert.equal((await w.newLease(w.owner, {exec: true})).error.code, 'pappai.invalid_input', 'exec requires files');
});

test('a holder calls the lessor through its lease without a rule of the lessor on itself', {skip: !linux}, async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const app = await w.app({handlers: {who: sh('cat', {stdout: 'json', stdin: {$json: {$: 'call'}}})}, features: {'x.who': method('who')}}, {permissions: []});
  const make = async (rpc: unknown) => (await w.owner.call(`${app}/+`, '$.new.lease', {name: 'l', to: [w.holder], rpc})).result?.id;
  w.ctx.tree.setPermissions(app, [{node: w.holder, lease: true}]);
  const lease = await make([{node: '.', methods: 'x.**'}]);
  const H = w.open(w.holder);
  await H.req('as', {node: lease});
  const meta = (await H.call(app, 'x.who')).result;
  assert.deepEqual([meta?.from, meta?.lease], [app, lease]);
  const N = w.open(w.holder);
  await N.req('as', {node: await make([])});
  assert.equal((await N.call(app, 'x.who')).error?.code, 'pappai.permission_denied');
});

test('a lessor checks the permissions of its own leases without a permit', async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const lease = (await w.newLease(w.owner, {rpc: [{node: '.', methods: 'x.**'}]})).result.id;
  const foreign = (await w.owner.call(`${w.holder}/+`, '$.new.lease', {name: 'f', to: [w.holder]})).result.id;
  const L = w.open(w.lessor);
  const check = (as: string, name = 'x.ping') => L.req('checkPermissions', {action: {type: 'call', node: w.lessor, method: name}, as});
  assert.deepEqual((await check(lease)).result, {allowed: true});
  assert.deepEqual((await check(lease, 'y.ping')).result, {allowed: false});
  assert.equal((await check(foreign)).error?.message, 'Not allowed to check permissions of this node');
  assert.equal((await w.open(w.stranger).req('checkPermissions', {action: {type: 'network'}, as: lease})).error?.code, 'pappai.permission_denied');
});

test('a holder tags its connection to a lease', {skip: !linux}, async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  const target = await w.app({handlers: {who: sh('cat', {stdout: 'json', stdin: {$json: {$: 'call'}}})}, features: {'x.who': method('who')}});
  await w.startLessor();
  const lease = (await w.newLease(w.owner, {rpc: true, files: true, exec: true})).result.id;
  const H = w.open(w.holder);
  assert.deepEqual((await H.req('as', {node: lease, tag: {session: 's1'}})).result.tag, {session: 's1'});
  assert.deepEqual((await H.req('me', {})).result.tag, {session: 's1'});
  assert.deepEqual((await H.call(target, 'x.who')).result.tag, {session: 's1'});
  const P = w.open(w.holder);
  assert.ok(!('tag' in (await P.req('as', {node: lease})).result));
  assert.equal((await P.call(target, 'x.who')).result.tag, null);
});

test('a tag is a small flat object and applies only to a lease', async t => {
  const w = leaseWorld(); t.after(() => w.stopAll());
  await w.startLessor();
  const lease = (await w.newLease(w.owner, {rpc: true})).result.id;
  const many = Object.fromEntries(Array.from({length: 9}, (_, i) => [`k${i}`, 'v']));
  for (const tag of [many, {Session: 'x'}, {s: 'x'.repeat(300)}, {s: 'я'.repeat(129)}, {s: 1}, {s: 'a\0'}, 's', [], null, {}]) {
    const r = await w.open(w.holder).req('as', {node: lease, tag});
    assert.equal(r.error?.code, 'pappai.invalid_input', JSON.stringify(tag));
    assert.equal(r.error.data.path, '/tag');
  }
  const r = await w.open('~', true).req('as', {node: w.holder, tag: {s: 'x'}});
  assert.equal(r.error?.message, 'A tag applies to a lease');
});
