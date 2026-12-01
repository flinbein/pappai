# Permissions and membership

Each node stores its permissions. `null` leaves that level unrestricted. An empty array leaves the base sandbox filesystem and the node's private temporary directory. Each level on a path from the APP or USER to the workspace must permit an operation. Team membership adds another path. The APP's or USER's own permissions apply on every path. A fully trusted USER can open an unsandboxed web terminal. APP executors and their terminal or pipe handlers always use a sandbox. Their writable filesystem is limited to permitted paths under /workspace and their private /tmp. Base system files are read-only. APPs cannot install or replace workspace runner code.

Read and replace rules with `$.permissions.get` and `$.permissions.set({permissions})`. Management methods and their arguments also undergo permission checks. Permission to manage another node's rules or membership can grant additional authority.

```json
[
  {"node":"./**","methods":{"reports.save":{"type":"object","required":["text"]}}},
  {"read":"/workspace/private","deny":true},
  {"read":"/workspace"}
]
```

`.` selects the rule owner, `@` the initiator of the check and `~` the workspace. `teamId/*`, `teamId/**` and `teamId/&` select direct children, all descendants and direct team members respectively. The first matching selector in a list wins, as in `["!archive",true]`. The `events` and `methods` fields support name patterns and JSON Schema validation. The `node` keyword in a schema validates a matching node ID.

## Delegate a team branch

Call `$.children.createTeam`, `createUser`, `createApp` or `createProfile` on the parent WORKSPACE or TEAM. Each method requires its own permit. A caller with permission to create a PROFILE can be restricted to that operation. Other rights of the caller, including its personal filesystem restrictions, do not automatically become the child's rules.

A new TEAM receives these two rules. Selectors refer to the new TEAM after creation. A parent permit that restricts the creation arguments checks these effective rules.

```json
[
  {"node":"./**","methods":true,"events":true,"delivery":true,"discover":true},
  {"node":".","methods":["$.children.createTeam","$.children.createUser","$.children.createApp","$.children.createProfile"]}
]
```

After creation, call `$.permissions.set` on the new node to replace its rules. To allocate a directory, append a file rule such as `{"write":"/workspace/operations"}` and submit the full list. File and network grants are optional. An explicit `[]` grants no additional rights. The panel's **No restrictions** button sets `permissions` to `null`. Creating an unrestricted TEAM and APP directly below it can give the APP an unrestricted path to the workspace. Check which APPs and users can modify nodes in that branch.

## Checking and narrowing permissions

Use the native RPC operation `checkPermissions` to ask about a particular action and its input. By default, or with `"mode":"exact"`, it returns `{"allowed":true}` or `{"allowed":false}`. Omit `subject` to check the caller. A foreign subject requires a matching permission such as `{"node":"SUPPORT_TEAM/**","checkPermissions":true}`. The controller reports the same permission error for an unavailable or unauthorized subject. The actual call checks permissions again.

```json
{"subject":"IVAN_USER","action":{"type":"call","node":"TELEGRAM_APP","method":"telegram.sendMessage","data":{"chatId":42,"text":"Ready"}}}
```

To check a method or event before its payload is available, pass `"mode":"withoutData"` and omit `action.data`.

```json
{"mode":"withoutData","action":{"type":"event","node":"TELEGRAM_APP","event":"telegram.message"}}
```

The result contains a `decision` field. `allowed` means the permission rules permit the action for every payload. `denied` means the rules rule out every payload. `dependsOnData` means the check cannot establish either result without evaluating data. For example, an earlier payload-based deny can override a later unconditional permit. With `dependsOnData`, use an exact check once you have the payload. Restrictions on the subject and request apply in both modes.

Choose the action that corresponds to the operation you intend to perform.

| Action `type` | Other action fields | Permission checked |
| --- | --- | --- |
| `call` | `node`, `method`, optional `data` | Invoke a method with this input. |
| `event` | `node`, `event`, optional `data` | Receive an event from the given source node. |
| `delivery` | `node` | See delivery information about this recipient when publishing. |
| `discover`, `help` | `node` | Discover the node directly. |
| `read`, `write` | Absolute `path` | Read or write under the subject's filesystem policy. A self-check through a sandbox socket also observes its mount ceiling. |
| `network`, `http` | None | Use the network or receive public HTTP requests, respectively. |
| `checkPermissions` | `node` | Inspect the named node's permissions. |

