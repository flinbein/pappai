import assert from 'node:assert/strict';
import test from 'node:test';
import { appWorld, method, sh } from './apps-helpers.ts';
import { AppsRuntime } from '../src/apps.ts';
import { createContext } from '../src/context.ts';
import { builtinOps } from '../src/ops.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

// A persistent handler: answers calls on fd 3, remembers the last event, exits on x.die.
const SERVER = String.raw`
import json, os, socket, time
s = socket.socket(fileno=3)
f = s.makefile('rwb', buffering=0)
last = None
token = os.urandom(8).hex()
def send(m): f.write((json.dumps(m) + '\n').encode())
for line in f:
    m = json.loads(line)
    method = m.get('method')
    if method == '$.event':
        last = m['params']
        continue
    if method == '$.cancel':
        continue
    if method == 'x.die':
        os._exit(3)
    if method == 'x.slow':
        time.sleep(0.3)
    if method == 'x.last':
        send({'id': m['id'], 'result': last or {}})
        continue
    if method == 'x.bad':
        send({'id': m['id'], 'error': {'code': 'x.nope', 'message': 'no'}})
        continue
    send({'id': m['id'], 'result': {'echo': m['params']['input'], 'method': method, 'pid': token}})
`;

const persistent = (extra: object = {}) => ({run: {command: '/usr/bin/python3', args: ['-c', SERVER]}, persistent: true, ...extra});

test('a persistent handler answers calls on its channel', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({
    handlers: {srv: persistent()},
    features: {'x.echo': method('srv'), 'x.slow': method('srv'), 'x.bad': method('srv'), 'x.die': method('srv')},
  });
  const r = (await w.owner.call(id, 'x.echo', {a: 1})).result;
  assert.deepEqual([r.echo, r.method], [{a: 1}, 'x.echo']);
  const r2 = (await w.owner.call(id, 'x.echo', {a: 2})).result;
  assert.equal(r2.pid, r.pid, 'the same process serves later calls');
  const t0 = Date.now();
  const all = await Promise.all([1, 2, 3].map(() => w.owner.call(id, 'x.slow')));
  assert.ok(all.every(x => x.result));
  assert.deepEqual((await w.owner.call(id, 'x.bad')).error, {code: 'x.nope', message: 'no'});
  assert.equal((await w.owner.call(id, 'x.die')).error.code, 'pappai.failed');
  const r3 = (await w.owner.call(id, 'x.echo', {a: 3})).result;
  assert.notEqual(r3.pid, r.pid, 'a later call wakes a new process');
  void t0;
});

test('autorun and events to handlers', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const source = await w.app({handlers: {}, features: {'src.happened': {type: 'event', description: 'It happened.', schema: {data: {type: 'object', required: ['n']}}}}});
  const id = await w.app({
    handlers: {
      srv: persistent({autorun: true, subscriptions: {s: {node: source, events: 'src.*'}}}),
      once: {...sh('echo "{{event.name}} {{event.data.n}}" > /tmp/seen'), subscriptions: {e: {node: source, events: 'src.happened'}}},
      peek: sh('cat /tmp/seen', {stdout: 'text'}),
    },
    features: {'x.last': method('srv'), 'x.peek': method('peek')},
  }, {permissions: [{node: true, events: true, methods: true}]});
  const pub = w.open(source);
  assert.equal((await pub.req('publish', {event: 'src.happened', data: {}})).error.code, 'pappai.invalid_input');
  assert.equal((await pub.req('publish', {event: 'src.unknown', data: {n: 1}})).error.code, 'pappai.invalid_input');
  assert.deepEqual((await pub.req('publish', {event: 'src.happened', data: {n: 7}})).result, {});
  await new Promise(r => setTimeout(r, 1500));
  const last = (await w.owner.call(id, 'x.last')).result;
  assert.equal(last.name, 'src.happened');
  assert.deepEqual(last.data, {n: 7});
  assert.equal((await w.owner.call(id, 'x.peek')).result.trim(), 'src.happened 7');
});

test('a schema in a handler subscription filters by the data of the event', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const source = await w.app({handlers: {}, features: {'msg.new': {type: 'event', description: 'A message.'}}});
  const five = {'msg.new': {type: 'object', properties: {chat: {const: 5}}, required: ['chat']}};
  const id = await w.app({
    handlers: {
      srv: persistent({subscriptions: {s: {node: source, events: five}}}),
      once: {...sh('echo "{{event.data.chat}}" >> /tmp/chats'), subscriptions: {e: {node: source, events: five}}},
      peek: sh('cat /tmp/chats', {stdout: 'text'}),
    },
    features: {'x.last': method('srv'), 'x.peek': method('peek')},
  }, {permissions: [{node: true, events: true, methods: true}]});
  const pub = w.open(source);
  for (const chat of [5, 4]) assert.deepEqual((await pub.req('publish', {event: 'msg.new', data: {chat}})).result, {});
  await new Promise(r => setTimeout(r, 1500));
  assert.deepEqual((await w.owner.call(id, 'x.last')).result.data, {chat: 5});
  assert.equal((await w.owner.call(id, 'x.peek')).result.trim(), '5');
});

