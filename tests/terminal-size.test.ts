import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { listenAdminSocket } from '../src/admin-socket.ts';
import { terminalSize } from '../src/terminal.ts';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 5000) => { for (let i = 0; i < ms / 20 && !f(); i++) await sleep(20); };

// Prints the size of its terminal, rows cols width height, whenever it changes; ends after N of them.
const WATCH = `import fcntl, struct, sys, termios, time
last, left = None, int(sys.argv[1])
while left:
    now = struct.unpack('HHHH', fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8)))
    if now != last:
        print('size', *now, flush=True); last = now; left -= 1
    time.sleep(0.02)`;
const watch = (n: number) => ['python3', '-c', WATCH, String(n)];

// A terminal of 30x100, 900x600 pixels, around a command. After the first "size" it becomes 40x120, 1080x800.
const OUTER = `import fcntl, os, pty, struct, sys, termios
size = lambda fd, *s: fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', *s))
mode = lambda fd: termios.tcgetattr(fd)[3] & (termios.ICANON | termios.ECHO)
pid, fd = pty.fork()
if pid == 0:
    size(0, 30, 100, 900, 600)
    before = mode(0)
    code = os.spawnvp(os.P_WAIT, sys.argv[1], sys.argv[1:])
    print('left', code, 'restored' if mode(0) == before else 'broken', flush=True)
    os._exit(0)
seen, resized = b'', False
while True:
    try: data = os.read(fd, 65536)
    except OSError: break
    if not data: break
    seen += data
    if b'size ' in seen and not resized: resized = True; size(fd, 40, 120, 1080, 800)
sys.stdout.write(seen.decode())`;
// Runs a command and interrupts it after a second.
const INTERRUPT = `import signal, subprocess, sys, time
p = subprocess.Popen(sys.argv[1:])
time.sleep(1); p.send_signal(signal.SIGINT)
try: code = p.wait(14)
except subprocess.TimeoutExpired: p.kill(); code = 99
sys.exit(code)`;
const outer = (args: string[], before: string[] = []) => new Promise<string>(resolve => {
  const p = spawn('python3', ['-c', OUTER, ...before, 'python3', 'src/pappai', ...args], {stdio: ['ignore', 'pipe', 'inherit']});
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.on('close', () => resolve(out.replaceAll('\r', '')));
});

test('the size of a terminal takes both pixel fields or none', () => {
  assert.deepEqual(terminalSize({rows: 24, cols: 80}), {rows: 24, cols: 80});
  assert.deepEqual(terminalSize({rows: 24, cols: 80, pixelWidth: 720, pixelHeight: 0}), {rows: 24, cols: 80, pixelWidth: 720, pixelHeight: 0});
  for (const bad of [{pixelWidth: 720}, {pixelHeight: 400}, {pixelWidth: -1, pixelHeight: 1}, {pixelWidth: 65536, pixelHeight: 1}, {pixelWidth: 1.5, pixelHeight: 1}, {pixelWidth: '9', pixelHeight: 1}])
    assert.throws(() => terminalSize({rows: 24, cols: 80, ...bad}), {code: 'pappai.invalid_input'}, JSON.stringify(bad));
});

test('a program on a terminal sees its size in pixels, also after a resize', {skip: !linux}, async t => {
  const w = appWorld(); t.after(() => w.stopAll());
  const id = await w.app({handlers: {tty: {run: {command: 'python3', args: ['-c', WATCH, '2']}}},
    features: {'x.tty': method('tty', {streams: {terminal: 'required'}})}});
  const c = w.open('~', true);
  for (const [i, [name, params]] of ([['call', {node: id, method: 'x.tty', input: {}}], ['run', {argv: watch(2)}]] as const).entries()) {
    const key = String(i).repeat(32), request = 100 + i;
    c.conn.receive(Buffer.from(JSON.stringify({id: request, method: name, params: {...params, terminal: {rows: 30, cols: 100, pixelWidth: 900, pixelHeight: 600}, streamKey: key, streams: ['terminal']}}) + '\n'));
    await sleep(50);
    let output = '';
    const end = new Duplex({read() {}, write(chunk, _e, cb) { output += chunk; cb(); }});
    assert.equal(w.ctx.streams.accept(end as never, {nodeId: '~', owner: true}, {key, channel: 'terminal'}), true);
    await until(() => output.includes('size 30 100 900 600'));
    assert.deepEqual((await c.req('resize', {id: request, rows: 40, cols: 120, pixelWidth: 1080, pixelHeight: 800})).result, {});
    await until(() => c.out.some(m => m.id === request));
    assert.deepEqual(output.match(/size .*\d/g), ['size 30 100 900 600', 'size 40 120 1080 800'], name);
  }
});

test('call --tty and run --tty pass on the terminal that they run in', {skip: !linux}, async t => {
  const w = appWorld();
  const path = join(w.dir, 'admin.sock'), server = await listenAdminSocket(path, w.ctx);
  t.after(() => { server.close(); w.stopAll(); });
  const id = await w.app({handlers: {tty: {run: {command: 'python3', args: ['-c', WATCH, '2']}}}, features: {'x.tty': method('tty', {streams: {terminal: 'required'}})}});
  const holder = w.ctx.tree.create('~', 'user', {name: 'h', account: 'a1', permissions: []}).id;
  const lessor = w.ctx.tree.create('~', 'user', {name: 'l', account: 'a2', permissions: [{node: holder, lease: true}]}).id;
  const lease = (await w.owner.call(`${lessor}/+`, '$.new.lease', {name: 'l', to: [holder], rpc: true, exec: true, files: {open: []}})).result.id as string;
  const socket = ['--socket', path];
  const [call, run, code] = await Promise.all([
    outer([...socket, 'call', id, 'x.tty', '--tty']),
    outer([...socket, '--as', lease, 'run', '--tty', ...watch(2)]),
    outer([...socket, '--as', lease, 'run', '--tty', 'sh', '-c', 'test -t 0 && test -t 2 && echo "term $TERM" && exit 7']),
  ]);
  for (const out of [call, run]) assert.deepEqual(out.match(/size .*\d/g), ['size 30 100 900 600', 'size 40 120 1080 800']);
  assert.match(run, /left 0 restored/);
  assert.match(code, /term xterm-256color\nleft 7 restored/);
  assert.match(await outer([...socket, '--as', holder, 'run', '--tty', 'no-such-program']), /cannot run no-such-program[^]*left 127 restored/);
  // Stopped from outside: it ends at once and leaves the terminal as it was.
  const stopped = await outer([...socket, '--as', lease, 'run', '--tty', 'sh', '-c', 'echo up; sleep 30'], ['python3', '-c', INTERRUPT]);
  assert.match(stopped, /up\nleft 130 restored/);
  assert.doesNotMatch(stopped, /Traceback/);
});
