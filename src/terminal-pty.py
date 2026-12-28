"""Runs a program on a PTY inside the sandbox: stdin -> terminal, terminal -> stdout.
Usage: terminal-pty.py ROWS COLS WIDTH HEIGHT CWD -- [PROGRAM [ARG...]], the width and height in pixels or 0, CWD the
folder to start in or empty. Without a program it runs $SHELL, or /bin/sh when $SHELL is not set or cannot start. Descriptor 3,
when open, carries JSON lines {"rows", "cols", "pixelWidth"?, "pixelHeight"?}.
The exit status is the program's (128 + signal when killed)."""
import fcntl, json, os, pty, select, struct, sys, termios


def winsize(fd, rows, cols, width, height):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, width, height))


def run_shell():
    shell = os.environ.get('SHELL') or '/bin/sh'
    try:
        os.execvp(shell, [shell])
    except OSError as e:
        os.write(2, f'pappai: cannot run $SHELL ({shell}): {e.strerror}; starting /bin/sh\r\n'.encode())
    os.environ['SHELL'] = '/bin/sh'
    os.execv('/bin/sh', ['/bin/sh'])


def main():
    size = [int(n) for n in sys.argv[1:5]]
    cwd = sys.argv[5]
    argv = sys.argv[7:]
    pid, master = pty.fork()
    if pid == 0:
        winsize(0, *size)
        if cwd:
            try:
                os.chdir(cwd)
            except OSError as e:
                os.write(2, f'pappai: cannot open {cwd}: {e.strerror}\r\n'.encode())
                os._exit(1)
        if not argv:
            run_shell()
        try:
            os.execvp(argv[0], argv)
        except OSError as e:
            os.write(2, f'pappai: cannot run {argv[0]}: {e.strerror}\r\n'.encode())
        os._exit(127)
    try:
        os.fstat(3)
        control = 3
    except OSError:
        control = None
    readers = [0, master] + ([control] if control is not None else [])
    pending = b''
    while True:
        try:
            ready, _, _ = select.select(readers, [], [])
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                data = b''
            if not data:
                break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if data:
                os.write(master, data)
            else:
                readers.remove(0)
        if control is not None and control in ready:
            data = os.read(control, 4096)
            if not data:
                readers.remove(control)
                control = None
            else:
                pending += data
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    try:
                        size = json.loads(line)
                        winsize(master, int(size['rows']), int(size['cols']), int(size.get('pixelWidth', 0)), int(size.get('pixelHeight', 0)))
                    except (ValueError, KeyError, TypeError, OSError):
                        pass
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    sys.exit(code if code >= 0 else 128 - code)


# When the helper is killed, the PTY closes and the kernel hangs up the program's session.
main()
