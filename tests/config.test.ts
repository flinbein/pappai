import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'pappai-config-'));
let n = 0;
const writeRaw = (text: string) => { const file = join(dir, `c${n++}.json`); writeFileSync(file, text); return file; };
const write = (value: unknown) => writeRaw(JSON.stringify(value));

test('minimal config gets defaults and an smtp warning', () => {
  const {config, warnings} = loadConfig(write({origin: 'https://pappai.example'}));
  assert.deepEqual(config.listen, {host: '0.0.0.0', port: 8080});
  assert.equal(config.paths.data, '/var/lib/pappai');
  assert.equal(config.paths.sockets, '/run/pappai-sockets');
  assert.equal(config.paths.tmp, '/var/lib/pappai/tmp');
  assert.deepEqual(warnings, ['SMTP is not configured. Emailed sign-in links are unavailable, so nobody can create a passkey.']);
});

test('full config has no warnings', () => {
  const {config, warnings} = loadConfig(write({
    origin: 'http://localhost:3000', listen: {host: '127.0.0.1', port: 3000},
    smtp: {host: 'smtp.example', tls: 'starttls', user: 'u', password: 'p', from: 'pappai@example'},
    limits: {memory: 1024 ** 3, cpu: 1.5, processes: 256, tmp: 512 * 1024 * 1024},
  }));
  assert.equal(config.smtp?.tls, 'starttls');
  assert.deepEqual(warnings, []);
});

test('unknown or invalid field names the field', () => {
  assert.throws(() => loadConfig(write({origin: 'https://x', listen: {port: 'a'}})), /\/listen\/port/);
  assert.throws(() => loadConfig(write({origin: 'https://x', extra: 1})), /extra/);
  assert.throws(() => loadConfig(write({origin: 'ftp://x'})), /\/origin/);
  assert.throws(() => loadConfig(write({origin: 'https://x', limits: {memory: 'lots'}})), /\/limits\/memory/);
  assert.throws(() => loadConfig(write({origin: 'https://x', limits: {memory: '2GiB'}})), /\/limits\/memory/);
  assert.throws(() => loadConfig(write({origin: 'https://x', limits: {tmp: 1024}})), /\/limits\/tmp/);
});

test('missing file', () => assert.throws(() => loadConfig('/nonexistent/pappai'), /\/nonexistent\/pappai/));

test('invalid json', () => assert.throws(() => loadConfig(writeRaw('{')), /JSON/));

test('apps.host is a host template with {id} in its first label', () => {
  const host = (h: string) => loadConfig(write({origin: 'https://x.example', apps: {host: h}})).config.apps!.host;
  assert.equal(host('pappai-app-{id}.flinbein.eu'), 'pappai-app-{id}.flinbein.eu');
  assert.equal(host('pappai-app-{id}.localhost:3000'), 'pappai-app-{id}.localhost:3000');
  assert.equal(host('{id}.apps.example.org'), '{id}.apps.example.org');
  for (const bad of ['pappai.flinbein.eu', 'a.{id}.flinbein.eu', '{id}-{id}.x.eu', 'https://{id}.x.eu', '{id}', 'App-{id}.x.eu', 'a-{id}.x.eu/path']) {
    assert.throws(() => host(bad), /\/apps\/host/, bad);
  }
});

test('http.trustProxy is a boolean, off by default', () => {
  assert.equal(loadConfig(write({origin: 'https://x.example'})).config.http?.trustProxy ?? false, false);
  assert.equal(loadConfig(write({origin: 'https://x.example', http: {trustProxy: true}})).config.http!.trustProxy, true);
  assert.throws(() => loadConfig(write({origin: 'https://x.example', http: {trustProxy: 'yes'}})), /\/http\/trustProxy/);
  assert.throws(() => loadConfig(write({origin: 'https://x.example', http: {proxy: true}})), /\/http\/proxy/);
});

test('apps.host must not match the panel host', () => {
  const load = (origin: string, h: string) => loadConfig(write({origin, apps: {host: h}})).config.apps!.host;
  assert.throws(() => load('https://pappai.example.eu', '{id}.example.eu'), /\/apps\/host matches the panel host/);
  assert.throws(() => load('https://app-pappai.example.eu', 'app-{id}.example.eu'), /\/apps\/host/);
  assert.throws(() => load('https://pappai.example.eu:443', '{id}.example.eu'), /\/apps\/host/);
  assert.equal(load('https://pappai.example.eu', 'pappai-app-{id}.example.eu'), 'pappai-app-{id}.example.eu');
  assert.equal(load('https://pappai.example.eu:8443', '{id}.example.eu'), '{id}.example.eu', 'another port is another host');
  assert.equal(load('http://localhost:3000', 'pappai-app-{id}.localhost:3000'), 'pappai-app-{id}.localhost:3000');
});

test('origin is only a scheme and a valid host with an optional port, normalized', () => {
  const origin = (o: string) => loadConfig(write({origin: o})).config.origin;
  for (const bad of ['https://a b', 'https://user@host', 'https://host?q=1', 'https://host#x', 'https://host/path', 'https://-host', 'https://host..x', 'https://host:99999', 'https://', 'http://example.com'])
    assert.throws(() => origin(bad), /\/origin/, bad);
  assert.equal(origin('https://Pappai.Example/'), 'https://pappai.example');
  assert.equal(origin('https://pappai.example:443'), 'https://pappai.example');
  assert.equal(origin('https://pappai.example:8443'), 'https://pappai.example:8443');
  assert.equal(origin('http://localhost:3000/'), 'http://localhost:3000');
});
