# Applications

An APP is configured with a manifest of the built-in controller: named **handlers** that run processes and the **features** they serve. The features are the APP's contract.

```json
{
  "handlers": {
    "reader": {"run": {"command": "/usr/bin/python3", "args": ["/app/reader.py"]}, "persistent": true, "autorun": true,
               "subscriptions": {"mail": {"node": "MAILBOX_ID", "events": "mail.received"}}},
    "export": {"run": {"command": "/app/export", "args": ["--format", "{{input.format}}"], "stdout": "json"}, "concurrency": 1}
  },
  "features": {
    "inbox.status": {"type": "method", "handler": "reader", "description": "Read the inbox status.", "readOnly": true},
    "inbox.export": {"type": "method", "handler": "export", "description": "Export the inbox.",
                     "schema": {"input": {"type": "object", "required": ["format"]}}},
    "inbox.changed": {"type": "event", "description": "The inbox changed.", "schema": {"data": {"type": "object"}}}
  }
}
```

Configure with `$.app.configure({manifest, baseVersion?})` (`baseVersion` is 0 for the first manifest) and read it with `$.app.manifest.get`. `$.app.contract.changed` reports a new contract: after `configure`, `pappai update`, and a stop, or a restart of the controller, that drops the run-time `update` layer. An APP is `unconfigured` until its first manifest, then `stopped` (reported by `$.lifecycle.changed`). Start and stop it with `$.lifecycle.start` and `$.lifecycle.stop`; `$.lifecycle.changed` reports `running`, `stopping`, `stopped` and `error`. `$.lifecycle.restart` stops and starts a running APP in one step; an APP that was stopped or failed is refused with `pappai.app_stopped`. Running processes keep the network and the secrets they started with, so restart the APP after granting `network` or changing a secret that a persistent handler uses (`$.secrets.set` then answers `restartRequired: true`). A new manifest restarts a running APP by itself. Calls to a stopped APP fail with `pappai.app_stopped`.

## Features and documents

Each feature has a `type` and a one-line `description`, and may have a `version` (a string; `help` shows `"1"` without one) and `doc` (markdown shown by `help` with `doc: true`):

| Type | Fields |
| --- | --- |
| `method` | `handler`, `readOnly`, `timeoutMs`, `streams`, `lease`, `schema: {input?, result?}`, `hints` |
| `event` | `schema: {data?}`, `hints` |
| `document` | Only `description`, `doc` and `version`: a section of the APP's help |

Names are dotted, and any feature may have children: a document `deploy` can introduce `deploy.run` and `deploy.finished`, and `help` shows only `deploy` until asked for `deploy.*`. A caller may pass `version` to `call`, and an APP to `publish`; a different version fails with `pappai.version_mismatch`. A call checks it against the manifest it actually runs with, so a configuration that changes the version while the call waits for its streams fails the call instead of running the newer method. Change the version when a method's input, result or meaning changes incompatibly. See [browsing a contract](workspace.md#browse-a-nodes-contract).

