# Run a Codex APP

As an administrator, open **Add runner** on the workspace, select **npm** and install `@flinbein/pappai-runner-codex` as `codex`. The first launch installs the native Codex CLI. Check its progress through the workspace method `runners.codex.getVersion`. Mount a persistent volume at `/run/pappai/private` for installed code, profile credentials and runner state. [Installation and updates](dev/runners/install.md)

## From the web panel

1. Select the workspace and open **Add runner**. If `codex` is already installed, proceed to the next step.
2. Select the workspace in the tree. Choose **Create TEAM** and give the team a name. The panel selects the new team. Choose **Create PROFILE** inside it.
3. Open **codex.authorize** on the PROFILE and run it. Visit the verification URL printed in the terminal and enter its code there. When the terminal exits with code 0, call `codex.status` with `{}` on the same PROFILE and check for `{"configured":true}`. This works on a newly created, stopped PROFILE. Successful authorization replaces any previous credentials for that runner on this PROFILE.
4. Select the TEAM and choose **Create APP**. Give it a name and create it. In the APP pane, select the PROFILE and open **Manifest**. Choose **Persistent agent** from the desired runner installation, enter the instructions and apply the form. If several configurations match, select the runner and variant in the APP pane. Grant workspace permissions when the agent needs tools.
5. Return to the PROFILE and open its settings. Choose the new APP in the scope dropdown, save the scope, then enable the profile. The dropdown appends the selected ID to the rules shown in the editor.
6. Select the APP and choose **Start** in the APP pane. Use the chat selector to open an existing session or choose **New chat** and enter its key. Sending the first message creates the session. The panel remembers the last chat for this APP in this browser.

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

The default launch requires a method permit and a match in the PROFILE scope, including for administrators. Add the USER in **Profile settings**. The terminal starts in the USER's configured `HOME` if it is accessible in the sandbox, or in private `/tmp` when `HOME` is unset. The sandbox mounts the USER's permitted files under `/workspace` and the session's private `/tmp`, along with the read-only system files needed to run. The built-in pappai MCP and the `pappai` command use the calling USER's node and method permissions, including administrator grants. MCP clients can open this mode with `pappai_stream_open`. Client and parent terminal restrictions apply to the child session. With `asAdministrator: true`, the terminal starts in `/workspace` with `--no-daemon --yolo` and bypasses PROFILE scope. Every MCP entry point rejects that option.

The terminal can use Codex's built-in image generator when the model and PROFILE account support it. Image requests use the PROFILE account, including when the sandbox disables network access for shell commands. Copy any output you want to keep into a permitted workspace directory before closing the session.

In Codex 0.172.0, press **Enter** on **Open restricted** at the administrator's startup prompt. This keeps project settings in the shared `/workspace` disabled. Codex then shows **YOLO mode**, and the pappai MCP is available. The controller checks that restricted users cannot write to the system files used to launch the administrative terminal.

In the web terminal, ask Codex to open an existing image with its `view_image` tool. Codex renders a SIXEL preview in its transcript. The browser reports the terminal's pixel dimensions for preview sizing.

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
| Persistent APP | `agent.session.sendMessage` | `{"session":"main","input":"Summarize the following text …"}` |

`codex.setup` reads the file using the caller's file permissions. For a sandboxed USER, `/tmp` is their private temporary directory. Check the import with `codex.status({})`. To revoke access, disable the profile with `$.lifecycle.stop`, then call `codex.remove({})` to remove this installation’s stored credentials and shared MCP entries. To recover an APP after access was denied, restore authorization and scope, enable the profile and call `$.lifecycle.start`.

An APP can handle independent tasks and ongoing conversations in the same configuration. An event trigger with `run` launches a one-shot task. An event trigger with `session` uses that key to choose or create a conversation. A session can receive a chat message through `agent.session.sendMessage` even if it has no manifest trigger.

Sending a message returns an acknowledgement with `accepted: true` and a `messageId`. The chat shows **Queued** until that ID appears in history. If the selected session is busy, the runner attempts to steer the active turn. Each session has its own queue. The APP limits concurrent turns across all sessions and one-shot tasks.

