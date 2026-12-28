// Terminals: a program on a PTY inside the sandbox through terminal-pty.py. The terminal's bytes travel on the
// process's stdin and stdout; size changes go to the helper as JSON lines on descriptor 3.
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import type { Forward } from './process.ts';
import { PappaiError } from './protocol.ts';

const HELPER = fileURLToPath(new URL('./terminal-pty.py', import.meta.url));
export const PTY_FORWARD: Forward = {src: HELPER, dst: '/run/pappai-pty.py', mode: 'ro'};
// The size in pixels lets programs draw images; a client that does not know it leaves both fields out.
export type TerminalSize = {rows: number; cols: number; pixelWidth?: number; pixelHeight?: number};

export function terminalSize(value: unknown): TerminalSize {
  const v = value as {rows?: unknown; cols?: unknown; pixelWidth?: unknown; pixelHeight?: unknown};
  const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
  if (!v || typeof v !== 'object' || !ok(v.rows) || !ok(v.cols)) throw new PappaiError('pappai.invalid_input', 'terminal is {rows, cols} between 1 and 1000');
  if (v.pixelWidth === undefined && v.pixelHeight === undefined) return {rows: v.rows as number, cols: v.cols as number};
  const px = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 65535;
  if (!px(v.pixelWidth) || !px(v.pixelHeight)) throw new PappaiError('pappai.invalid_input', 'pixelWidth and pixelHeight of a terminal go together, between 0 and 65535');
  return {rows: v.rows as number, cols: v.cols as number, pixelWidth: v.pixelWidth as number, pixelHeight: v.pixelHeight as number};
}

// cwd: a folder the helper enters inside the sandbox; without it the program starts where launch() puts it.
export function terminalArgv(argv: string[], size: TerminalSize, cwd = ''): string[] {
  return ['python3', '-I', '/run/pappai-pty.py', String(size.rows), String(size.cols), String(size.pixelWidth ?? 0), String(size.pixelHeight ?? 0), cwd, '--', ...argv];
}

// The control side of one terminal: the channel callback for launch() and resize().
export function terminalControl() {
  let socket: Duplex | undefined;
  let last: TerminalSize | undefined;
  return {
    // The last size set by resize(), undefined before the first one.
    get size() { return last; },
    channel: (s: Duplex) => { socket = s; s.on('error', () => {}); s.resume(); if (last) s.write(JSON.stringify(last) + '\n'); },
    resize: (size: TerminalSize) => { last = size; if (socket && !socket.destroyed) socket.write(JSON.stringify(size) + '\n'); },
  };
}
