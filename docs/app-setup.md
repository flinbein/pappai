# Configure an APP

Choose an APP in the tree. Its details include lifecycle controls, the runner configuration and the authentication profile. The profile can be changed independently of the manifest.

Under **Manifest**, choose a file, select **Custom JSON** to edit the manifest directly, or open a template advertised by an installed runner. The manifest editor shows known fields as a form and supports switching to the full JSON document. A file picker displays paths available to the signed-in USER. The APP also needs access to the source and to its working directory. Relative working directories in a file manifest resolve from the containing directory.

A form template can prefill values from the current manifest. Read the warnings before applying a replacement. Generating a preview leaves the APP unchanged. Applying it requires permission to set the manifest. On a running APP, check whether a restart is needed to pick up the new configuration. Where several runner configurations match, choose the desired pair.

The built-in process runner provides **Event handler**, **Command methods** and **Persistent process**. Installations of the Codex runner can add **Persistent agent** and **Agent tasks**. Configure event routing in the manifest. The autorun option starts a persistent process.

## Write a manifest through RPC

Create the APP on its parent with `$.children.createApp({name})`. On the stopped APP, call `$.app.manifest.getSettingsSchema({runner:"process"})`. Replace `process` with the installed runner name. The method is available before the APP has a manifest or a selected configuration and requires a permit on the APP.

Use the returned `schema` to validate the `settings` of one configuration. Follow `doc` for field semantics and examples. Configurations are entries at the manifest root, for example `{"main":{"settings":{...},"options":{...}}}`. Options use the platform's common declaration format.

Call `$.app.manifest.set` on the APP. Pass `{source:{manifest}}` for inline JSON or `{source:{file}}` with an absolute filename. A file manifest uses APP options for local values. After saving, call `$.app.runnerConfiguration.list` to check compatible configuration and runner pairs.

Use **Options** to supply values declared by the manifest. Saved secrets appear as set or unset. Apply multiple edits and removals together. Removing a stored override restores the declared default where available. Missing required options and invalid saved values prevent execution.

To follow APP diagnostics, open the pipe method `$.app.stderr` with `{}`. It streams stderr from the APP's executors and runner errors for that APP, including launch failures. The stream starts at connection time. Readers can see anything the application writes to stderr, including sensitive values.
