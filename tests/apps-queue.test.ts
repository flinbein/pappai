import assert from 'node:assert/strict';
import test from 'node:test';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

test('concurrency, queue and timeouts', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({
    handlers: {
      serial: {...sh('sleep 0.4'), concurrency: 1, queue: 1},
      slow: {...sh('sleep 5'), timeoutMs: 600},
    },
    features: {'x.serial': method('serial'), 'x.slow': method('slow'), 'x.quick': method('slow', {timeoutMs: 300})},
  });
  const started = Date.now();
  const [a, b, c] = await Promise.all([w.owner.call(id, 'x.serial'), w.owner.call(id, 'x.serial'), w.owner.call(id, 'x.serial')]);
  const errors = [a, b, c].filter(r => r.error).map(r => r.error.code);
  assert.deepEqual(errors, ['pappai.queue_full']);
  assert.ok(Date.now() - started >= 750, 'the second call waits for the first');
  const t0 = Date.now();
  assert.equal((await w.owner.call(id, 'x.slow')).error.code, 'pappai.timeout');
  assert.ok(Date.now() - t0 < 3000);
  assert.equal((await w.owner.call(id, 'x.quick')).error.code, 'pappai.timeout');
});

test('cancel and closing the connection', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const marker = `pappai-cancel-${Date.now()}`;
  const id = await w.app({handlers: {slow: sh(`sleep 10; echo ${marker}`)}, features: {'x.slow': method('slow')}});
  const c = w.open('~', true);
  c.conn.receive(Buffer.from(JSON.stringify({id: 500, method: 'call', params: {node: id, method: 'x.slow', input: {}}}) + '\n'));
  await new Promise(r => setTimeout(r, 600));
  const t0 = Date.now();
  c.conn.receive(Buffer.from(JSON.stringify({id: 501, method: 'cancel', params: {id: 500}}) + '\n'));
  for (let i = 0; i < 300 && !c.out.some(m => m.id === 500); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(c.out.find(m => m.id === 500)?.error?.code, 'pappai.cancelled');
  assert.deepEqual(c.out.find(m => m.id === 501)?.result, {});
  assert.ok(Date.now() - t0 < 3000);
  assert.equal((await c.req('cancel', {id: 12345})).error.code, 'pappai.not_found');
  const d = w.open('~', true);
  d.conn.receive(Buffer.from(JSON.stringify({id: 1, method: 'call', params: {node: id, method: 'x.slow', input: {}}}) + '\n'));
  await new Promise(r => setTimeout(r, 600));
  const {spawnSync} = await import('node:child_process');
  const running = () => spawnSync('sh', ['-c', `ps -ef | grep ${marker} | grep -v grep`], {encoding: 'utf8'}).stdout.includes(marker);
  assert.ok(running());
  d.conn.close();
  await new Promise(r => setTimeout(r, 800));
  assert.ok(!running());
});

test('failures: onFailure moves the app to error, stop interrupts calls', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({
    handlers: {crash: {...sh('exit 2'), onFailure: 'error'}, soft: sh('exit 2'), slow: sh('sleep 10')},
    features: {'x.crash': method('crash'), 'x.soft': method('soft'), 'x.slow': method('slow')},
  });
  assert.equal((await w.owner.call(id, 'x.soft')).error.code, 'pappai.failed');
  assert.equal((await w.owner.call(id, '$.lifecycle.get')).result.status, 'running');
  const slow = w.owner.call(id, 'x.slow');
  await new Promise(r => setTimeout(r, 500));
  await w.owner.call(id, '$.lifecycle.stop');
  assert.equal((await slow).error.code, 'pappai.app_stopped');
  await w.owner.call(id, '$.lifecycle.start');
  assert.equal((await w.owner.call(id, 'x.crash')).error.code, 'pappai.failed');
  const st = (await w.owner.call(id, '$.lifecycle.get')).result;
  assert.equal(st.status, 'error');
});