Declare each custom method under `settings.features` with `schema.output` for its JSON result and optionally `schema.input` for its arguments. Register a `triggers` entry with `method` and `run` to handle the call in a fresh Codex turn. Use `agent.session.sendMessage` to send text to a named conversation. [Chat method contract](dev/agent-chat.md)

The PROFILE selects the authorization the APP can use. The APP's effective permissions govern its own files, network tools and pappai calls. For example, two APPs can share one model login while writing to different directories. An HTTP MCP configured by the APP requires APP network access. An HTTP MCP selected from the PROFILE requires network access for both the APP and the PROFILE. Model access is independent of tool network access. See [profile scope and revocation](dev/runners/profiles.md) and the [Codex runner](dev/runners/codex.md).

**Upgrading from shared permission limits:** Review APP permissions before upgrading the controller. A PROFILE which previously limited an APP to read-only access will no longer restrict the APP's own writes. Move required restrictions to the APP or its TEAM.

## Switch model or effort

Set the default `model` and `effort` in the selected runner configuration's `settings`, or use `agent.model.set` to save APP defaults at runtime. Use `agent.model.get` to read those defaults and `agent.model.list` to see the available models and their supported efforts. A named session saves its own pair when the first message or event creates it. Changes to the APP defaults apply to future sessions.

Open a chat and select the model or effort below the composer to change that session. The change applies when its next turn starts. The chat shows **Unknown** for a setting that the runner cannot report. Existing sessions without a saved selection can be configured from the same control. The methods are `agent.session.model.get` and `agent.session.model.set`. Clearing chat history preserves the session's selection.

For one-shot work, the selected configuration supplies the defaults and `trigger.run` can override them.

## Choose shared MCP servers

Open the runner’s **mcp** group on the PROFILE. Use `codex.mcp.set` to save a server and
`codex.mcp.test` with its name to check initialization and tool discovery.
`codex.mcp.list` returns the names and test statuses. Saving replaces the configured entry.

For HTTP, supply the endpoint URL and optional `http_headers`. For stdio, set `transport` to
`"stdio"` and supply an absolute `command`, with optional `args`, `cwd` and `env`.
The stdio process runs in a separate sandbox. The rights of the APP or terminal and the PROFILE
determine access to files and the network.

Pick servers in **MCP** when starting the PROFILE terminal. The built-in pappai connection is
selected by default. An APP selects shared names in `settings.mcp.profile`.
Changes to a saved server apply to new sessions and workers. A PROFILE may use `codex.authorize.inherit({profile})` to inherit authorization and MCP servers from an upstream PROFILE that includes it in scope. A local server with the same name overrides an inherited one. The APP needs scope on its immediate PROFILE.

### Sign in to an HTTP MCP server

1. Save the server with an `oauth` object, for example `{"name":"tasks","url":"https://tasks.example.org/mcp","oauth":{}}`. The empty object requests dynamic registration. For a registered client, set `oauth.client_id` and supply `oauth.client_secret` if required. The provider must allow the registered HTTP loopback callback.
2. Run `codex.mcp.authorize` with `{"name":"tasks"}` and open the returned `authorization_url`. Sign in and approve access.
3. Copy the full final URL from the address bar, even if the loopback page cannot load. Pass it as `redirect_url` to `codex.mcp.authorize.complete` from the same PROFILE and pappai user.
4. Call `codex.mcp.test` with the MCP name before selecting it for an APP or terminal.

The OAuth account is shared by the consumers permitted to use this PROFILE entry. The runner refreshes the access token when the provider issues a refresh token. Use `codex.mcp.authorize.status` to check the stored grant and `codex.mcp.authorize.disconnect` to clear it.

## Working directory and shell commands

Enable **Generate images** in the Persistent Agent template or on a specific method or event handler in Agent Tasks. New templates select it by default. Existing configurations enable it by setting `imagegen: true` on the corresponding persistent settings, method or event handler.

The assistant can pass the native generator's saved path and a full destination path to `save_generated_image`. The tool copies the generated file with the APP's file permissions and returns its new path. It leaves existing files intact. Keep the final image in a writable workspace directory so it survives executor shutdown. In a chat reply, use Markdown such as `![Blue die](/workspace/dice.png)`. The viewer needs read permission for the saved file. Requests delivered through another channel follow the APP instructions for that channel.

