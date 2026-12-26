import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { appWorld } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

// The holder has the keys `own` (RW) and `ro` (R); the lessor has none of them.
async function world() {
  const w = appWorld();
  const base = `/workspace/fh-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  for (const d of ['own', 'ro']) { mkdirSync(join(base, d), {recursive: true}); writeFileSync(join(base, d, 'f'), d.toUpperCase()); }
  const key = (name: string, access: 'R' | 'RW') => ({origin: '~', key: 'workspace', path: `${base.slice('/workspace'.length)}/${name}`, access});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: [], files: {open: [], keys: {own: key('own', 'RW'), ro: key('ro', 'R')}}}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true, exec: true, files: {open: []}})).result.id as string;
  const through = async (node = holder, owner = false) => { const c = w.open(node, owner); assert.ok((await c.req('as', {node: lease})).result); return c; };
  const run = (c: {req: any}, src: string, script: string, extra: object = {}, mode = 'ro') =>
    c.req('run', {argv: ['sh', '-c', script], forward: [{src, dst: '/mnt/x', mode, source: 'holder'}], ...extra});
  return {...w, base, holder, lessor, lease, through, run};
}

test('a process of the lease sees what the holder forwards and nothing else of the holder', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.through();
  assert.equal((await w.run(c, `${w.base}/own/f`, `grep -q OWN /mnt/x && ! test -e ${w.base}/own && ! echo x > /mnt/x`)).result?.exitCode, 0);
  assert.equal((await w.run(c, `${w.base}/own`, 'printf NEW > /mnt/x/f', {}, 'rw')).result?.exitCode, 0);
  assert.equal(readFileSync(join(w.base, 'own/f'), 'utf8'), 'NEW');
  const plain = await c.req('run', {argv: ['true'], forward: [{src: `${w.base}/own/f`, dst: '/mnt/x'}]});
  assert.equal(plain.error?.code, 'pappai.permission_denied', 'an ordinary forward is from the view of the lease');
});

test('forwards from the holder stay within the holder\'s own access', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.through();
  for (const [src, mode] of [[`${w.base}/ro/f`, 'rw'], ['/etc/shadow', 'ro'], ['/run/pappai/rpc.sock', 'ro'], ['/workspace', 'ro']]) {
    const r = await w.run(c, src, 'true', {}, mode);
    assert.equal(r.error?.code, 'pappai.permission_denied', src);
    assert.match(r.error.message, /No access to/);
  }
  symlinkSync('/etc', join(w.base, 'own/link'));
  assert.match((await w.run(c, `${w.base}/own/link/passwd`, 'true')).error?.message ?? '', /symbolic links/);
});

test('only the connection that entered the lease forwards from the holder', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const message = 'Forwarding from the holder needs the holder\'s own connection to a lease';
  assert.equal((await w.run(w.open(w.holder), `${w.base}/own/f`, 'true')).error?.message, message);
  // A process of the lease asks for the holder's file.
  const c = await w.through();
  const inner = `pappai run --forward-holder ${w.base}/own/f:/mnt/x true 2>/tmp/err; grep -q "needs the holder's own connection" /tmp/err`;
  assert.equal((await c.req('run', {rpc: true, argv: ['sh', '-c', inner]})).result?.exitCode, 0);
  assert.equal((await w.run(c, `${w.base}/own/f`, 'true', {forward: [{src: '/x', dst: '/y', source: 'other'}]})).error?.code, 'pappai.invalid_input');
});

test('the holder\'s /tmp: a socket reaches the lease in its directory', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const H = w.open(w.holder);
  const server = `import os, socket, subprocess, sys
os.mkdir('/tmp/tun'); s = socket.socket(socket.AF_UNIX); s.bind('/tmp/tun/s'); s.listen()
client = "import socket; c = socket.socket(socket.AF_UNIX); c.connect('/mnt/tun/s'); print(c.recv(9).decode())"
p = subprocess.Popen(['pappai', '--as', '${w.lease}', 'run', '--forward-holder', '/tmp/tun:/mnt/tun', 'python3', '-c', client], stdout=subprocess.PIPE)
s.settimeout(10); c, _ = s.accept(); c.sendall(b'TUNNEL'); c.close()
sys.exit(0 if p.communicate()[0] == b'TUNNEL\\n' else 1)`;
  assert.equal((await H.req('run', {rpc: true, argv: ['python3', '-c', server]})).result?.exitCode, 0);
  assert.ok(existsSync(join(w.dir, 't', w.holder, 'tun')));
});

test('a process of the holder with its own /tmp forwards from that one', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const app = await w.app({handlers: {go: {run: {command: '/bin/sh', args: ['-c', `pappai --as ${w.lease} run --forward-holder /tmp/in:/mnt/in cat /mnt/in`], stdout: 'text', tempFiles: {'/tmp/in': {content: 'PRIVATE'}}}}},
    features: {'x.go': {type: 'method', handler: 'go', description: 'd'}}});
  w.ctx.tree.setPermissions(w.lessor, [{node: true, lease: true}]);
  w.ctx.db.prepare('UPDATE leases SET holders = ? WHERE node_id = ?').run(JSON.stringify([{node: app, depth: 0}]), w.lease);
  const r = await w.owner.call(app, 'x.go');
  assert.equal(r.result, 'PRIVATE', JSON.stringify(r));
});

test('pappai sockets cannot be forwarded, even by the owner', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  mkdirSync(join(w.dir, 's'), {recursive: true});
  const O = await w.through('~', true);
  assert.equal((await w.run(O, `${w.base}/own/f`, 'grep -q OWN /mnt/x')).result?.exitCode, 0);
  for (const src of [join(w.dir, 's'), w.dir, '/']) assert.equal((await w.run(O, src, 'true')).error?.message, 'pappai sockets cannot be forwarded', src);
});

test('a terminal process receives forwards too', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  const c = await w.through();
  const key = 'k'.repeat(40);
  const pending = w.run(c, `${w.base}/own/f`, 'grep -q OWN /mnt/x', {streamKey: key, streams: ['terminal'], terminal: {rows: 24, cols: 80}});
  const term = new PassThrough() as any;
  term.destroySoon = () => term.destroy();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(w.ctx.streams.accept(term, {nodeId: w.holder, owner: false}, {key, channel: 'terminal'}), true);
  assert.equal((await pending).result?.exitCode, 0);
});

test('a forward cannot carry paths that the key excludes from its source', {skip: !linux}, async t => {
  const w = await world(); t.after(() => w.stopAll());
  mkdirSync(join(w.base, 'own/secret')); writeFileSync(join(w.base, 'own/secret/s'), 'SECRET');
  mkdirSync(join(w.base, 'own/open')); writeFileSync(join(w.base, 'own/open/o'), 'OPEN');
  const path = `${w.base.slice('/workspace'.length)}/own`;
  w.ctx.tree.setFiles(w.holder, {open: [], keys: {own: {origin: '~', key: 'workspace', path, access: 'RW', exclude: ['/secret']}}});
  const c = await w.through();
  const refused = await w.run(c, `${w.base}/own`, 'cat /mnt/x/secret/s');
  assert.equal(refused.error?.code, 'pappai.permission_denied', JSON.stringify(refused));
  assert.match(refused.error.message, /own\/secret/);
  assert.equal((await w.run(c, `${w.base}/own/open`, 'grep -q OPEN /mnt/x/o')).result?.exitCode, 0);
  const plain = await w.open(w.holder).req('run', {argv: ['true'], forward: [{src: `${w.base}/own`, dst: '/mnt/x'}]});
  assert.equal(plain.error?.code, 'pappai.permission_denied', 'nor an ordinary forward');
  // Excluded from the RW key but readable through another: no writable forward over it.
  w.ctx.tree.setFiles(w.holder, {open: [], keys: {own: {origin: '~', key: 'workspace', path, access: 'RW', exclude: ['/secret']}, see: {origin: '~', key: 'workspace', path: path + '/secret', access: 'R'}}});
  assert.equal((await w.run(c, `${w.base}/own`, 'grep -q SECRET /mnt/x/secret/s')).result?.exitCode, 0);
  assert.equal((await w.run(c, `${w.base}/own`, 'true', {}, 'rw')).error?.code, 'pappai.permission_denied');
});
