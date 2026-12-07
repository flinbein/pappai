# Process Runner

Each configuration can declare temporary triggers and named permanent processes. The runner schedules work inside the APP instance. The controller checks method and event permissions and validates the public feature contract.

## Configuration

```json
{
  "inbox": {
    "settings": {
      "cwd": "/workspace",
      "queue": {"slots": 4},
      "features": {
        "inbox": {"type": "document", "description": "Operations on the inbox."},
        "inbox.status": {"type": "method", "description": "Read the inbox status.", "version": "1"}
      },
      "persistent": {
        "reader": {
          "command": "/workspace/inbox-server",
          "autorun": true,
          "methods": ["inbox.status"],
          "subscriptions": {"mail": {"node": "mailbox-id", "events": "mail.received"}}
        }
      },
      "triggers": [
        {
          "events": {"mail.received": {"type": "object", "required": ["text"]}},
          "node": "mailbox-id",
          "run": {"command": "/workspace/index-mail"},
          "input": {"stdin": {"from": "parameters", "select": "/data"}}
        }
      ]
    }
  }
}
```

Each advertised method has one handler. Every matching event trigger can schedule a launch. A named process wakes for a bound method or a matching baseline subscription. `autorun` starts the process without an input record. A process designated with `http: true` owns the [APP HTTP socket](../manifest-http.md). The HTTP proxy does not wake it.

Temporary executions share the configured slot limit. Waiting work is bounded to 100 records per APP. Temporary work is selected by descending priority and then arrival order. A full queue rejects calls that cannot be assigned immediately and drops new events that would have to wait.

## Process RPC and stdio

The `PAPPAI_PROCESS_SOCKET` environment variable points to the executor's Unix socket. Send and receive one JSON object per line. A process can send APP RPC requests on the same connection. Reply IDs are scoped to this executor.

```jsonl
{"from":"chat-agent","id":"call-7","method":"inbox.status","data":{}}
{"id":"call-7","result":{"unread":2}}
{"from":"mailbox-id","id":"event-8","event":"mail.received","data":{"text":"Hello"},"subscriptionIds":["mail"]}
{"id":"request-1","method":"publish","params":{"event":"inbox.changed","data":{}}}
{"id":"request-1","result":{}}
```

Run `process.subscriptions.get` on this connection to read the current subscription map. Use `process.subscriptions.set` with `{"subscriptions":{...}}` to replace it. Each event arrives once per executor with the IDs of all matching subscriptions. A restart of the process restores the manifest defaults. An event that starts a temporary process follows the trigger's input settings. That process can receive later events through its own subscriptions.

A trigger can set `input.stdin` to a literal, a Pattern, or an array of literals and Patterns. The runner concatenates the expanded values, writes them to stdin and closes it. `input.rpc: true` sends the triggering record through the socket. Arguments and environment values can use the same Patterns.

A JSON method can return `{"stdout":"text"}`, `{"stdout":"json"}`, or respond over RPC by selecting `"rpc"` in `response`. CLI methods can use `"stdio"` to attach the client directly, or `"rpc"` to open response channels with `pappai response`. A process can obtain the call ID from an incoming RPC record or a Pattern such as `{"from":"parameters","select":"/id"}`. See [streaming methods](../terminal-cli.md#streaming-methods).

The legacy manifest shape continues to use the original stdin/stdout JSONL protocol. Use the named configuration dictionary for new APPs.

## Starting the sandbox

Linux process executors always use bubblewrap. A fully unrestricted APP receives writable /workspace and private /tmp. Its system directories remain read-only. A failed sandbox launch fails the assignment.

A sandboxed executor can invoke the installed `pappai` command as the APP. Use `pappai -r NODE_ID run PROGRAM` to start a subprocess under both nodes' permissions. Add `--with-rpc` before `run` when the child needs to call the controller. [CLI and sandbox semantics](../terminal-cli.md#command-options)

The Linux runner builds mounts from the APP's allowed paths and exclusions. An explicit file grant requires an existing absolute path without symbolic links. The sandbox gets new `/proc` and `/dev` mounts, the APP's private directory as `/tmp`, and read-only system directories `/bin`, `/sbin`, `/lib`, `/usr` and `/etc` subject to masks. Selecting a working directory does not grant access to its contents. With network access denied, the process gets a separate network namespace.

The host limits process lifetime when `maxLifetimeMs` is set. On shutdown it sends SIGINT, then SIGKILL after 10 seconds. If the host crashes, bubblewrap and the PID namespace terminate sandboxed processes. Each runner host belongs to one controller.

## Linux tests

Alpine requires Node.js 24 or later, the project dependencies and bubblewrap. The following checks were verified on Docker Desktop with Linux containers.

- With `--cap-add SYS_ADMIN --security-opt seccomp=unconfined`, set `PAPPAI_TEST_BWRAP=1` and run `node --test tests/runner.test.ts tests/runner-loss.test.ts` from the project directory. The tests check a single-file mount, a hidden sibling file, a separate network, denial of access to working-directory contents and the effect of a shared runner crash.
- Under ordinary Docker restrictions that prevent namespace creation, set `PAPPAI_TEST_BWRAP_DENIED=1` and run `node --test --test-name-pattern "failed OS" tests/runner.test.ts`. The test expects isolation to fail and the worker to produce no reply.

The required Docker options depend on host policy. The test container includes the `tests/` directory, which is excluded from the released application image.
