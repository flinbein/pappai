# Configure an APP

Choose an APP in the tree. Its details include lifecycle controls, the runner configuration and the authentication profile. The profile can be changed independently of the manifest.

Under **Manifest**, choose a file, select **Custom JSON** to edit the manifest directly, or open a template advertised by an installed runner. The manifest editor shows known fields as a form and supports switching to the full JSON document. A file picker displays paths available to the signed-in USER. The APP also needs access to the source and to its working directory. Relative working directories in a file manifest resolve from the containing directory.

A form template can prefill values from the current manifest. Read the warnings before applying a replacement. Generating a preview leaves the APP unchanged. Applying it requires permission to set the manifest. On a running APP, check whether a restart is needed to pick up the new configuration. Where several runner configurations match, choose the desired pair.

The built-in process runner provides **Event handler**, **Command methods**, **Persistent process** and the interactive [Proxy events](proxy-events.md) editor. Installations of the Codex runner can add **Persistent agent** and **Agent tasks**. Personal event subscriptions are configured separately. The autorun option in Persistent process adds local lifecycle subscriptions, including the controller startup event `$.node.init`.

Use **Options** to supply values declared by the manifest. Saved secrets appear as set or unset. Apply multiple edits and removals together. Removing a stored override restores the declared default where available. Missing required options and invalid saved values prevent execution.

To follow executor diagnostics, open the pipe method `$.app.executors.stderr` with `{}`. Supply `{"executor":"EXECUTOR_ID"}` to follow a single live executor until it exits. The stream starts at connection time. Any USER with method access can see everything the application writes to stderr.

Existing manifests that used a workspace-wide startup subscription should change the source from `~` to `.` and the event from `$.workspace.init` to `$.node.init`. This event is delivered only to the node that emits it.
