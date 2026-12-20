import assert from 'node:assert/strict';
import { connect } from 'node:net';
import test from 'node:test';
import { createHttpServer } from '../src/http.ts';
import { appWorld } from './apps-helpers.ts';
import { listen } from './ws-helpers.ts';

const ORIGIN = 'http://localhost:3000';

async function world(t: any) {
  const w = appWorld();
  w.ctx.mail = async () => {};
  const server = createHttpServer(w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); w.stopAll(); });
  return {...w, server, port};
}

test('a JSON body that is not an object answers 400', async t => {
  const w = await world(t);
  for (const body of ['null', '[]', '"x"', '3']) {
    const r = await fetch(`http://127.0.0.1:${w.port}/api/auth/code`, {method: 'POST', headers: {origin: ORIGIN, 'content-type': 'application/json'}, body});
    assert.equal(r.status, 400, body);
    assert.match((await r.json()).message, /object/);
  }
});

test('a body that stops arriving answers 408 and closes the connection', async t => {
  const w = await world(t);
  w.ctx.httpBodyIdleMs = 300;
  const sock = connect(w.port, '127.0.0.1');
  t.after(() => sock.destroy());
  let got = '';
  sock.on('data', d => { got += d; });
  const closed = new Promise(r => sock.once('close', r));
  sock.write(`POST /api/auth/code HTTP/1.1\r\nHost: localhost:3000\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"email":`);
  const t0 = Date.now();
  await closed;
  assert.match(got, /^HTTP\/1\.1 408/);
  assert.ok(Date.now() - t0 < 5000);
});

test('the server limits header time, keep-alive and connections', async t => {
  const w = await world(t);
  assert.ok(w.server.headersTimeout > 0 && w.server.headersTimeout <= 30_000);
  assert.ok(w.server.keepAliveTimeout > 0);
  assert.ok(Number.isFinite(w.server.maxConnections) && w.server.maxConnections > 0);
});
