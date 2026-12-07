# Configure an APP

Choose an APP in the tree. Its details include lifecycle controls, the runner configuration and the authentication profile. The profile can be changed independently of the manifest.

Under **Manifest**, choose a file, select **Custom JSON** to edit the manifest directly, or open a template advertised by an installed runner. The manifest editor shows known fields as a form and supports switching to the full JSON document. A file picker displays paths available to the signed-in USER. The APP also needs access to the source and to its working directory. Relative working directories in a file manifest resolve from the containing directory.

A form template can prefill values from the current manifest. Read the warnings before applying a replacement. Generating a preview leaves the APP unchanged. Applying it requires permission to set the manifest. On a running APP, check whether a restart is needed to pick up the new configuration. Where several runner configurations match, choose the desired pair.

The built-in process runner provides **Event handler**, **Command methods** and **Persistent process**. Installations of the Codex runner can add **Persistent agent** and **Agent tasks**. Configure event routing in the manifest. The autorun option starts a persistent process.

## Write a manifest through RPC

Call `$.children.appManifestSchema({runner:"process"})` on the parent TEAM or workspace to prepare the manifest before creating the APP. Replace `process` with the installed runner name. For an existing APP, call `$.app.manifest.getSchema` with the same argument. Each method requires its own permit on the target node.

Use the returned `schema` to validate one configuration. Follow `doc` for field semantics and the application steps. A result with `format:"dictionary"` wraps configurations at the manifest root, for example `{"main":{"settings":{...},"options":{...}}}`. Runners using the older worker variant format can return `format:"legacyRun"`.

Create the APP on its parent with `$.children.createApp({name})`, then call `$.app.manifest.set` on the APP. Pass `{source:{manifest}}` for inline JSON or `{source:{file}}` with an absolute filename. A named file manifest uses APP options for local values. After saving, call `$.app.runnerConfiguration.list` to check compatible configuration and runner pairs.

Use **Options** to supply values declared by the manifest. Saved secrets appear as set or unset. Apply multiple edits and removals together. Removing a stored override restores the declared default where available. Missing required options and invalid saved values prevent execution.

To follow executor diagnostics, open the pipe method `$.app.executors.stderr` with `{}`. Supply `{"executor":"EXECUTOR_ID"}` to follow a single live executor until it exits. The stream starts at connection time. Any USER with method access can see everything the application writes to stderr.

Existing manifests that used a workspace-wide startup subscription should change the source from `~` to `.` and the event from `$.workspace.init` to `$.node.init`. This event is delivered only to the node that emits it.
