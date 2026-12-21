import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Mount } from '../src/mount-plan.ts';
import { bwrapArgs, mountedTmpSize, prepareMounts, privateTmp, sandboxEnv, tmpMountArgs, tmpMountNeeded } from '../src/sandbox.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const r = '/workspace/projects/ricardo';

test('arguments follow the mount plan', () => {
  const plan: Mount[] = [{type: 'bind', path: '/workspace/docs', mode: 'R'}, {type: 'bind', path: r, mode: 'RW'}, {type: 'tmpfs', path: r + '/secrets'}];
  const args = bwrapArgs({node: 'n', plan, tmp: '/var/lib/pappai/tmp/n', network: false, cwd: '/tmp', env: {A: '1'}, socket: '/run/pappai-sockets/x.sock'});
  const s = args.join(' ');
  assert.ok(s.includes('--unshare-all') && s.includes('--unshare-user') && s.includes('--die-with-parent'));
  assert.ok(!s.includes('--share-net'));
  assert.ok(s.indexOf(`--ro-bind /workspace/docs /workspace/docs`) < s.indexOf(`--bind ${r} ${r}`));
  assert.ok(s.indexOf(`--bind ${r} ${r}`) < s.indexOf(`--tmpfs ${r}/secrets`));
  assert.ok(s.includes('--bind /var/lib/pappai/tmp/n /tmp'));
  assert.ok(s.includes('--bind /run/pappai-sockets/x.sock /run/pappai/rpc.sock'));
  assert.ok(!s.includes('--setenv') && !s.includes('A 1'), 'the environment is not on the command line');
  assert.ok(bwrapArgs({node: 'n', plan: [], tmp: '/t', network: true, cwd: '/tmp', env: {}}).includes('--share-net'));
});

function host() {
  const root = mkdtempSync(join(tmpdir(), 'pappai-sbx-'));
  const key = join(root, 'key'); mkdirSync(join(key, 'secrets'), {recursive: true}); mkdirSync(join(key, 'pub'));
  writeFileSync(join(key, 'secrets', 'pw'), 'hunter2');
  writeFileSync(join(key, 'pub', 'a'), 'A');
  const outside = join(root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'f'), 'OUT');
  symlinkSync(join(outside, 'f'), join(key, 'pub', 'link'));
  const ro = join(root, 'ro'); mkdirSync(ro); writeFileSync(join(ro, 'r'), 'R');
  const single = join(root, 'single.txt'); writeFileSync(single, 'S');
  return {root, key, outside, ro, single, tmp: privateTmp(join(root, 'tmproot'), 'n')};
}

function run(h: ReturnType<typeof host>, plan: Mount[], script: string, network = false) {
  prepareMounts(plan, () => true);
  const spec = {node: 'n', plan, tmp: h.tmp, network, cwd: '/tmp', env: {}};
  return spawnSync('bwrap', [...bwrapArgs(spec), '--', 'sh', '-c', script], {encoding: 'utf8', env: sandboxEnv(spec)});
}

test('exclude hides and modes apply', {skip: !linux}, () => {
  const h = host();
  const plan: Mount[] = [{type: 'bind', path: h.key, mode: 'RW'}, {type: 'tmpfs', path: h.key + '/secrets'}, {type: 'bind', path: h.ro, mode: 'R'}, {type: 'bind', path: h.single, mode: 'R'}];
  const out = run(h, plan, `cat ${h.key}/secrets/pw 2>&1; echo x > ${h.key}/secrets/new; echo w > ${h.key}/pub/w && echo wrote; echo y > ${h.ro}/r 2>&1 || echo ro-denied; cat ${h.single}; cat ${h.key}/pub/link 2>&1 || echo link-blocked; ls /run 2>&1`);
  assert.ok(!out.stdout.includes('hunter2'), out.stdout);
  assert.ok(out.stdout.includes('wrote') && out.stdout.includes('ro-denied') && out.stdout.includes('S'), out.stdout + out.stderr);
  assert.ok(out.stdout.includes('link-blocked') && !out.stdout.includes('OUT'), out.stdout);
  assert.equal(existsSync(join(h.key, 'secrets', 'new')), false);
  assert.equal(readFileSync(join(h.key, 'pub', 'w'), 'utf8'), 'w\n');
});

test('no network without the permit', {skip: !linux}, () => {
  const h = host();
  const out = run(h, [], 'cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d " "');
  assert.deepEqual(out.stdout.trim().split('\n'), ['lo']);
});

test('missing key paths, symlinks and exclusions', {skip: !linux}, () => {
  const h = host();
  const reason = (plan: Mount[], canCreate = () => true) => { try { prepareMounts(plan, canCreate); } catch (e: any) { return e.data?.reason; } return 'ok'; };
  assert.equal(reason([{type: 'bind', path: join(h.root, 'nope'), mode: 'R'}]), 'key_missing');
  assert.equal(reason([{type: 'bind', path: join(h.key, 'pub', 'link'), mode: 'R'}]), 'unsafe_path');
  symlinkSync(h.key, join(h.root, 'keylink'));
  assert.equal(reason([{type: 'bind', path: join(h.root, 'keylink', 'pub'), mode: 'R'}]), 'unsafe_path');
  assert.equal(reason([{type: 'bind', path: h.key, mode: 'RW'}, {type: 'tmpfs', path: h.key + '/later'}], () => false), 'exclude_missing');
  assert.equal(reason([{type: 'bind', path: h.key, mode: 'RW'}, {type: 'tmpfs', path: h.key + '/later'}]), 'ok');
  assert.ok(existsSync(join(h.key, 'later')));
});

test('a private /tmp is mounted, then resized, naming the tmpfs source as busybox mount requires', () => {
  assert.deepEqual(tmpMountArgs('/var/lib/pappai/tmp/x', 1024, false), ['-t', 'tmpfs', '-o', 'size=1024,mode=0700', 'tmpfs', '/var/lib/pappai/tmp/x']);
  assert.deepEqual(tmpMountArgs('/var/lib/pappai/tmp/x', 2048, true), ['-o', 'remount,size=2048', 'tmpfs', '/var/lib/pappai/tmp/x']);
});

test('a private /tmp is remounted only when its size changes', () => {
  const info = [
    '25 1 0:22 / / rw,relatime - overlay overlay rw',
    '40 25 0:35 / /var/lib/pappai/tmp/x rw,relatime - tmpfs tmpfs rw,size=1024k,mode=700',
    '41 25 0:36 / /var/lib/pappai/tmp/y rw,relatime - tmpfs tmpfs rw,mode=700',
  ].join('\n');
  assert.equal(mountedTmpSize(info, '/var/lib/pappai/tmp/x'), 1024 * 1024);
  assert.equal(mountedTmpSize(info, '/var/lib/pappai/tmp/y'), null, 'mounted without a size');
  assert.equal(mountedTmpSize(info, '/var/lib/pappai/tmp/z'), undefined, 'not mounted');
  assert.equal(tmpMountNeeded(info, '/var/lib/pappai/tmp/x', 1024 * 1024), null, 'same size: nothing to do');
  assert.equal(tmpMountNeeded(info, '/var/lib/pappai/tmp/x', 1024 * 1024 - 100), null, 'the kernel rounds up to whole pages');
  assert.equal(tmpMountNeeded(info, '/var/lib/pappai/tmp/x', 2 * 1024 * 1024), 'remount');
  assert.equal(tmpMountNeeded(info, '/var/lib/pappai/tmp/y', 1024 * 1024), 'remount');
  assert.equal(tmpMountNeeded(info, '/var/lib/pappai/tmp/z', 1024 * 1024), 'mount');
});
