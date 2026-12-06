# Run a Codex APP

As an administrator, open **Add runner** on the workspace, select **npm** and install `@flinbein/pappai-runner-codex` as `codex`. The first launch installs the native Codex CLI. Check its progress through the workspace method `runners.codex.getVersion`. Mount a persistent volume at `/run/pappai/private` for installed code, profile credentials and runner state. [Installation and updates](dev/runners/install.md)

## From the web panel

1. Select the workspace and open **Add runner**. If `codex` is already installed, proceed to the next step.
2. Select the workspace in the tree. Choose **Create TEAM** and give the team a name. The panel selects the new team. Choose **Create PROFILE** inside it.
3. Open **codex.authorize** on the PROFILE and run it. Visit the verification URL printed in the terminal and enter its code there. When the terminal exits with code 0, call `codex.status` with `{}` on the same PROFILE and check for `{"configured":true}`. This works on a newly created, stopped PROFILE. Successful authorization replaces any previous credentials for that runner on this PROFILE.
4. Select the TEAM and choose **Create APP**. Give it a name and create it. In the APP pane, select the PROFILE and open **Manifest**. Choose **Persistent agent** from the desired runner installation, enter the instructions and apply the form. If several configurations match, select the runner and variant in the APP pane. Grant workspace permissions when the agent needs tools.
5. Return to the PROFILE and open its settings. Choose the new APP in the scope dropdown, save the scope, then enable the profile. The dropdown appends the selected ID to the rules shown in the editor.
6. Select the APP and choose **Start** in the APP pane. **Chat** opens when the panel recognizes the agent's methods. Send a message there and read the reply in the same conversation. On a phone, tap the APP name in the breadcrumbs to return to its controls. The **Chat** action reopens the conversation.

You can also start the same interactive login inside an existing pappai terminal:

```sh
pappai cli --terminal PROFILE_ID codex.authorize
pappai call PROFILE_ID codex.status '{}'
```

The USER needs method permissions for `codex.authorize`, `codex.setup` and `codex.status`, and network access for device login. Start the command from a USER terminal with network access. For a USER with full permits, **Run** opens a sandboxed terminal with network access. To import an existing file instead, use **Profile settings → Import Codex credentials**. For aliased installations, substitute the registered runner name for `codex`.

## Read the PROFILE contract

Open the runner’s document (for example `codex`) in PROFILE help for authorization and launch instructions. Open `codex.mcp` for the shared HTTP MCP workflow. In an MCP client, request the group and its descendants with `features: ["codex", "codex.**"]`, `doc: true` and `schema: true`.

## Open a Codex terminal

Open an enabled PROFILE, select **codex.terminal** and press **Start**. From an existing USER terminal, run `pappai cli PROFILE_ID codex.terminal`. Replace `codex` with the installation name when using a named runner. The PROFILE supplies the model account. The built-in pappai MCP tools act as the USER who opened the terminal. Ask Codex to use `pappai_me` to check its identity or `pappai_discover` to list visible nodes.

For full container access, an unrestricted administrator can set **Run as administrator** in the panel method input or run `pappai -u ADMIN_USER_ID cli PROFILE_ID codex.terminal '{"asAdministrator":true}'` in the controller's administrative shell.

The default launch requires a method permit and a match in the PROFILE scope, including for administrators. Add the USER in **Profile settings**. The terminal starts in the USER's configured `HOME` or private `/tmp` if unset. MCP clients can open this mode with `pappai_stream_open`. The client and parent terminal restrictions apply to the child session. An unrestricted administrator opening the default mode starts in a sandbox with workspace file access and no administrative RPC. With `asAdministrator: true`, the terminal starts in `/workspace` with `--no-daemon --yolo` and bypasses PROFILE scope. Every MCP entry point rejects that option.

The terminal can use Codex's built-in image generator when the model and PROFILE account support it. Image requests use the PROFILE account, including when the sandbox disables network access for shell commands. Copy any output you want to keep into a permitted workspace directory before closing the session.

In Codex 0.172.0, press **Enter** on **Open restricted** at the administrator's startup prompt. This keeps project settings in the shared `/workspace` disabled. Codex then shows **YOLO mode**, and the pappai MCP is available. The controller checks that restricted users cannot write to the system files used to launch the administrative terminal.

## Equivalent method calls

| Target | Method | Arguments |
|---|---|---|
| Workspace or TEAM | `$.children.createProfile` | `{"name":"shared"}` |
| New PROFILE | `codex.setup` | `{"authFile":"/tmp/codex-auth.json"}` |
| Workspace or TEAM | `$.children.createApp` | `{"name":"Assistant"}` |
| APP | `$.permissions.set`, `$.app.profile.set`, `$.app.manifest.set` | Set permissions, the profile ID and the manifest source in separate calls. |
| PROFILE | `$.profile.scope.set` | `{"scope":["APP_ID"]}` using the new APP's ID |
| PROFILE | `$.lifecycle.start` | `{}` |
| APP | `$.lifecycle.start` | `{}` |
| Persistent APP | `agent.sendMessage` | `{"input":"Summarize the following text …"}` |

