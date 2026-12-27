# Processes and sandboxes

Every process of a node runs in a bubblewrap sandbox built from the node's [open file keys](files.md):

- each open key is mounted at its own path with its effective mode, and an exclusion is an empty directory;
- `/bin`, `/sbin`, `/lib`, `/usr` and `/etc` are read-only, `/proc` and `/dev` are private;
- `/tmp` is the node's private directory on disk, shared by its processes ([more](#tmp)); a TEAM has no `/tmp` of its own, so each of its processes gets an empty one that is removed when it exits;
- the network is available only with the `network` permit;
- nothing else from the host is visible, including `/run` and its secrets;
- the process runs as uid 0 of its own user namespace with no capabilities, and cannot create further user namespaces (`unshare` and `clone` with `CLONE_NEWUSER` fail with `EPERM`).

A process starts in the working directory it asks for, which must be visible in its sandbox: otherwise the launch fails with `pappai.permission_denied` (a relative path gives `pappai.invalid_input`). Without one it starts in `$HOME` when that is visible, otherwise in `/tmp`.

A missing key path stops the launch with `pappai.failed` and `reason: "key_missing"`. A symbolic link at a mount point gives `reason: "unsafe_path"`. The directories between a key and its exclusions are pinned inside the sandbox, so a process cannot rename them to move a hidden directory out from under its mask.

The first launch creates a missing exclusion directory when the node may write its parent, and otherwise fails with `reason: "exclude_missing"`. pappai remembers the directory an exclusion hid. If that directory later disappears or is replaced, for example because something outside the sandbox renamed its parent, the launch fails with `exclude_missing` or `exclude_changed` instead of exposing the moved directory. Changing the node's `files` setting forgets the remembered directories of its subtree. A running process keeps its mounts; changes apply to new processes.

## pappai run

```sh
pappai run [--tty] [--rpc] [--forward SRC:DST[:ro|rw]]... [--forward-holder SRC:DST[:ro|rw]]... [--env NAME=VALUE]... PROGRAM [ARG...]
```

`run` starts a process with the open keys of the current identity and connects its stdin, stdout and stderr to the command. The exit status is the process's status, or 128 plus the signal number.

- `--tty` runs the program on a terminal of its own that shows in the current one and follows its size; `TERM` is `xterm-256color` unless `--env` sets it. A shell or an editor needs it. Ctrl+C goes to the program; a SIGINT sent to the command itself stops the program and ends the command with status 130.
- `--rpc` gives the process its own `/run/pappai/rpc.sock`, acting as the same identity without owner rights. Without it the process has no connection to pappai.
- `--forward` makes a file or directory from the caller's view available at `DST`; forward a unix socket with the directory it is in. The caller needs read access to it, or write access for `rw`. A path under `/tmp` refers to the caller's private `/tmp` (a TEAM has none). The path cannot contain a symbolic link, and a directory with a path inside that your keys exclude is refused. A destination inside one of the process's keys that did not exist is created as a mount point and removed again, while empty, when the last process using it exits.
- `--forward-holder`, with `--as LEASE`, takes `SRC` from the view of the lease's holder instead: its keys and its own `/tmp`. The process sees it although neither the lease nor the lessor has it. See [leases](leases.md#working-through-a-lease).
- `--env` sets an environment variable. Names starting with `PAPPAI_` are reserved.

Through a [lease](leases.md), `run` needs the lease's `exec`, and the process gets the lease's keys and `/tmp`.

Closing the connection stops the process. Stopping a process, here and everywhere else in pappai, sends SIGINT to the program and its children, then kills the sandbox with SIGKILL if it is still running after 10 seconds. A process whose connection closed before it started is not started.

Over the protocol, `run` takes `{argv, cwd?, env?, rpc?, forward?, terminal?, streamKey, streams}`, where `forward` lists `{src, dst, mode?, source?}` and `source: "holder"` stands for `--forward-holder`. Here `cwd` is the client's current directory: `pappai run` always sends it, and when the sandbox cannot see it the process starts in `$HOME` or `/tmp` instead of failing. For each channel listed in `streams` (`stdin`, `stdout`, `stderr`, or `terminal` alone together with `terminal: {rows, cols, pixelWidth?, pixelHeight?}`) the client opens another connection to the same socket and sends `{"stream": {"key": STREAM_KEY, "channel": NAME}}` as its first line, followed by raw bytes. A stream must come from a connection of the identity that made the request (through a lease, the lease or its holder) or from an owner connection. The process starts once all listed streams are connected, or the request fails with `pappai.timeout` after 10 seconds; when the request's connection closes first, the waiting streams are closed at once. The reply `{exitCode, signal, reason?}` arrives when the process exits.

## /tmp

The `/tmp` of a USER or an APP is an ordinary directory on the controller's disk (`paths.tmp`), not memory. It stays as it is when processes end, when the APP stops and when the controller restarts, so an APP may keep a database there. It is deleted with its node, after the last process that sees it has ended, a process of another node included. A clone starts with an empty one.

pappai sets no limit on its size. An operator bounds all of them together by putting `paths.tmp` on a volume of its own ([deployment](deploy.md#volumes-and-files)).

## Resource limits

`$.limits.get`, `$.limits.set({limits, baseVersion?})` and `$.limits.state` manage `{memory, cpu, processes}` of a TEAM, USER, APP or LEASE, for example `{"memory": 1073741824, "cpu": 1.5, "processes": 256}`. `memory` is an integer in bytes, at least 1048576 (1 MiB); `cpu` is a number of cores above 0; `processes` an integer of at least 1. There are no unit strings. `$.limits.state` adds `usage: {memory, pids, cpuUsec}` (bytes, a count, microseconds), or `null` while the node has no group. The controller mirrors the node tree in cgroup v2, so a node's limit covers the node and everything below it. The workspace has no `$.limits`: its defaults come from the [service configuration](deploy.md#configuration). A change applies at once to processes that are already running. Deleting a node removes its group once its last process has exited. Each process runs in its own leaf group, and a process killed for exceeding its memory limit reports `reason: "memory"` (its exit status is 137). The controller image runs `tini` as PID 1 to reap sandbox processes.
