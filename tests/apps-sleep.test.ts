// A handler's own subscriptions (handler.subscriptions.*) and handler.sleep.
import assert from 'node:assert/strict';
import test from 'node:test';
import { appWorld, method, sh } from './apps-helpers.ts';

const skip = process.env.PAPPAI_TEST_BWRAP !== '1';

// x.do runs operations on the channel; x.sleep goes to sleep, works on and answers; every event is published as `seen`.
const SERVER = String.raw`
import json, os, socket, subprocess, sys, time
s = socket.socket(fileno=3)
f = s.makefile('rwb', buffering=0)
me = os.urandom(6).hex()
later, n, count = [], 0, 0
every = int(sys.argv[1]) if len(sys.argv) > 1 else 0
def send(m): f.write((json.dumps(m) + '\n').encode())
def op(method, params):
    global n
    n += 1
    send({'id': 'o%d' % n, 'method': method, 'params': params})
    while True:
        line = f.readline()
        if not line: os._exit(9)
        m = json.loads(line)
        if m.get('id') == 'o%d' % n and 'method' not in m: return m.get('result', m.get('error'))
        later.append(m)
def handle(m):
    global count
    method = m.get('method')
    if method == '$.event':
        count += 1
        p = m['params']
        op('publish', {'event': 'seen', 'data': {'me': me, 'data': p['data'], 'ids': p['subscriptionIds']}})
        if every and count == every:
            op('handler.sleep', {})
            while later: handle(later.pop(0))
            os._exit(0)
    elif method == 'x.do':
        i = m['params']['input']
        r = [op(*o) for o in i.get('ops', [])]
        if 'cli' in i: r.append(subprocess.run(['pappai', *i['cli']], capture_output=True, text=True).stdout)
        send({'id': m['id'], 'result': {'me': me, 'r': r}})
        if i.get('exit'): os._exit(0)
    elif method == 'x.sleep':
        i = m['params']['input']
        r = [op('handler.sleep', i.get('sleep', {}))]
        time.sleep(i.get('work', 0))
        r += [op(*o) for o in i.get('ops', [])]
        send({'id': m['id'], 'result': {'me': me, 'r': r}})
        while later: handle(later.pop(0))
        os._exit(0)
op('publish', {'event': 'up', 'data': {'me': me}})
while True:
    while later: handle(later.pop(0))
    line = f.readline()
    if not line: break
    handle(json.loads(line))
`;
const main = (extra: object = {}, args: string[] = []) => ({run: {command: '/usr/bin/python3', args: ['-c', SERVER, ...args]}, persistent: true, ...extra});
const event = {type: 'event', description: 'A test event.'};
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

async function world(t: any, handler: object, features: object = {}, handlers: object = {}) {
  const w = appWorld();
  t.after(() => w.stopAll());
  const source = await w.app({handlers: {h: sh('echo \'"pong"\'', {stdout: 'json'})}, features: {'msg.new': event, 'x.ping': method('h')}});
  const id = await w.app({handlers: {main: handler, ...handlers}, features: {'x.do': method(), 'x.sleep': method(), seen: event, up: event, ...features}},
    {permissions: [{node: true, events: true, methods: true}]});
  await w.owner.req('subscriptions.add', {subscriptions: [{id: 'watch', node: id, events: ['seen', 'up']}]});
  const pub = w.open(source);
  const events = (name: string) => w.owner.out.filter(m => m.method === '$.event' && m.params.name === name).map(m => m.params.data);
  const until = async (ok: () => boolean, ms = 8000) => { for (let i = 0; i < ms / 20 && !ok(); i++) await pause(20); assert.ok(ok(), 'waited too long'); };
  const send = (data: object) => pub.req('publish', {event: 'msg.new', data});
  const act = async (input: object, name = 'x.do') => { const r = await w.owner.call(id, name, input); assert.ok(r.result, JSON.stringify(r.error)); return r.result; };
  return {...w, source, id, events, until, send, act};
}
const chat = (n: number) => ({'msg.new': {type: 'object', properties: {chat: {const: n}}, required: ['chat']}});

test('a subscription a handler adds for itself wakes it after its process ended', {skip}, async t => {
  const w = await world(t, main({subscriptions: {fixed: {node: '~', events: 'nothing'}}}));
  const first = await w.act({exit: true, ops: [['handler.subscriptions.add', {subscriptions: [{id: 'five', node: w.source, events: chat(5)}]}], ['handler.subscriptions.get', {}]]});
  assert.deepEqual(first.r, [{}, {subscriptions: [{id: 'five', node: w.source, events: chat(5)}]}]);
  await pause(300);
  await w.send({chat: 4});
  await w.send({chat: 5});
  await w.until(() => w.events('seen').length > 0);
  const [seen] = w.events('seen');
  assert.deepEqual([seen.data, seen.ids], [{chat: 5}, ['five']]);
  assert.notEqual(seen.me, first.me);
  const clash = await w.act({ops: [['handler.subscriptions.add', {subscriptions: [{id: 'fixed'}]}], ['handler.subscriptions.add', {subscriptions: [{id: 'five'}]}],
    ['handler.subscriptions.set', {subscriptions: [{id: 'x', events: {a: {type: 'nope'}}}]}],
    ['handler.subscriptions.set', {subscriptions: [{id: 'six', node: w.source, events: chat(6)}]}], ['handler.subscriptions.delete', {ids: ['six']}], ['handler.subscriptions.get', {}]]});
  assert.deepEqual(clash.r.map((r: any) => r.code ?? r), ['pappai.invalid_input', 'pappai.invalid_input', 'pappai.invalid_input', {}, {}, {subscriptions: []}]);
  await w.act({ops: [['handler.subscriptions.add', {subscriptions: [{id: 'five', node: w.source}]}]]});
  await w.owner.call(w.id, '$.lifecycle.restart');
  assert.deepEqual((await w.act({ops: [['handler.subscriptions.get', {}]]})).r, [{subscriptions: []}]);
});

