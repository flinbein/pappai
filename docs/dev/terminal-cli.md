# Terminal CLI

The container installs `pappai` at `/usr/local/bin/pappai`. A sandboxed shell connects to the Unix socket mounted at `/run/pappai/terminal.sock`. The controller binds the caller identity and file view to the listening endpoint. Commands and their descendants share that endpoint. Each request from a web sandbox requires a valid browser session. The CLI prints JSON results on stdout and sends errors to stderr with a nonzero exit status.

The built-in process runner also mounts this socket in each sandboxed APP executor. From that process, `pappai me` returns the APP, and `pappai run` starts a child inside the executor's filesystem and network limits. The socket is specific to one executor and closes when it exits. The APP can continue to use its usual JSONL protocol in parallel.

| Command | Operation |
| --- | --- |
| `pappai me` | Return `{id,parentId,type,name}` for the effective caller. The workspace has a null parent. Available on every RPC socket. |
| `pappai mcp [OPTIONS]` | Serve the workspace MCP tools over stdio for the effective caller. |
| `pappai checkPermissions JSON` | Check a concrete action against the current permissions. See [permission checks](../permissions.md#checking-and-narrowing-permissions). |
| `pappai call NODE METHOD [JSON]` | Call a method with JSON data. The default input is `{}`. |
| `pappai help [--schema] [--doc] NODE [FEATURE]` | Request help. Flags include the schema and documentation when available. |
| `pappai discover [JSON]` | Request the visible node directory. The current operation lists all visible entries. |
| `pappai emit EVENT [JSON]` | Publish an application event as the effective caller. |
| `pappai cli [--terminal|--pipe] NODE METHOD [JSON]` | Open a method in terminal or pipe mode with JSON input. Terminal mode is the default. |
| `pappai cli NODE METHOD -- [ARG ...]` | Supply `{"args":[...]}` as feature input. The feature must accept this input shape. |
| `pappai run PROGRAM [ARG ...]` | Start a separate bubblewrap process. Everything after `run` is the program and its literal arguments. |

## Command options

Place wrapper options **before the command**. `-u NODE_ID` (or `--as`) selects a working USER, APP or TEAM through the local administrator socket. `-r NODE_ID` (also `--restrict` or `--restrict-to`) adds a permission subject while preserving the caller identity. Repeat it to require every named subject's effective permission. `--permissions JSON` adds another ordered permission list. Restrictions on the parent socket remain active. For checks on a new foreign subject, the caller needs `checkPermissions` on that node.

```sh
pappai -u IVAN_USER me
pappai -r IVAN_USER discover
pappai -r IVAN_USER call TELEGRAM_APP telegram.sendMessage '{"chatId":42,"text":"Ready"}'
pappai --permissions '[{"node":"SUPPORT_TEAM/**","discover":true}]' help SUPPORT_APP
pappai run node -e 'console.log(process.version)'
pappai -r IVAN_USER --with-rpc run pappai discover
```

`run` starts with a fresh temporary directory and a small environment. When the caller has unrestricted filesystem access, a plain `run` uses the standard read-only runtime mounts and private `/tmp`. A file grant can make a project directory available. The child keeps the caller's working directory when it is present in the child sandbox and falls back to `/tmp` otherwise. In a sandbox, a working subdirectory beneath the parent's private `/tmp` can serve as the shared task directory. Keep unrelated files outside that subtree. The child uses a PTY for an interactive terminal. With redirected input or output it preserves binary stdin, stdout, stderr and the command's exit status.

By default the child has no RPC socket. `--with-rpc` passes a separate socket representing the parent's identity and all inherited limits, including any PROFILE action's permitted method and target. The controller checks current permissions on every RPC and before each new process launch. Already-running processes retain their filesystem mounts and network namespace until exit. These rules also apply to processes started by a child.

The terminal launcher pins filesystem grants by descriptor before starting bubblewrap. A read-only directory can contain a separate writable grant. A nested overlay requires a stable destination. The launcher rejects overlays beneath writable mounts and paths whose intermediate directory the enclosing caller can rename. Give writable data its own directory when a sibling must remain private.

An ordinary manual WebSocket launch accepts `{argv,env?,cols?,rows?}` or the older `{command,cols?,rows?}`. The Python bridge passes the argument array directly to exec. It splits the legacy command with POSIX quoting. Environment overrides apply only to the requested program. The controller reserves names starting with `PAPPAI_`.

A feature launch accepts `{cli:{node,method,input},cols?,rows?}`. The controller checks the caller's method grant and asks the runner to prepare the action. It pins each approved regular file by descriptor and mounts that inode read-only at `/run/pappai/cli/0`, `/run/pappai/cli/1`, and so on inside a new sandbox. An unrestricted caller's action receives the standard read-only system mounts, private `/tmp` and network access. The optional forced sandbox of an ordinary unrestricted shell also restricts its nested actions' network access. For a restricted caller, the caller's sandbox determines filesystem and network access.

The runner's `@cli.prepare` reply can include `calls: ["setup", "status"]`. Each name grants one method in this runner's namespace on the target PROFILE, subject to the caller's current permissions. Actions with calls can also use `me` and `run`. An empty list omits the socket. When omitted, the list defaults to empty except for the existing `authorize` feature, which defaults to `setup` and `status`. Action sockets reject nested CLI feature launches, impersonation and unrelated RPC.

`PAPPAI_CLI_TMP` names a unique writable directory within the action's `/tmp`. Its backing directory lives under the controller's `/run`. Another sandbox sharing the USER's private temporary directory sees only an empty mount point. A profile import uses the caller's actual mounted scratch directory and intersects the launching file permissions with current USER permissions. The controller removes the scratch contents after the process exits, including when it kills an action on disconnect.

Running `pappai cli` from a shell forwards the nested PTY's bytes, terminal size and exit status through the current terminal. The client restores the outer terminal's attributes on completion. One web connection supports up to four nested action levels and sixteen simultaneous processes or preparations. Closing the terminal revokes its brokers, cancels pending requests and terminates its children.

The Linux controller running as root also listens at `/run/pappai-admin/rpc.sock` in a root-owned directory with mode 0700. This directory is outside sandbox mounts. The CLI uses that endpoint in a direct container shell. Its default caller is the workspace (`~`). The controller logs local administrative operations with their effective caller. Each sandbox broker rejects the identity override on the server. Neither endpoint requires environment credentials.

Run the Linux PTY and broker tests inside the pappai image with namespaces enabled and `PAPPAI_TEST_BWRAP=1` using `node --test tests/terminal.test.ts tests/terminal-cli.test.ts tests/profile-cli.test.ts`.

## Local MCP

Configure a stdio MCP client with command `/usr/local/bin/pappai` and arguments `["mcp"]`. The controller serves the same tool catalog as the [HTTP endpoint](../http-mcp.md). Start with `pappai_discover`, use a returned node ID with `pappai_help` to inspect a method's schema, then invoke it with `pappai_call`. An APP method can receive delegated paths in the call's `read`, `write` or `create` lists. The controller uses the caller's mounted view, including its private temporary directory.

On the local administrator socket, `pappai mcp` acts as the workspace. Use `pappai mcp -u USER_ID` to select an active USER. A sandbox socket supplies its own identity. The controller checks inherited restrictions and current grants for each tool call. Both `pappai -r TEAM_ID mcp` and `pappai mcp -r TEAM_ID --permissions JSON` narrow the session. A PROFILE action keeps its original method and target restrictions.

Each invocation owns its stream handles. Closing the client's stdin terminates its socket connection, pending reads and streams. Set `PAPPAI_RPC_SOCKET` to select an explicit socket. If that socket is unavailable, the CLI reports the error on stderr and exits.

## Streaming methods

An APP method with `terminal: true` uses a PTY. With `pipe: true` the caller can exchange independent byte streams. A method can offer both. Each call validates the method permission and input schema. For example, `pappai cli --pipe APP_ID convert '{"format":"png"}' <input.bin >output.png` passes a binary file, writes the result to disk and leaves diagnostics on stderr.

A process feature can declare a separate command. The controller resolves its arguments and environment for each call, then runs the command with the APP's identity. This feature binds an input field and the controller-assigned caller to separate arguments.

```json
{
  "type":"method","version":"1","description":"Print the report label and caller.",
  "pipe":true,"terminal":true,
  "schema":{"input":{"type":"object","required":["label"],"properties":{"label":{"type":"string"}}}},
  "command":{"command":"/usr/bin/printf","args":["%s %s\n",{"from":"parameters","select":"/input/label"},{"from":"parameters","select":"/caller"}]}
}
```

Without a separate command the assigned executor receives a queue item with `id`, `from`, `method`, `data` and `streamMode`. Only that executor can open the call's response channels. Read geometry with `pappai response "$id" term`. Add `--watch` to print updates as JSON lines. The first working channel or successful `exec` accepts the call. Use `stdin` for a single reader and `stdout` or `stderr` for sequential writers. Closing a writer leaves the call open. Finish with `exit CODE`. Before accepting, use `return JSON` or `throw JSON` for an immediate result. An executor can run `pappai response "$id" -r NODE --with-rpc exec PROGRAM ARG ...` to connect all child channels and use its exit status. The child inherits the restricted RPC context.

A manual terminal WebSocket accepts `{cli:{node,method,input,mode,stdin,stdout},cols,rows}`. Pipe calls select `keyboard` or `file` for stdin, and `screen` or `download` for stdout. The server supplies a one-use `stdinUrl` after the receiver opens input. POST raw `application/octet-stream` bytes with the same browser session. Fetch `stdoutUrl` to download bytes as they arrive. Closing the WebSocket cancels the call and unfinished HTTP transfers. The screen uses binary messages with rendered-byte acknowledgements. Send `{"eof":true}` to close keyboard input.
