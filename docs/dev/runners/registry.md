# Runner registry

Manage runners through workspace methods (`node: "~"`). Installation changes require an administrator USER or local workspace administrator. A fully trusted APP may list installations. Runner code executes with the controller's privileges. Install only trusted modules and keep their files accessible after container restarts.

| Method | Result |
|---|---|
| `$.runners.list({})` | Lists installed names, active and previous entrypoints, preparation source (when available), settings schema, enabled state and availability. |
| `$.runners.add({name,entrypoint})` | Starts a module inside its named private directory and registers its declared contract after the host reports readiness. |
| `$.runners.restart({name,entrypoint?})` | Stops the old workers and waits for the selected host to become ready. A failed replacement restarts the previous working version. A successful restart publishes `$.app.restarted` for affected running APPs. |
| `$.runners.disable({name})` | Stops the runner and moves affected running APPs to `error`. |
| `$.runners.enable({name})` | Starts a disabled runner. The operator starts APPs that are in `error`. |
| `$.runners.delete({name})` | Stops the runner and removes its registration and dedicated installation directory. The built-in `process` runner can be disabled. |

The controller tracks outstanding calls and the runner schedules their execution. A runner host crash fails calls that depend on the lost host. Routing between runners continues for available APPs. Prepare and activate updates through the [workspace installer](install.md). Re-adding the original name allows the operator to start its existing APPs again.

## APP settings and contract

A manifest is a dictionary of named configurations. An APP runner declares `appInstances: true` and supplies a strict `runConfigurationSchema` for an entry containing `settings`. Object schemas with fixed fields reject additional properties. A dictionary such as environment variables uses a schema for its values. The controller validates the template before substituting Patterns. The installed name and configuration name are stored together and checked on each launch. [Named manifests and Patterns](../named-manifests.md)

Runners can register without APP instance support to provide administrative or PROFILE methods. Only APP-capable runners are offered when selecting a runner for an APP.

Publish optional Markdown in `manifestDocumentation` in the `runnerReady` payload. Document routing, field interactions and requirements checked at selection or startup. Include working configuration examples in `runConfigurationSchema.examples`. On an APP, `$.app.manifest.getSettingsSchema` returns the schema for `settings` and the authoring guide. The guide also includes the installed runner name, the manifest structure and any runner-supplied option declarations. The runner receives settings and resolved option values separately.

## IPC messages

Runners can advertise `appInstances: true` to accept settings for dictionary configurations. Optional `configurationOptions` on the runner declaration use the same format as a configuration's `options`. The controller calls `@instance.configure` before marking the APP as working. The request supplies the APP ID, configuration settings and resolved options, and the APP sandbox. Shared profile connections include the authorization source and the selected chain's MCP policies.

The controller sends admitted events as `@instance.event` and admitted calls as `@instance.call`. A call carries the request ID, deadline and input. The controller validates the response against the output schema captured when the call began. `@instance.cancel` refers to the same ID. A runner that advertises `appExecutorSnapshot: true` handles `@instance.state` and returns `null` or a snapshot with `active` and optional `slots`, `queue` and `restarting`. The controller reads the snapshot on demand. `@instance.stop` releases the instance. Event publication succeeds independently of runner handling.

The controller opens the module with Node.js `fork()`. The host receives messages through `process.on("message", …)` and replies through `process.send({type,payload})`. Control IPC is separate from user process I/O. The host must enforce the supplied sandbox constraints or report launch failure.

| Controller → host | Action |
|---|---|
| `{type:"runnerCall",id,method,data}` | Invoke an instance or administrative operation. The host replies with `runnerReply`. |
| `{type:"response",id,requestId,response}` | Deliver the result or error from a worker's outgoing request. |
| `{type:"close"}` | Stop the host and its instances. Close IPC after completing cleanup. |

| Host → controller, with `payload` fields | When to send |
|---|---|
| `runnerReply {id,result}` or `{id,error}` | Complete the operation identified by the original `runnerCall`. |
| `instanceExecutor {appId,instanceId,id,cwd,...}` | Reserve an executor and obtain its scoped launch context before starting it. |
| `request {appId,workerId,id,method,params}` | The worker initiates an RPC with its own permissions. It will receive a `response` under its local request ID. |
| `exit {appId,id,issue?,startFailed?,stopFailed?}` | The worker has exited. The error fields distinguish launch failure from an unconfirmed stop. |

[External host test with a custom schema](../../../tests/custom-runner.test.ts) · [Built-in process runner](process.md)

Newly registered hosts receive `PAPPAI_RUNNER_NAME` and `PAPPAI_RUNNER_DIR`. Within 15 seconds, send `{type:"runnerReady",payload:{runConfigurationSchema,appInstances,appExecutorSnapshot,kind,methods}}`. Provide the entry schema and declare `appInstances: true` if the host handles APPs. Administrative methods declare descriptions and optional input and output JSON schemas. The controller exposes them on the workspace as `runners.<name>.<method>` and checks full administrative permissions on each call. It sends `{type:"runnerCall",id,method,data}` with the local method name. Respond with `{type:"runnerReply",payload:{id,result}}` or `{type:"runnerReply",payload:{id,error}}`. Report readiness before starting a long tool download.