test('a per-call handler subscribes itself with the CLI', {skip}, async t => {
  const script = 'case "$1" in "") pappai publish seen "{\\"data\\": $2}";; *) pappai handler subscriptions add "$1" && pappai handler subscriptions get;; esac';
  const once = {run: {command: '/bin/sh', args: ['-c', script, 'sh', {$: 'input.subs', default: ''}, {$json: {$: 'event.data', default: null}}], stdout: 'text'}};
  const w = await world(t, main(), {'x.once': method('once')}, {once});
  const r = await w.owner.call(w.id, 'x.once', {subs: JSON.stringify([{id: 'c', node: w.source, events: chat(5)}])});
  assert.match(r.result ?? JSON.stringify(r.error), /"id": ?"c"/);
  await w.send({chat: 4});
  await w.send({chat: 5});
  await w.until(() => w.events('seen').length > 0);
  assert.deepEqual(w.events('seen'), [{data: {chat: 5}}]);
});

test('a handler that sleeps works on, and what is new waits for the next process', {skip}, async t => {
  const w = await world(t, main());
  await w.act({ops: [['handler.subscriptions.add', {subscriptions: [{id: 's', node: w.source}]}], ['subscriptions.add', {subscriptions: [{id: 'conn', node: w.source}]}]]});
  const sleeping = w.act({work: 1, ops: [['handler.sleep', {}], ['call', {node: w.source, method: 'x.ping'}], ['publish', {event: 'seen', data: {late: true}}]]}, 'x.sleep');
  await pause(400);
  await w.send({n: 1});
  const next = w.act({});
  await w.send({n: 2});
  const old = await sleeping;
  assert.equal(old.r[1].code, 'pappai.invalid_input');
  assert.deepEqual([old.r[0], old.r[2], old.r[3]], [{}, 'pong', {}]);
  const fresh = await next;
  assert.notEqual(fresh.me, old.me);
  await w.until(() => w.events('seen').length === 3);
  assert.deepEqual(w.events('seen').map(e => [e.data ?? 'late', e.me, e.ids]), [['late', undefined, undefined], [{n: 1}, fresh.me, ['s']], [{n: 2}, fresh.me, ['s']]]);
});

test('no event is lost or repeated by a handler that often sleeps', {skip}, async t => {
  const w = await world(t, main({}, ['7']));
  await w.act({ops: [['handler.subscriptions.add', {subscriptions: [{id: 's', node: w.source}]}]]});
  for (let n = 0; n < 150; n++) { void w.send({n}); await pause(n % 10 ? 2 : 40); }
  await w.until(() => w.events('seen').length >= 150, 15000);
  await pause(200);
  assert.deepEqual(w.events('seen').map(e => e.data.n), Array.from({length: 150}, (_, n) => n));
  assert.ok(new Set(w.events('seen').map(e => e.me)).size > 3);
});

test('restart starts the next process at once; without it nothing starts', {skip}, async t => {
  const w = await world(t, main());
  await w.act({}, 'x.sleep');
  await pause(700);
  assert.equal(w.events('up').length, 1);
  await w.act({sleep: {restart: true}}, 'x.sleep');
  await w.until(() => w.events('up').length === 3);
});

test('a process that does not end after handler.sleep is stopped', {skip}, async t => {
  const w = await world(t, main());
  const hung = w.owner.call(w.id, 'x.sleep', {sleep: {timeoutMs: 500}, work: 60});
  await pause(300);
  const next = await w.act({});
  assert.ok(next.me);
  assert.equal((await hung).error.code, 'pappai.failed');
  assert.equal((await w.owner.call(w.id, '$.lifecycle.get')).result.status, 'running');
});

test('stopping the APP ends a sleeping process and what waits for the next one', {skip}, async t => {
  const w = await world(t, main(), {'x.quick': method('main', {timeoutMs: 300})});
  const old = w.owner.call(w.id, 'x.sleep', {work: 60});
  await pause(400);
  assert.equal((await w.owner.call(w.id, 'x.quick')).error.code, 'pappai.timeout');
  const waiting = w.owner.call(w.id, 'x.do');
  await pause(100);
  await w.owner.call(w.id, '$.lifecycle.stop');
  assert.deepEqual([(await old).error.code, (await waiting).error.code], ['pappai.app_stopped', 'pappai.app_stopped']);
  await w.owner.call(w.id, '$.lifecycle.start');
  assert.ok((await w.act({})).me);
});

test('handler.sleep checks its input and works on the channel only', {skip}, async t => {
  const w = await world(t, main());
  const r = await w.act({ops: [['handler.sleep', {timeoutMs: 0}], ['handler.sleep', {restart: 1}], ['handler.sleep', {wake: true}]], cli: ['handler', 'subscriptions', 'get']});
  assert.deepEqual(r.r.slice(0, 3).map((e: any) => e.code), ['pappai.invalid_input', 'pappai.invalid_input', 'pappai.invalid_input']);
  assert.deepEqual(JSON.parse(r.r[3]), {subscriptions: []});
  const socket = String.raw`import json,socket;s=socket.socket(socket.AF_UNIX);s.connect('/run/pappai/rpc.sock');s.sendall(b'{"id":1,"method":"handler.sleep","params":{}}\n');print(json.loads(s.makefile().readline())['error']['code'])`;
  const probe = await w.app({handlers: {h: {run: {command: '/usr/bin/python3', args: ['-c', socket], stdout: 'text'}}}, features: {'x.p': method('h')}});
  assert.match((await w.owner.call(probe, 'x.p')).result, /pappai\.invalid_input/);
});
