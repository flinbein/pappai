# Terminals

A terminal is a process on a PTY in the sandbox of an identity: it sees that identity's [open file keys](files.md) and `/tmp`, has network access only with the `network` permit, and gets its own `/run/pappai/rpc.sock`, so `pappai` inside it acts as the same identity (without owner rights).

## In the panel

The terminal opens with the tab's identity: one of your USERs, a lease one of them holds, or `~` after an owner elevated the tab ([choosing an identity](accounts.md#choosing-an-identity)). To open a terminal as someone else, switch the tab's identity first. A terminal through a lease needs the lease's `exec`. The terminal starts `$SHELL` from the identity's [environment](environment.md) with `TERM=xterm-256color`, in `$HOME` when it is reachable, otherwise in `/tmp`. When `$SHELL` is not set it is `/bin/sh`; when it cannot start, the terminal says so and starts `/bin/sh`. The shell gets no flags: a login shell would read `/etc/profile`, which replaces `PATH`.

A terminal ends when you close it, sign out or end its session, when the USER is stopped or deleted, or when the elevation lapses.

### When the connection is lost

A phone cuts the connections of a browser in the background within seconds, and a network may fail. The terminal then goes on without the browser, and the panel connects to it again by itself:

- It waits up to 30 minutes. After that it ends.
- An account keeps at most 5 terminals without a connection. When there are more for longer than a minute, those whose program finished meanwhile go first, then those you have not typed into for the longest time.
- The controller keeps the last 1 MiB of output in memory. When a program printed more meanwhile, the terminal says that some output was lost.
- `upload` and `download` that wait for your answer go on waiting. A transfer that was running fails as interrupted; repeat the command.
- A restart of the controller ends every terminal.
- Only the browser that opened the terminal comes back to it. When the browser itself was closed or removed from memory, the terminal ends after 30 minutes.

This holds for shells. A method with a terminal still ends with the connection.

The panel talks to `/api/ws/terminal?as=ID`; the frames are described in [transports](transports.md#web-sockets).

### Files between the terminal and the browser

| Command | Does |
|---|---|
| `upload` | Writes a file that you choose in the browser to stdout |
| `upload FILE` | Saves it as `FILE`, replacing an existing file |
| `upload -d [DIR]` | Saves one or more files in `DIR` (default `.`) under their names and prints their paths |
| `download` | Sends stdin to the browser, from the keyboard until Ctrl+D |
| `download FILE` | Sends `FILE` under its name |

`pappai upload` and `pappai download` are the same commands.

- When you have just entered the command, the browser opens its file dialog or starts the download at once. Otherwise the request waits in a line under the terminal, in every tab and Picture-in-Picture window that shows it; the first answer counts. There is no time limit while the panel is connected, Ctrl+C or **Cancel** ends it, and a terminal has at most 8 open transfers.
- `upload --prompt TEXT` sets the text of the request; without it the request shows the command.
- `upload -d` takes at most 1000 files and creates `DIR` when needed. When a name exists already, nothing is uploaded and the names are listed; `--force` replaces the files. `--single` takes only one file.
- `upload FILE` replaces the file only after everything arrived. `upload > FILE` does not: the shell empties the file first.
- `upload` without `FILE` refuses to print a binary file on the terminal.
- `download --name NAME` sets the name; without it, stdin becomes `terminal-DATE-TIME.txt`, or `.bin` when it does not look like text.
- `download` takes one file, not a folder: `tar cz -C DIR . | download --name dir.tgz`.
- Messages go to stderr. The status is 0 only when every byte was transferred; for `download` this means that they were sent to the browser, not that it saved the file.

A computer file dropped on a program in **Files** opens a shell with `upload --id ID | ./program` typed. The ID is random and gives that file once, in that terminal; afterwards the same command asks for a file.

The browser that opened the terminal answers every program in it, also one that got the terminal from another program: a method with a terminal opened in the panel, `pappai call APP METHOD --tty` and `pappai run --rpc --tty` in a shell of the panel, at any depth. So an agent that runs as an APP can hand you a file with `download report.pdf`. It sends only what its own sandbox sees, and gets only the files that you choose.

- A program that acts as another node than the terminal, such as an APP or a lease, always waits for your click, and its request starts with the name of that node: `codex: download report.pdf`.
- What works through [the lease that you lent to the call](leases.md#a-lease-for-one-call), as with "Run with your permissions", acts for you, so it asks like your own shell. It asks in the terminal of that call even when the APP runs it elsewhere, such as the commands of an agent beside its window. A lasting lease belongs to no terminal, and there the commands fail.
- An agent with the MCP tools of pappai has [`pappai_send_file` and `pappai_request_file`](transports.md#mcp) in such a call.
- The end of a call or a run ends its transfers.
- Without a browser there is nobody to ask, and the commands fail at once: in the container's root shell, in terminals of MCP clients, and in other calls and runs without a terminal.
- An agent with a sandbox of its own must let its commands connect to `/run/pappai/rpc.sock`. Codex cannot start its sandbox inside pappai's; with `danger-full-access` its commands reach it, and pappai's sandbox still holds.

Planned: transfers in terminals of persistent handlers, with `--call ID`.

## From the CLI

In the container's root shell, `pappai run --tty sh` starts a shell in the sandbox of the current identity, and `pappai --as LEASE run --tty sh` one through a lease. Without `--tty`, `run` connects stdin, stdout and stderr and allocates no PTY; see [`pappai run`](processes.md#pappai-run).

## As an APP method

A feature with `streams: {terminal: "optional" | "required"}` runs its per-call handler on a PTY whose bytes travel on the call's `terminal` stream. `pappai call APP METHOD --tty` uses the current terminal; MCP clients use `pappai_exec` or `pappai_stream_open` with a terminal. See [terminals in applications](apps.md#terminals).

Planned: terminals for persistent handlers, and a per-terminal identity picker in the panel.
