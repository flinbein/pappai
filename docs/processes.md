# Processes and sandboxes

> This page describes pappai v2. Application handlers and terminals are documented separately once they are implemented.

Every process of a node runs in a bubblewrap sandbox built from the node's [open file keys](files.md):

- each open key is mounted at its own path with its effective mode, and an exclusion is an empty directory;
- `/bin`, `/sbin`, `/lib`, `/usr` and `/etc` are read-only, `/proc` and `/dev` are private;
- `/tmp` is the node's private directory, shared by its processes;
- the network is available only with the `network` permit;
- nothing else from the host is visible, including `/run` and its secrets.

A missing key path stops the launch with `pappai.failed` and `reason: "key_missing"`. A symbolic link at a mount point gives `reason: "unsafe_path"`. A missing exclusion directory is created when the node may write its parent, and otherwise gives `reason: "exclude_missing"`. A running process keeps its mounts; changes apply to new processes.

## pappai run

```sh
pappai run [--rpc] [--forward SRC:DST[:ro|rw]]... [--env NAME=VALUE]... PROGRAM [ARG...]
```

`run` starts a process with the open keys of the current identity and connects its stdin, stdout and stderr to the command. The exit status is the process's status, or 128 plus the signal number.

- `--rpc` gives the process its own `/run/pappai/rpc.sock`, acting as the same identity without owner rights. Without it the process has no connection to pappai.
- `--forward` makes a unix socket, file or directory from the caller's view available at `DST`. The caller needs read access to it, or write access for `rw`. A path under `/tmp` refers to the caller's private `/tmp`.
- `--env` sets an environment variable. Names starting with `PAPPAI_` are reserved.

Closing the connection stops the process: SIGTERM, then SIGKILL after 10 seconds.

Over the protocol, `run` takes `{argv, cwd?, env?, rpc?, forward?, streamKey, streams}`. For each channel listed in `streams` (`stdin`, `stdout`, `stderr`) the client opens another connection to the same socket and sends `{"stream": {"key": STREAM_KEY, "channel": NAME}}` as its first line, followed by raw bytes. The process starts once all listed streams are connected, or the request fails with `pappai.timeout` after 10 seconds. The reply `{exitCode, signal, reason?}` arrives when the process exits.

## Resource limits

`$.limits.get`, `$.limits.set({limits, baseVersion?})` and `$.limits.state` manage `{memory, cpu, processes, tmp}` of a TEAM, USER, APP or LEASE, for example `{"memory": "1GiB", "cpu": 1.5, "processes": 256}`. The controller mirrors the node tree in cgroup v2, so a node's limit covers the node and everything below it. Defaults for the workspace come from the [service configuration](dev/v2.md#configuration). A process killed for exceeding its memory limit reports `reason: "memory"`.
