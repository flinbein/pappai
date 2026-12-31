# The pappai command

`pappai` is a client of the [protocol](protocol.md) over a unix socket. It uses no tokens or environment variables: the identity is that of the socket it connects to.

| Where it runs | Socket | Identity |
|---|---|---|
| Root shell of the controller container | `/run/pappai-admin/rpc.sock` | `~` with owner rights |
| A sandbox (terminal, handler, `pappai run --rpc`) | `/run/pappai/rpc.sock` | the sandbox's node or lease, without owner rights |

`pappai` uses `/run/pappai/rpc.sock` when it exists, otherwise the administrator socket. Options before the command:

- `--socket PATH` selects a socket explicitly.
- `--as NODE` switches this connection once: to a lease the identity holds, or, on the administrator socket, to any node or lease (the new identity has no owner rights).
- `--tag NAME=VALUE`, with `--as LEASE`, [marks the connection](leases.md#working-through-a-lease) for the methods it calls; it may be repeated.

A result is one JSON line on stdout with exit status 0. An error is the error object on stderr with status 1, as is a missing connection; invalid arguments exit with status 2. `JSON` arguments also accept `@FILE`.

## Commands

| Command | Does |
|---|---|
| `me` | Show the identity |
| `discover [--description]` | List visible nodes |
| `help NODE [FEATURE...] [--schema] [--doc] [--no-description]` | Show a node's [catalog](workspace.md#browse-a-nodes-contract): the compact index, or the named features (`x.*`, `x.**`). Ask for `--schema` and `--doc` only of the methods you chose |
| `checkPermissions JSON` | [Check an action](permissions.md#checking-permissions) |
| `call NODE METHOD [JSON]` | Call a method; input defaults to `{}` |
| `subscribe [NODE [PATTERN]]` | Print matching events as JSON lines until interrupted |
| `publish EVENT [JSON] [--to SELECTOR]` | Publish an event of the caller's APP |
| `files ls\|stat\|read\|write\|mkdir\|rm\|mv\|cp\|access [OPTION...] [--] PATH...` | [File operations](files.md#file-operations) |
| `run [--tty] [--rpc] [--forward SRC:DST[:ro\|rw]]... [--forward-holder SRC:DST[:ro\|rw]]... [--env NAME=VALUE]... PROGRAM [ARG...]` | Start a process in the identity's sandbox ([processes](processes.md#pappai-run)) |
| `upload [FILE \| -d [DIR] [--single] [--force]] [--prompt TEXT]`, `download [FILE] [--name NAME]` | Move files between a terminal of the panel and its browser; also available as `upload` and `download` ([terminals](terminal.md#files-between-the-terminal-and-the-browser)) |
| `mcp [--tools NAME,...]` | Serve MCP on stdio ([MCP](transports.md#mcp)) |
| `setup APP -- PROGRAM [ARG...]`, `submit MANIFEST_JSON` | [Setup sessions](app-setup.md#setup-sessions) |
| `secret list`, `secret set KEY [VALUE\|-] [--delete]` | Secrets of the APP, inside its handler or a setup session; `-` reads the value from stdin |
| `return JSON`, `throw ERROR_JSON`, `fail REASON`, `update JSON` | Inside a handler process ([applications](apps.md#handlers)) |
| `handler subscriptions get`, `add JSON`, `set JSON`, `delete ID...` | Inside a handler process: [events that wake the handler](apps.md#subscriptions-a-handler-makes-for-itself) |

### call

`pappai call NODE METHOD [JSON] [--read PATH]... [--write PATH]... [--lease JSON|@FILE] [--timeout MS] [--restrict NODE]... [--stdin|--no-stdin] [--stdout|--no-stdout] [--tty|--no-tty] [--result FILE]`

- A required stream is always connected; an optional `stdin` or `stdout` when that descriptor is redirected; a terminal when the method declares one and stdin and stdout are TTYs, or with `--tty`. The CLI reads the method's declared streams with `help` first.
- With streamed stdout, `--result FILE` saves the result; without it, a result other than `null` or `{}` goes to stderr.
- `--read` and `--write` lend paths to the target for this call through a [lease for one call](leases.md#a-lease-for-one-call); `--lease` passes the lease object `{files?, rpc?, exec?, delegate?}` itself and combines with them.
- `--timeout MS` gives up earlier than the method's own [time limit](apps.md#calls-streams-and-events); `--restrict NODE` makes the call only if that node [may make it too](permissions.md#restricting-a-call).

### files

`files write PATH` reads the content from stdin and replaces the file; `--create` refuses an existing file, `--append` appends. `files read` writes the content to stdout. `mkdir -p` creates parents, `rm -r` and `cp -r` work recursively, `mv` and `cp` take `--overwrite`. Relative paths resolve from the current directory, and `--` ends the options.

Planned (from the design, not implemented): `discover SELECTOR --type T`, `call ... -- ARG...`, `subscribe` with several nodes and patterns, and a global `--limit JSON`.