The host announces relative PROFILE method names in a `profileMethods` message. The controller prefixes them with the registered runner name, checks permits and sends `profileCall` to the same host. A `profileRead` with an open call ID and a path requests up to 1 MiB from the caller's filesystem view. A `profileFile` reply carries the contents as base64 over IPC. Completion, cancellation, timeout or loss of the host ends the right to read again. [External runner example](codex.md)

Use `persistentAppMethods` in the readiness payload for control methods on named persistent APP configurations. They are callable while the APP is busy or stopped and do not start an executor. The controller checks the caller's method permit and invokes `@app.call` with `{appId,method,data}`. A method can declare `settingsKeys` to receive selected resolved manifest values in `settings`. Values requiring work-item parameters are omitted. Include only settings that the method can safely expose to its callers.

Declare events that a persistent host publishes in `persistentFeatures`. A host can send `{type:"appEvent",payload:{appId,event,data}}` after committing a change. The controller checks the installed runner, APP configuration and event schema. Delivery observes the recipients' ordinary event permissions.

Use `appDocuments` to advertise service documents for APPs that select the runner. Keys are feature names. Each value has a `version`, a `description`, and optional Markdown in `doc`. For example, an `agent` document groups features named `agent.*`. An APP feature with the same name takes precedence over the runner document.

## PROFILE documentation

Publish `profileDocuments` and `profileMethodDocs` in `runnerReady.payload`.
Both dictionaries use names relative to the registered installation name. In
`profileDocuments`, the empty key names the installation itself and `mcp`
names its MCP group. A document has a `version`, a `description` and optional
Markdown in `doc`. Nested names appear under the nearest matching document in
PROFILE help.

Each entry in `profileMethodDocs` uses `type: "method"`, `version`,
`description`, optional Markdown `doc` and optional `schema.input` and
`schema.output`. The corresponding name must still be announced in
`profileMethods` for the controller to advertise and route the method.
The runner remains responsible for validating the call and its result.
Older runners can continue announcing method names alone.

## Interactive PROFILE features

Add a `profileTerminalMethods` dictionary to the managed host's `runnerReady.payload`. Each local feature declares a description, optional version (defaults to `"1"`), optional `doc` and optional `schema.input`. The latter validates the launch input, e.g. `{"args":["report"],"env":{"FORMAT":"json"}}`. Unspecified fields are omitted. Expose distinct names for methods and CLI features. The ordinary method takes precedence in case of a collision.

The controller publishes each entry as `type:"method",terminal:true` under the registered runner name in PROFILE help. After checking the USER's `methods` permit and validating the input, it sends a `runnerCall` with method `@cli.prepare` and data `{feature,node,input}`. Return `{files,argv,env?}` through the usual runner reply. Construct this launch plan from trusted settings and the supported input. Each file must be a regular file inside the named installation. The controller mounts them read-only as `/run/pappai/cli/0`, `/run/pappai/cli/1` and so on. The controller starts the command in a PTY with the caller's sandbox and network policy. Use `PAPPAI_CLI_TMP` for per-invocation private files and the `pappai` command for caller-authorized RPC.

## Manifest templates

Add a `templates` array to `runnerReady.payload`. Each entry has a unique local `template` ID, a display `name`, a `description` and a `type` of `form` or `cli`. The controller attaches the installation name when listing templates on an APP.

For a form with `readManifest:true`, the controller tries to read the APP manifest under the initiator's restrictions. The runner receives `context.manifest`, optional `file` and `configuration`, or `readDenied:true`. The calls `@template.createForm` and `@template.generate` receive this context and the local template ID. Return `{elements,formData,schema}` from createForm. Fields declare their labels, choices, required state and any visibility conditions. The schema validates the complete values object. Generate receives `formData` and must validate it independently before returning the proposed manifest. Applying the proposal requires a separate call to the APP.

CLI templates receive `@template.setup` with the node and template IDs and return a launch plan like a PROFILE terminal method. The setup terminal can read and apply the target manifest through its restricted pappai socket. These calls carry the workspace identity and the initiator's effective restrictions. An inline source can store template origins by configuration name in its separate `templates` dictionary.

A host can forward raw executor stderr using `{type:"stderr",payload:{appId,id,data}}` with base64 data. It can report APP-level runner diagnostics using `{type:"instanceStderr",payload:{appId,instanceId,data}}`, with a text message in `data`. A reader needs permission for the APP's `$.app.stderr` method.

## Deleted node data

An external host can declare `nodeCleanup:true` in its ready payload. On startup, the controller supplies a private JSON file via `PAPPAI_RUNNER_NODE_INVENTORY_FILE`. Its complete `apps` and `profiles` arrays list existing IDs. Before readiness, reconcile managed state against that inventory. Preserve state when the inventory is unavailable or invalid. After committing a deletion, the controller can call `@node.cleanup` with `{apps,profiles}` containing the removed IDs safe to clean. Cleanup must be idempotent and confined to the host's own managed storage.