`codex.setup` reads the file using the caller's file permissions. For a sandboxed USER, `/tmp` is their private temporary directory. Check the import with `codex.status({})`. To revoke access, disable the profile with `$.lifecycle.stop`, then call `codex.remove({})` to remove this installation’s stored credentials and shared MCP entries. To recover an APP after access was denied, restore authorization and scope, enable the profile and call `$.lifecycle.start`.

In a one-shot APP, each method in `settings.methods` receives its declared JSON input and returns a value matching its output schema. Each call creates a fresh thread. The optional `settings.events` handler receives subscribed events. Configure `model`, `effort` and `instructions` as APP defaults or override them per handler. [Example manifests](https://github.com/flinbein/pappai-runner-codex/tree/master/examples)

A persistent APP keeps one shared conversation. Sending a message returns `{"accepted":true,"messageId":"…"}`. The sending tab shows **Queued** until it sees that ID in history. Reloading clears the local marker. Other readers see delivered messages and the agent's final replies.

While Codex is responding to your chat message, a follow-up from your node can steer the same turn. Messages from other nodes wait in the APP queue. While Codex handles an external event, incoming chat messages also wait. Everyone with permission to read the history sees the same conversation. [Chat method contract](dev/agent-chat.md)

Inspect the method with `pappai_help`. Call JSON methods with `pappai_call`. For interactive methods, run `pappai cli --terminal NODE METHOD [JSON]` with a PTY and continue with `write_stdin`. For byte streams, run `pappai cli --pipe NODE METHOD [JSON]` with shell redirection. The local RPC socket represents the APP even when its network access is disabled.

The PROFILE selects the authorization the APP can use. The APP's effective permissions govern its own files, network tools and pappai calls. For example, two APPs can share one model login while writing to different directories. An HTTP MCP configured by the APP requires APP network access. An HTTP MCP selected from the PROFILE requires network access for both the APP and the PROFILE. Model access is independent of tool network access. See [profile scope and revocation](dev/runners/profiles.md) and the [Codex runner](dev/runners/codex.md).

**Upgrading from shared permission limits:** Review APP permissions before upgrading the controller. A PROFILE which previously limited an APP to read-only access will no longer restrict the APP's own writes. Move required restrictions to the APP or its TEAM.

## Choose shared MCP servers

Open the runner’s **mcp** group on the PROFILE. Use `codex.mcp.set` to save a server and
`codex.mcp.test` with its name to check initialization and tool discovery.
`codex.mcp.list` returns the names and test statuses. Saving replaces the configured entry.

For HTTP, supply the endpoint URL and optional `http_headers`. For stdio, set `transport` to
`"stdio"` and supply an absolute `command`, with optional `args`, `cwd` and `env`.
The stdio process runs in a separate sandbox. The rights of the APP or terminal and the PROFILE
determine access to files and the network.

Pick servers in **MCP** when starting the PROFILE terminal. The built-in pappai connection is
selected by default. An APP selects shared names in `run.settings.mcp.profile`.
Changes to a saved server apply to new sessions and workers.

### Sign in to an HTTP MCP server

1. Save the server with an `oauth` object, for example `{"name":"tasks","url":"https://tasks.example.org/mcp","oauth":{}}`. The empty object requests dynamic registration. For a registered client, set `oauth.client_id` and supply `oauth.client_secret` if required. The provider must allow the registered HTTP loopback callback.
2. Run `codex.mcp.authorize` with `{"name":"tasks"}` and open the returned `authorization_url`. Sign in and approve access.
3. Copy the full final URL from the address bar, even if the loopback page cannot load. Pass it as `redirect_url` to `codex.mcp.authorize.complete` from the same PROFILE and pappai user.
4. Call `codex.mcp.test` with the MCP name before selecting it for an APP or terminal.

The OAuth account is shared by the consumers permitted to use this PROFILE entry. The runner refreshes the access token when the provider issues a refresh token. Use `codex.mcp.authorize.status` to check the stored grant and `codex.mcp.authorize.disconnect` to clear it.

## Working directory and shell commands

For inline manifests set an absolute working directory on each launch: on persistent settings, on each task method, and on the incoming event handler if enabled. A file manifest can use paths relative to its directory and defaults to that directory. The APP needs access to the directory.

The runner connects Codex to a dedicated exec-server inside the APP sandbox. Native shell, file editing (when supported by the model), image viewing and project instruction discovery use the selected working directory and the APP's file permissions. The model connection and conversation state belong to a separate control process. Custom model endpoints can use WebSocket transport independently of the APP network permission.