Pass `restrictPermissions` with exact node IDs to limit an operation. For example, a trusted scheduler can execute a stored request only while its author still has permission:

```json
{"node":"TELEGRAM_APP","method":"telegram.sendMessage","data":{"chatId":42,"text":"Ready"},"restrictPermissions":["IVAN_USER"]}
```

The recipient sees the scheduler as the caller. The scheduler and Ivan must both be allowed to make the call, including its data and any required administrator access. USERs, APPs and TEAMs can act as permission subjects. A TEAM contributes its own rules and its structural ancestors. Relative selectors retain their ordinary meaning for each subject. The optional `permissions` field adds an inline list of ordinary rules relative to the caller. An empty `restrictPermissions: []` adds no subjects and preserves all inherited limits. An inline `permissions: []` contributes an empty permit list.

Restricted discovery first finds nodes visible to every participant, then adds the structural ancestors of those nodes. Help describes a directly discoverable node's features. Use `checkPermissions` to check whether a specific invocation of a documented feature is allowed.

A queued method call is checked again before delivery. Once accepted, the receiving APP handles the method with its own permissions. Delegated file operations continue to check the caller's restrictions. A running child process retains its existing sandbox mounts when a permit changes. Later RPC requests and new launches use the current permissions. See the [CLI options and examples](dev/terminal-cli.md#command-options).

## Manage membership

On the receiving TEAM, call `$.team.members.add({"memberId":"NODE_ID"})` or `$.team.members.remove({"memberId":"NODE_ID"})` for an APP, USER or PROFILE. Both require permission for the operation and member ID. Grant a constrained argument schema if a moderator should manage only certain members. Adding an existing member or removing an eligible node that is already absent succeeds. The structural parent stays the same.

`$.team.members.list({})` returns the team's explicit member IDs. On an APP, USER or PROFILE, `$.memberships.list({})` returns the IDs of its teams. Removing membership can affect its own permission paths and grants elsewhere that select `TEAM_ID/&`.

## Observe changes

Subscribe to `$.permissions.changed` on the node whose stored rules you monitor. It sends `{}` after a change, including a change of rule order. A repeated write of the same rules is silent. An APP, USER or PROFILE can also publish `$.effectivePermissions.invalidated` with `{}` when a previous decision needs rechecking. Another permission path may still allow the operation. Refresh the relevant view or repeat the check. After reconnecting, fetch current state.

## Files, network and CLI

File `write` permits reading and writing. Denying `read` removes both. Denying `write` removes writing. Put narrow exceptions before broad rules. Paths may identify files or directories. Sandbox mount targets must exist at launch. The directory administrator must preserve the name, type and location of each mount point. A running process keeps its mounted paths and network mode for the lifetime of that process.

`network` enables process network access. The separate `http` permission allows incoming public HTTP requests. Binding an authorization PROFILE preserves the APP's effective permissions for its own work. Profile-defined MCP connections also require the relevant permissions of the selected PROFILE. See [Codex APPs](codex.md) and [webhook configuration](webhook.md).

Use `methods` to allow a USER to launch a terminal or pipe method. Its name selector, input schema and ordered deny rules apply to every advertised mode. Calls made by the interactive program undergo their own method checks. For example, the following grants device login on one PROFILE. Include a discover rule if the user needs to find the PROFILE in the panel.

```json
[
  {"node":"PROFILE_ID","discover":true,"methods":["codex.authorize","codex.setup","codex.status"]},
  {"network":true}
]
```

After upgrading, existing permission lists retain their former CLI decisions for PROFILE terminal methods, including denies and the absence of a grant. Inspect the optional `migratedProfileMethods` list in `$.permissions.get` to review these decisions. Submit the intended combined list with `$.permissions.set` to replace the saved rules.
