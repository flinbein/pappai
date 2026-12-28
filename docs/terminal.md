# Terminals

A terminal is a process on a PTY in the sandbox of an identity: it sees that identity's [open file keys](files.md) and `/tmp`, has network access only with the `network` permit, and gets its own `/run/pappai/rpc.sock`, so `pappai` inside it acts as the same identity (without owner rights).

## In the panel

The terminal opens with the tab's identity: one of your USERs, a lease one of them holds, or `~` after an owner elevated the tab ([choosing an identity](accounts.md#choosing-an-identity)). To open a terminal as someone else, switch the tab's identity first. A terminal through a lease needs the lease's `exec`. The terminal starts `$SHELL` from the identity's [environment](environment.md) with `TERM=xterm-256color`, in `$HOME` when it is reachable, otherwise in `/tmp`. When `$SHELL` is not set it is `/bin/sh`; when it cannot start, the terminal says so and starts `/bin/sh`. The shell gets no flags: a login shell would read `/etc/profile`, which replaces `PATH`. A terminal ends when its socket closes, the session ends, the USER's account is deleted or the elevation lapses.

The panel talks to `/api/ws/terminal?as=ID`; the frames are described in [transports](transports.md#web-sockets).

## From the CLI

In the container's root shell, `pappai run --tty sh` starts a shell in the sandbox of the current identity, and `pappai --as LEASE run --tty sh` one through a lease. Without `--tty`, `run` connects stdin, stdout and stderr and allocates no PTY; see [`pappai run`](processes.md#pappai-run).

## As an APP method

A feature with `streams: {terminal: "optional" | "required"}` runs its per-call handler on a PTY whose bytes travel on the call's `terminal` stream. `pappai call APP METHOD --tty` uses the current terminal; MCP clients use `pappai_exec` or `pappai_stream_open` with a terminal. See [terminals in applications](apps.md#terminals).

Planned: terminals for persistent handlers, and a per-terminal identity picker in the panel.