A method that takes files or rights for the time of a call declares `lease`: `true`, or a string that tells callers what to pass and why. `help` shows it, and the panel offers file access, and a button that lends all the permissions of the caller, only for such methods. A [lease for one call](leases.md#a-lease-for-one-call) passed to a method without it, or to a system method, fails with `pappai.invalid_input`. The declaration does not make the lease required: the handler finds `call.lent` empty and decides.

### Schemas and hints

pappai checks every input, result and event by `schema`, a JSON Schema of draft-07. A manifest with a schema that pappai cannot check is refused: also one with a `format` or a keyword that it does not know.

`hints` describe what pappai does not check, for the people and agents who read [`help`](workspace.md#browse-a-nodes-contract). The method checks such values itself:

```json
"schema": {"input": {"type": "object", "required": ["arguments"], "properties": {"arguments": {"type": "object"}}}},
"hints": {"input.arguments": {"format": "typescript", "content": "{ query: string; limit?: number }"}}
```

- A key is `input` or `result` of a method, `data` of an event, or a part of them such as `input.arguments`.
- `format` is any name, such as `json-schema`, `typescript` or `text`; `content` is a string or any JSON. A JSON Schema there may use any draft, and its references count from the hint itself.
- Where a hint and the schema disagree, the schema decides.
- The panel builds its form from a `json-schema` hint for a part of the input that the schema leaves open (only `type: object`). What breaks only the hint is a warning there and does not stop the call.

## Handlers

| Field | Meaning |
| --- | --- |
| `run` | `command` (a literal path), `args`, `env`, `cwd`, `stdin`, `stdout` (`json` or `text`: the result is the process output) and `tempFiles` |
| `persistent` | One long-running process receives calls and events on descriptor 3. Otherwise each call or event starts a process |
| `autorun` | Start the persistent process when the APP starts |
| `subscriptions` | `{ID: {node?, events?}}`: events that wake the handler. `events` is a name pattern, a list, or `{PATTERN: true or a JSON Schema}`, where the schema filters by the data of the event: `{"mail.received": {"properties": {"folder": {"const": "inbox"}}, "required": ["folder"]}}`. The APP needs the `events` permission on the source |
| `concurrency`, `queue` | Simultaneous calls (default 16 persistent, 4 per call) and waiting calls (default 100); a full queue fails with `pappai.queue_full` |
| `timeoutMs` | Time limit of a call including the queue (default 5 minutes, `null` for none). A feature's `timeoutMs` overrides it |
| `onFailure` | `"error"` moves the APP to `error` when a process fails; otherwise only the call fails |
| `inheritEnv` | `false` drops the [environment variables](environment.md) of the node; a list of names keeps only those. `run.env` is always set; its names use letters, digits and `_`, and the prefix `PAPPAI_` is reserved |

`tempFiles` are written by the controller into a fresh directory for each process, which becomes that process's `/tmp`, and are removed when it exits. A process with `tempFiles` therefore does not see the APP's shared `/tmp`. Environment variables never appear on a command line.

A method ignores a stream it does not declare. Events that start per-call processes share the handler's concurrency, queue and timeout; an event that finds the queue full is dropped, and stopping the APP ends these processes too.

A per-call process returns its result with `pappai return JSON` (the value as given, `null` included) or `pappai throw ERROR_JSON`, through `run.stdout`, or by its exit status: 0 gives `{}`, anything else `pappai.failed` with `data.exitCode`. A method cannot return an error code starting with `pappai.`. A result that does not match `schema.result` fails with `pappai.invalid_result`.

`call` holds `id`, `method`, `from` (the caller, or the lessor of a lease), `lease` (the lease the caller acts through), `holder` (who used it), `createdBy` (who created it: the lessor itself or an administrator acting for it), `tag` (the [mark](leases.md#working-through-a-lease) a holder put on its connection), `lent` (the [lease given to this call](leases.md#a-lease-for-one-call)), `restrictedBy`, `streams` and `terminal`; the lease fields are `null` without a lease.

`call.restrictedBy` lists the nodes with whose rights the caller [restricted the call](permissions.md#restricting-a-call): `[{id, type, lessor?}]`, `[]` for none, `lessor` for a lease. pappai has checked that each of them may call the method with this input, but it does not know rules of the APP's own. An APP that decides by `call.from` or `call.lease`, for example shows a caller only its own records, must apply the same decision to every node in this list, and refuse the call if one of them would be refused. An APP that leaves its access to permissions can ignore the field.

Stopping the APP, cancelling a call or a call timing out stops a per-call process with SIGINT, then SIGKILL after 10 seconds; a stopped APP's persistent processes get their channel closed and the same signals.

A persistent process reads `{id, method, params: {input, call}}` lines on descriptor 3 and answers `{id, result}` or `{id, error}`. It also receives `{"method": "$.event", "params": {name, from, data, subscriptionIds}}` and `{"method": "$.cancel", "params": {id}}`. When it exits or closes descriptor 3, its pending calls fail and a later call starts it again; a handler that exits with an error five times in a minute moves the APP to `error`. An answer is one line of at most 16 MiB with `id` as its first field and then `result` or `error`: a longer one fails only its call, with `pappai.invalid_result`. Send large data to [stdout](#calls-streams-and-events) or to a file. On the same channel the process can send operations: `publish`, `call`, `update`, `fail` and others.

Every handler process can use `/run/pappai/rpc.sock` as the APP. From there it may run `pappai update JSON` (change handlers and features until the APP or the controller restarts), `pappai fail REASON` (move the APP to `error`) and `pappai secret set KEY [VALUE|-] [--delete]` or `pappai secret list`. `$.secrets.set` answers `restartRequired: true` when a running persistent process substituted that secret at its start.

## Subscriptions a handler makes for itself

A handler process can subscribe its own handler while the APP runs, without naming it and without a permit for the operation (receiving an event still needs `events` on its source):

| Operation | Meaning |
| --- | --- |
| `handler.subscriptions.add`, `set` | `{subscriptions: [{id, node?, events?}]}`: add some, or replace all |
| `handler.subscriptions.delete` | `{ids: [...]}` |
| `handler.subscriptions.get` | `{subscriptions}` |

They work on descriptor 3 and on `/run/pappai/rpc.sock`; in a script use `pappai handler subscriptions get | add JSON | set JSON | delete ID...`. A matching event wakes a persistent handler whose process has ended, and starts a process of a per-call handler.

They last until the APP stops or restarts (a restart of the controller included), not until the process ends. pappai does not store them: keep your list yourself and add it again when the process starts, with `autorun: true` so that it does start. The subscriptions of the manifest are separate: these operations neither show nor change them, and an ID used there is refused. `subscriptions.*` without the prefix belongs to one connection and ends with it.

## Sleep until the next event

A persistent handler that has nothing to do may end; the next event or call starts it again. An event sent just before the exit would be lost, so announce the exit first with `handler.sleep({restart?, timeoutMs?})` on descriptor 3:

```js
await rpc('handler.sleep');   // events and calls that come from now on wait for the next process
await finishTasks();          // call, publish and answers to accepted calls still work
process.exit(0);
```

- Everything sent earlier arrives before the answer to `handler.sleep`: handle it before the exit. Nothing new comes after the answer, except `$.cancel` and answers to your own operations.
- The next process starts after the exit, when something waits for it. `restart: true` starts it in any case.
- A process that does not end within `timeoutMs` (default 60000, `null` for no limit) is stopped.
- A waiting call keeps its own time limit. Up to 1000 events wait; later ones are dropped and the controller logs it.
- A sleep cannot be undone, and the connection's own `subscriptions.*` end with it. A call to a method of the same handler waits for the next process, so do not wait for its answer before the exit.

## Substitutions

Substitutions work only in `run`. A string is a template: `"--name={{input.name}}"`; a template takes strings and numbers only, and any other value fails the launch with `reason: "substitution"`. `{"$": "input.list", "spread": true}` passes a list as separate arguments, `join` joins it, `json` serializes a value and `default` covers a missing one, a secret that is not set included. `{"$lit": …}` is taken literally (with `replace: {NAME: substitution}` it fills only the `{{NAME}}` placeholders of its text), `{"$json": …}` builds a JSON value, and `{"$opt": [...]}` is a group of arguments that disappears when a value is missing (a value of the wrong type still fails the launch). Namespaces: `input`, `call`, `event`, `app` (`id`, `name`), `manifest` (the effective manifest, including `update` layers) and `secret`. Secrets cannot appear in `args`; pass them through `env`, `stdin` or `tempFiles`.

## Secrets

`$.secrets.set({key, value})` stores a secret and `null` deletes it. `$.secrets.list` returns keys and change times. Nothing reads a secret's value except a substitution at launch; a missing secret without a `default` fails the launch with `reason: "secret_missing"`.

## Calls, streams and events

`call` runs a feature after checking the caller's `methods` permission and the input schema. A caller without the permission gets `pappai.permission_denied` whether or not the node exists or is an APP. A feature can declare `streams: {stdin, stdout}` as `optional` or `required`. The caller adds `streamKey` and `streams` to `call` and opens one connection per stream, as with [`run`](processes.md#pappai-run). A persistent process reaches the caller's stream by connecting to its socket with `{"stream": {"call": CALL_ID, "channel": "stdout"}}`; only the process that received the call can, not other processes of the APP. `pappai call` connects required streams always, and optional ones when the corresponding descriptor is redirected; `--result FILE` saves the result when stdout carries data; without it, a result other than `null` or `{}` goes to stderr. `cancel({id})` cancels an outstanding call with `pappai.cancelled`.

The method's `timeoutMs` limits a call. A caller that wants to wait less passes its own `timeoutMs` in `call` (milliseconds, waiting in the queue and for streams included): the shorter of the two applies, so a caller never prolongs a call. Either way it fails with `pappai.timeout`. System methods answer at once and take no notice of it.

An APP publishes an event of its contract with `publish({event, data, to?})`; the data must match `schema.data`, and `to` [limits the receivers](#who-receives-an-event). `pappai publish EVENT [JSON] [--to SELECTOR]` and `pappai subscribe [NODE [PATTERN]]` do the same from the command line.

### Who receives an event

A node receives an event when it has subscribed to it and its [permissions](permissions.md) (`events`) allow it. `to` narrows this further to the nodes of a [selector](permissions.md#node-selectors), relative to the publisher; it gives nobody a right to the event.

A [lease](leases.md) is a receiver of its own: what works through it is addressed by the ID of the lease, not of its lessor, and needs an `events` rule in the lease's `rpc`.

| `to` | Receivers |
| --- | --- |
| `APP` | Handlers and connections of the APP, not its leases |
| `LEASE` | Whoever works through that lease, not its lessor or the holder itself |
| `[APP, LEASE]` | Both |
| `[APP, "APP/*"]` | The APP and its direct children, all its leases included |

To answer the sender of a call later, publish to `call.lease ?? call.from`: `call.from` of a call through a lease is the lessor. If the event concerns data of one receiver only, always give `to`, since anyone with the right to the event may subscribe to it.

## Terminals

A feature with `streams: {terminal: "optional" | "required"}` can run on a terminal. The caller adds `terminal: {rows, cols, pixelWidth?, pixelHeight?}` and the `terminal` stream to `call`; the handler process then runs on a PTY whose bytes travel on that stream, and `call.terminal` holds the size. `resize({id, rows, cols, pixelWidth?, pixelHeight?})` with the request ID changes the size. The size of the whole terminal in pixels, both fields together, is what programs need to draw images; without it the program reads zeros. A required terminal without one fails with `pappai.terminal_required`. A terminal call has no default time limit. `pappai call … --tty` uses the current terminal. In a terminal that was opened in the panel, `upload` and `download` ask [the browser of the caller](terminal.md#files-between-the-terminal-and-the-browser). See [terminals](terminal.md).

Planned: terminals for persistent handlers (a terminal call to one fails with `pappai.invalid_input`) and methods shown in the panel as a sandboxed iframe (`display: "iframe"`).

## Setup sessions

`pappai setup APP -- PROGRAM` runs a configurator with a setup lease that reaches the APP's files and secrets and can submit its manifest. See [setup sessions](app-setup.md#setup-sessions).

## HTTP

One persistent handler may declare `http: true`. It creates and listens on the unix socket `/run/pappai/http.sock`. While the APP holds the `http` permit, it is published on its own host: `apps.host` from the [configuration](deploy.md#configuration) with `{id}` replaced by the APP's node ID, for example `https://pappai-app-0a1b2c3d-….example.eu/`. `$.app.http.get` returns that `url`, or `null` without the permit or without `apps.host`. The APP itself needs no rule to learn it: `me` shows the same `url`. The address follows the node ID: a clone gets a new one, a move keeps it. A request wakes the handler of a running APP and waits up to 10 seconds for the socket; a stopped APP or a missing socket answers 503. A host that names no APP, a node that is not an APP, or an APP without the permit all answer the same 404; an APP with the permit but no HTTP handler answers 404 saying so. A client that goes away cancels the request to the APP; an APP that fails after sending its headers cuts the client's response. Deleting the APP removes its socket directories. Access is public: the panel's session cookie and `Authorization` are removed before the request reaches the APP. Each APP is its own origin, so its cookies, storage and WebSockets work as on any site, and its pages cannot act as the panel or as another APP. The controller moves the socket the handler created into a directory the APP cannot reach before connecting, and refuses anything that is not a socket. A handler that binds its socket again, such as a development server that reloads, is taken over again: a newly created socket replaces the old one. A socket that refuses connections, such as one bound but not yet listening or one whose server just stopped, is tried again every 50 ms within the same 10 seconds, and a new socket offered meanwhile takes its place.