For inline manifests set an absolute working directory on each launch: on persistent settings, on each task method, and on the incoming event handler if enabled. A file manifest can use paths relative to its directory and defaults to that directory. The APP needs access to the directory.

The runner connects Codex to a dedicated exec-server inside the APP sandbox. Native shell, file editing (when supported by the model), image viewing and project instruction discovery use the selected working directory and the APP's file permissions. The model connection and conversation state belong to a separate control process. Custom model endpoints can use WebSocket transport independently of the APP network permission.

## Context tracking

Enable **Track context window** in the Persistent Agent template or set `settings.trackContext` to `true`. Read the last measurement through `agent.session.context.get`. The chat displays the ratio when the model reports a window size. Select **Notify the agent when context reaches a threshold** and enter a percentage strictly between 0 and 100 to add an event trigger for the session that reported the measurement.

The following rule sends the APP its own event when context crosses 50% upward. The ratio uses a 0–1 scale. The first measurement has `previous: null`. After context drops below the threshold, the next upward crossing matches again.

```json
{
  "node": ".",
  "session": {"from": "parameters", "select": "/data/session"},
  "events": {
    "agent.session.context.updated": {
      "type": "object",
      "required": ["previous", "current"],
      "properties": {
        "previous": {
          "type": "object",
          "required": ["ratio"],
          "properties": { "ratio": { "type": "number", "exclusiveMaximum": 0.5 } }
        },
        "current": {
          "type": "object",
          "required": ["ratio"],
          "properties": { "ratio": { "type": "number", "minimum": 0.5 } }
        }
      }
    }
  }
}
```

For a token threshold, use `usedTokens` in place of `ratio` with a token count as the bound.

`agent.session.context.compact({session:"daily"})` acknowledges a request immediately and runs it at a turn boundary. Read `lastCompactedAt` from `agent.session.context.compaction.get({session:"daily"})` for the last successful completion. Access to each method and event follows the normal APP permissions.

## Session size and reset

Select the session size below the chat composer to see its size in bytes and the local start time. The summary shows a whole number in B, KiB, MiB or a larger binary unit. Use the shared refresh button if any visible model, session or context detail cannot receive every update automatically.

Call `agent.session.get({session:"daily"})` to read the current session ID, start time, and logical size of its saved history file in bytes. The session appears when the first turn starts and the runner saves its ID. The size is measured after the turn. The start time or size can be `null` if unavailable. The size excludes other runtime storage such as SQLite and generated images.

Set **Maximum session size (bytes)** in the Persistent Agent template or add `settings.maxSessionBytes` to the manifest. The runner checks the size at turn boundaries and after compaction. When the measured size reaches the limit, the runner resets the session before processing more work. A long turn can grow the file past the limit before the check. For advance warning, set a session subscription or event trigger using the 10 MiB JSON Schema example in the `agent.session.updated` feature documentation. Use a threshold below the configured limit.

Use **Clear** in the session details and confirm, or call `agent.session.clear({session:"daily"})` to request a reset. The request returns `{ "accepted": true }`. The current turn can finish, the saved history is deleted, and the pending queue continues with a fresh session. The successful reset emits `agent.session.cleared`. If deletion fails, `agent.session.get` reports `resetError` and the queue waits for a successful retry. A normal restart resumes the saved history.

Call `agent.session.list({})` to list conversation keys. Use `agent.session.delete({session:"daily"})` to remove a conversation and its pending work, or `agent.session.deleteAll({})` to remove all conversations.

## Token usage

Call `agent.usage.get({})` on a configured Codex APP to read its accumulated token usage. Persistent and one-shot workers of the APP contribute to the same counters within the selected runner installation. The result contains `since` and `tokens`. Input includes cached input, output includes reasoning output, and total equals input plus output. Inspect the method schema for the detailed counters supported by this runner.

Call `agent.usage.clear({})` to begin a new accounting period. It sets a baseline at the recorded total, and subsequent token usage updates count toward the new period. Permissions for reading and clearing are separate. A session reset and an APP restart preserve the counters. When tracking starts on an existing conversation, the runner uses its first cumulative report as a baseline for that thread.
