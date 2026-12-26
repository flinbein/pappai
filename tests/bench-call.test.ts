import test from 'node:test';
import { appWorld, method } from './apps-helpers.ts';

// The controller's own cost of a call: PAPPAI_BENCH=1 prints it, a normal test run skips it.
const WARMUP = 20, CALLS = 300;

test('bench: call of an empty method directly and through a lease', {skip: process.env.PAPPAI_BENCH !== '1'}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const echo = `import json, socket
s = socket.socket(fileno=3)
for line in s.makefile():
    m = json.loads(line)
    if 'method' in m: s.sendall((json.dumps({'id': m['id'], 'result': {}}) + '\\n').encode())`;
  const app = await w.app({handlers: {main: {persistent: true, run: {command: 'python3', args: ['-c', echo]}}}, features: {'x.ping': method()}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const user = w.ctx.tree.create('~', 'user', {name: 'u', account: 'a2', permissions: [{node: app, methods: true}, {node: holder, lease: true}]}).id;
  const lease = (await w.owner.call(`${user}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: [{node: app, methods: true}]})).result.id;
  const direct = w.open(user), through = w.open(holder);
  await through.req('as', {node: lease});
  // Replies are awaited without the polling of the helper, which would round every call up to 20 ms.
  const once = (c: typeof direct, id: string) => new Promise<number>((resolve, reject) => {
    const start = performance.now();
    const push = c.out.push;
    c.out.push = (m: any) => {
      if (m.id === id) { c.out.push = push; m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(performance.now() - start); }
      return 0;
    };
    c.conn.receive(Buffer.from(JSON.stringify({id, method: 'call', params: {node: app, method: 'x.ping', input: {}}}) + '\n'));
  });
  for (const [name, c] of [['direct', direct], ['lease', through]] as const) {
    const times: number[] = [];
    for (let i = 0; i < WARMUP + CALLS; i++) { const ms = await once(c, `${name}${i}`); if (i >= WARMUP) times.push(ms); }
    times.sort((a, b) => a - b);
    t.diagnostic(`${name}: median ${times[CALLS / 2].toFixed(2)} ms, p95 ${times[Math.floor(CALLS * 0.95)].toFixed(2)} ms`);
  }
});
