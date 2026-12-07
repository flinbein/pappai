# Manage an APP

Sign in and select a node in the sidebar tree. Expand or collapse branches using the arrows. The sidebar also contains account controls and links to files, the terminal and the debug console. On a wide screen, the selected node appears next to the sidebar. Selecting a method or another action opens a third column. On a phone, tap a breadcrumb to switch panes. Reloading the page or returning with Back restores the selected pane for that URL entry.

The node pane shows the node's type and stable ID. Under **Features**, select a method to inspect its schema and enter its arguments. The panel renders supported fields as a form and uses a JSON editor for complex parts of the schema. Use **JSON** to paste or edit an entire request, then **Form** to return to the fields. You can bookmark the method at `/nodes/<id>/features/<name>`. The current tab keeps the arguments after reload and after a call. The controller checks your permissions when you submit. For complete RPC parameters, open `/console` and select **RPC**.

Opening an event subscribes to new deliveries. The log stops at 1,000 entries. Use **Refresh** to clear it and start a new subscription.

In a form, **Add field** shows available properties. Use **×** to omit a property from the result. A new field takes its schema default when one is declared. Opening an existing JSON value preserves absent fields and explicitly saved values. Methods whose input schema only allows `{}` have no arguments editor. In **Edit permissions**, **No restrictions** saves `null` after you submit. An empty list of rules is a separate value.

To create a child, select a workspace or TEAM and choose the creation action for the desired kind. Choose TEAM, USER, PROFILE or APP. You can leave the APP manifest blank during creation and configure it later. Each form has its own address, such as `/nodes/~/create/team` for a TEAM under the workspace. The panel selects the new node if you can see it. [Create and configure a Codex agent](codex.md#from-the-web-panel)

In the APP pane, open **Manifest** to configure a source or use a runner template. Choose a compatible configuration and runner in the APP pane, then open **Options** to supply required values. The authentication profile can be changed independently. To clear a saved secret, use **Clear value**. [Named manifests and options](dev/named-manifests.md)

The APP pane shows status, the last issue, occupied executor slots and queued calls. Refreshing the APP state preserves unsaved text in the manifest editor.

Stopping the APP closes admission and fails queued calls immediately. An active process receives SIGINT and can still send a reply. After ten seconds the runner sends SIGKILL to any remaining process. The APP stays in `stopping` while termination is pending. Start it again to accept work. The first assignment launches a process.

To change the command, arguments or contract, edit the JSON manifest source and save it. Use `{"manifest":{…}}` for an inline source or `{"file":"/absolute/path","override":{…}}` for a file. A validation error preserves the previous source. A persistent process keeps its settings and contract until it exits. Restart it to apply the change while keeping its queue. One-shot pools adopt the new contract immediately. Workers already running finish the work they accepted. [File manifests and webhooks](webhook.md)

## Choose a runner and configure options

An APP can be created with just a name and configured later. A package can provide named configurations at the manifest root. Legacy packages can use a `run` dictionary. List compatible pairs with `$.app.runnerConfiguration.list({})` and pass one result, for example `{"configuration":"worker","runner":"process"}`, to `$.app.runnerConfiguration.set`. A unique compatible pair is selected automatically when permitted. The APP retains its choice if an installation disappears or the package changes. Use `$.app.runnerConfiguration.get({})` to inspect the saved choice. The authorization PROFILE is a separate APP setting.

Read `$.app.options.get({})` for field labels, types, defaults and local state. Supply `{"values":{"logLevel":"debug"}}` to `$.app.options.set` to save an override. Supply `{"keys":["logLevel"]}` to `$.app.options.unset` to inherit the current default. An explicit value survives a change to the package default. The APP checks all required options before starting or launching new work. A saved secret stays masked after a package update, even if its declaration is removed. If a package changes a secret field to public, unset the saved value before entering a public replacement.

[Write a named manifest](dev/named-manifests.md)

Use `call` with permission for the corresponding method.

| Method | Arguments in `data` | Result |
|---|---|---|
| `$.app.get` | `{}` | `selected`, `applied`, `manifestChanged`, `manifestUpdateError`, `lastIssue` and the assigned `profile`. A pending flag can coexist with changes the runner already applied. |
| `$.lifecycle.get` | `{}` | An object such as `{"status":"working"}`. Other states are `stopped`, `stopping` and `error`. |
| `$.app.executors.get` | `{}` | `mode`, `active`, active executor `ids`, `limit`, `queued`, `restarting`. Work that occupies a slot is already excluded from `queued`. |
| `$.app.executors.stderr` (pipe) | `{}` or `{"executor":"ID"}` | Follow live raw stderr on stdout. An APP-wide stream includes future executors and remains open while the pool is empty. An executor-specific stream ends when that executor exits. Anyone with permission for the method can see secrets the program writes to stderr. |
| `$.lifecycle.stop`, `$.lifecycle.start` | `{}` | `{}` when accepted. Follow transitions through `$.lifecycle.statusChanged`. |
| `$.app.restart` | `{}` | Requests a restart of a working APP. Queued work is retained. The APP publishes `$.app.restarted` on completion. |
| `$.app.forceStart` | `{}` | Accepts the risk of a previous executor whose exit could not be confirmed. Requires a separate permit. |
| `$.app.manifest.get` | `{}` | The saved inline or file source, with secrets masked. |
| `$.app.manifest.getSchema` | `{"runner":"process"}` | The named installation's configuration schema and manifest authoring guide. |
| `$.app.manifest.getApplied` | `{}` | The applied manifest after overrides, with secrets masked. |
| `$.app.manifest.set` | `{source}` | `{}` after validating and saving the complete source. |

A last issue can change independently of lifecycle status. For example, an unreadable manifest can record a new issue while the APP is stopped. On `$.app.lastIssueChanged`, read `$.app.get` for the latest message. Before using `$.app.forceStart`, check whether the old process is still running.

[Create an APP and call it](first-call.md) · [Execution and contracts](dev/architecture-review.md)