test('update changes the contract until restart', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({handlers: {main: sh(`pappai update '{"features": {"x.extra": {"type": "method", "handler": "main", "description": "Added at run time."}}}'`)}, features: {'x.go': method('main')}});
  await w.owner.call(id, 'x.go');
  assert.ok('x.extra' in (await w.owner.req('help', {node: id, features: true})).result);
  const seen = w.owner.out.length;
  await w.owner.req('subscriptions.add', {subscriptions: [{id: 'c', node: id, events: '$.app.contract.changed'}]});
  await w.owner.call(id, '$.lifecycle.stop');
  // Dropping the run-time layer changes the contract, and watchers learn it.
  assert.ok(w.owner.out.slice(seen).some(m => m.method === '$.event' && m.params.name === '$.app.contract.changed'));
  await w.owner.call(id, '$.lifecycle.start');
  assert.ok(!('x.extra' in (await w.owner.req('help', {node: id, features: true})).result));
});

test('a new controller drops the features added by update, as it lost their handlers', async (t) => {
  const w = appWorld();
  const id = await w.app({handlers: {main: sh('true')}, features: {'x.go': method('main')}});
  const configured = w.ctx.tree.app(id).contract;
  w.ctx.tree.setContract(id, {...configured, 'x.extra': {type: 'method', description: 'Added at run time.'}});
  const ctx2 = createContext(w.ctx.db, {config: w.ctx.config});
  ctx2.apps = new AppsRuntime(ctx2, builtinOps);
  t.after(() => { ctx2.leases.close(); w.stopAll(); });
  assert.deepEqual(ctx2.tree.app(id).contract, configured);
  assert.equal(ctx2.apps.status(id).status, 'running');
});

test('an answer that is too long fails its own call only', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  // Two calls wait; the long answer comes in many pieces, between their short ones.
  const code = String.raw`
import json, socket
s = socket.socket(fileno=3)
f = s.makefile('rwb', buffering=0)
def out(b):
    while b: b = b[f.write(b):]
waiting = []
n = 0
for line in f:
    m = json.loads(line)
    n += 1
    if m.get('method') == 'x.count':
        out((json.dumps({'id': m['id'], 'result': n}) + '\n').encode())
        continue
    if m.get('method') not in ('x.long', 'x.short', 'x.lost'): continue
    waiting.append(m)
    if len(waiting) < 2: continue
    for m in waiting:
        if m['method'] == 'x.long': out(('{"id": "%s", "result": "' % m['id']).encode() + b'a' * (17 * 2**20) + b'"}\n')
        if m['method'] == 'x.lost': out(b'{"result": "' + b'a' * (17 * 2**20) + ('", "id": "%s"}\n' % m['id']).encode())
    for m in waiting:
        if m['method'] == 'x.short': out((json.dumps({'id': m['id'], 'result': 'fine'}) + '\n').encode())
    waiting = []
`;
  const id = await w.app({handlers: {srv: {run: {command: '/usr/bin/python3', args: ['-c', code]}, persistent: true}},
    features: {'x.long': method('srv'), 'x.short': method('srv'), 'x.lost': method('srv'), 'x.count': method('srv')}});
  const [long, short] = await Promise.all([w.owner.call(id, 'x.long'), w.owner.call(id, 'x.short')]);
  assert.equal(long.error?.code, 'pappai.invalid_result');
  assert.match(long.error.message, /16 MiB/);
  assert.equal(short.result, 'fine');
  assert.equal((await w.owner.call(id, 'x.count')).result, 3, 'the same process goes on');
  // The caller has gone before the answer came.
  const gone = w.owner.req('call', {node: id, method: 'x.long', input: {}, timeoutMs: 300});
  assert.equal((await gone).error?.code, 'pappai.timeout');
  assert.equal((await w.owner.call(id, 'x.short')).result, 'fine');
  // Without the ID at its start nobody knows whose answer it is: the process is taken for a broken one.
  const [lost, other] = await Promise.all([w.owner.call(id, 'x.lost'), w.owner.call(id, 'x.short')]);
  assert.deepEqual([lost.error?.code, other.error?.code], ['pappai.failed', 'pappai.failed']);
});
