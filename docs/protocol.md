# Protocol

Every pappai transport carries the same messages, one JSON object per line (one per frame on a web socket). See [transports](transports.md) for where to connect and which identity a connection has.

## Messages

A request is `{id, method, params}`; the reply is `{id, result}` or `{id, error}`. A message without `id` is a notification. There is no `jsonrpc` field; the ID is a string or a number. A line longer than 16 MiB, or one that is not a valid message, gets a `pappai.invalid_request` reply with `id: null`; the long line also closes the connection.

An error is `{code, message?, data?}`: `code` is snake_case, `message` English text. Controller codes start with `pappai.`, and a method cannot return such a code itself:

| Code | Meaning |
|---|---|
| `invalid_request`, `invalid_input` | A malformed message or input; `data.path` names the offending field where known |
| `not_found`, `permission_denied` | Unknown or not allowed; a caller without rights cannot tell the two apart for nodes it cannot see. A call of a method that is not in the [help](workspace.md#browse-a-nodes-contract) which the caller may read says so in its message, with a near name if there is one |
| `conflict` | A stale `baseVersion` |
| `version_mismatch` | `call` or `publish` named a `version` other than the feature's; `data.version` is the current one |
| `app_stopped`, `queue_full`, `timeout`, `cancelled`, `failed`, `invalid_result`, `terminal_required` | Calls to APPs; `failed` carries `data.reason` for launch failures (`key_missing`, `unsafe_path`, `exclude_missing`, `env`, `substitution`, `secret_missing`, `memory`, …) |
| `lease_suspended`, `lease_revoked` | Work through a [lease](leases.md) |
| `file_exists`, `not_empty`, `wrong_type`, `io` | [File operations](files.md#file-operations) |

## Built-in operations

These are methods of the connection itself, not of a node:

| Operation | Purpose |
|---|---|
| `me` | `{id, type, name, url?, lease?, holder?, tag?}` of the connection's identity; `url` is the public address of an [APP](apps.md#http) with the `http` permit |
| `discover`, `help`, `checkPermissions` | [Find nodes and features](workspace.md#finding-nodes-and-features), [check an action](permissions.md#checking-permissions) |
| `as({node, tag?})` | Switch the connection to a lease it holds, optionally under a [tag](leases.md#working-through-a-lease); an owner connection may switch once to any node |
| `call({node, method, input?, version?, lease?, timeoutMs?, restrictPermissions?, streamKey?, streams?, terminal?})` | Call a system method (`$.…`) or an APP feature ([calls](apps.md#calls-streams-and-events)); a `version` other than the one `help` shows fails with `pappai.version_mismatch`, an unknown field with `pappai.invalid_input` |
| `cancel({id})`, `resize({id, rows, cols, pixelWidth?, pixelHeight?})` | Cancel a call or resize its terminal, by request ID; a size may follow the request at once, before its streams connect |
| `publish({event, data, to?, version?})` | Publish an event of the caller's APP contract, optionally only [to some nodes](apps.md#who-receives-an-event) or checking its version |
| `run({argv, cwd?, env?, rpc?, forward?, terminal?, streamKey, streams})` | Start a process in the identity's sandbox ([`pappai run`](processes.md#pappai-run)) |
| `subscriptions.add`, `set`, `delete`, `get` | Manage the connection's subscriptions: `[{id, node?, events?}]`. `events` takes the same forms as in [permissions](permissions.md), a JSON Schema for the event's data included |
| `files.*`, `files.batch.*` | [File operations](files.md#file-operations) and [batches](files.md#batches) |
| `account.*` | [Your own account](accounts.md#your-own-account), on web connections only |

A handler's own socket and channel add `return`, `throw` (per-call processes), `fail`, `update`, `handler.subscriptions.*`, `secret.set` and `secret.list`; the channel of a persistent handler also has `handler.sleep`; a setup lease adds `submit` ([applications](apps.md)).

An event arrives as the notification `{"method": "$.event", "params": {name, from, data, subscriptionIds}}`. Events are delivered at most once, in order per source, and one event matching several subscriptions arrives once with all their IDs. System events of leases (`pappai.lease.*`) reach holders without a subscription.

## System interfaces

System methods are called with `call` on a node; their names start with `$.`. An interface is the same on every node type that supports it. `get`, `state` and `list` are read-only. In [`help`](workspace.md#browse-a-nodes-contract) each interface is a document at version `"1"` with a description and a `doc`, and its methods and events are listed below it with one-line descriptions, input schemas and event data schemas (the table lives in `INTERFACES` in `src/system.ts`). For `$.permissions.set` and `$.app.configure` the input schema describes the permission rules and the manifest in full (`src/setting-schemas.ts`) so clients can build forms; the controller still checks values with its own rules, which also cover what a schema cannot say.

| Interface | Nodes | Methods | Event |
|---|---|---|---|
| `$.node` | all | `get`, `set`, `delete`, `move`, `clone` (rights checked by `$.new.move` and `$.new.clone`) | `created`, `changed {fields}`, `deleted` |
| `$.new` | `X/+` | `team`, `user`, `app` (workspace and TEAM), `lease` (APP and USER), `move`, `clone` | — |
| `$.lifecycle` | APP, USER, LEASE | `get`, `start`, `stop`, `restart` (APP) | `changed {status, reason?}` |
| `$.permissions` | TEAM, USER, APP, LEASE (`rpc`) | `get`, `set` | `changed` |
| `$.files` | WORKSPACE, TEAM, USER, APP, LEASE | `get`, `set`, `state` | `changed` |
| `$.env` | WORKSPACE, TEAM, USER, APP | `get`, `set`, `state` | `changed` |
| `$.limits` | TEAM, USER, APP, LEASE | `get`, `set`, `state` | `changed` |
| `$.members` | TEAM | `get`, `add`, `remove`, `set` | `changed` |
| `$.memberships` | TEAM, USER, APP | `list` | `changed {group, action}` |
| `$.access` | all | — | `changed` |
| `$.secrets` | APP | `list`, `set` | `changed {key}` |
| `$.app` | APP | `get`, `manifest.get`, `configure`, `setup`, `http.get` | `manifest.changed`, `contract.changed` |
| `$.lease` | LEASE | `get`, `set`, `holders.add` | `changed` |
| `$.accounts` | `~` | `list`, `get`, `create`, `link`, `delete`, `revoke`, `setEmail`, `setOwner` | `changed {account}` |

`set` replaces the whole value; pass `baseVersion` from `get` to fail with `pappai.conflict` instead of overwriting a concurrent change.
