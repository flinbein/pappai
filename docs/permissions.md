# Permissions and membership

Each node stores its permissions. `null` leaves that level unrestricted. An empty array grants no additional capabilities. Every level of a permission path must permit an operation. Any successful path is sufficient. The structural path is always available, and active MEMBERSHIP nodes can add paths. Workspace administrator status and eligibility for an unsandboxed web terminal depend on the subject's structural path. APP executors and their terminal or pipe handlers always use a sandbox. Their writable filesystem is limited to permitted paths under /workspace and their private /tmp. Base system files are read-only. APPs cannot install or replace workspace runner code.

Read and replace rules with `$.permissions.get` and `$.permissions.set({permissions})`. Management methods and their arguments also undergo permission checks. Permission to manage another node's rules or membership can grant additional authority.

```json
[
  {"node":"./**","methods":{"reports.save":{"type":"object","required":["text"]}}},
  {"read":"/workspace/private","deny":true},
  {"read":"/workspace"}
]
```

## Node selectors

A selector evaluates its slash-separated steps from left to right. An initial node ID selects that node. An initial `@` selects the initiator of the permission check. A selector starting with an operation starts at the rule owner.

| Step | Result |
| --- | --- |
| `.` | The current nodes |
| `..` | Their structural parents |
| `*` | Their direct structural children |
| `**` | Their structural descendants |
| `&` | The target of each MEMBERSHIP in the current set |

`~` is the workspace ID. For example, `TEAM_ID/*/&` follows a TEAM's saved membership links and `MEMBERSHIP_ID/&` follows one link. Dereferencing a saved link works independently of its lifecycle, membership acceptance and RPC permissions.

A selector array is ordered. The first matching entry decides, so `["!archive",true]` excludes `archive` and matches all other nodes. Permission rules are also ordered. The `events` and `methods` fields support name patterns and JSON Schema validation. The `node` keyword in a schema validates a matching node ID.

Lists of event and method names also use the first matching entry. For example, `{"methods":["!$.**",true]}` matches application methods such as `inbox.status` and excludes system methods such as `$.app.get`. An exclusion applies to that selector. Later permission rules can still match the request.

## Delegate a team branch

Call `$.children.createTeam`, `createUser`, `createApp` or `createProfile` on the parent WORKSPACE or TEAM. Each method requires its own permit. A caller with permission to create a PROFILE can be restricted to that operation. Other rights of the caller, including its personal filesystem restrictions, do not automatically become the child's rules.

A new TEAM receives these two rules. Selectors refer to the new TEAM after creation. A parent permit that restricts the creation arguments checks these effective rules.

```json
[
  {"node":"./**","methods":true,"events":true,"discover":true,"network":true,"http":true,"checkPermissions":true},
  {"node":".","methods":"$.children.**"}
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
| `discover`, `help` | `node` | Discover the node directly. |
| `read`, `write` | Absolute `path` | Read or write under the subject's filesystem policy. A self-check through a sandbox socket also observes its mount ceiling. |
| `network`, `http` | None | Use the network or receive public HTTP requests, respectively. |
| `checkPermissions` | `node` | Inspect the named node's permissions. |

Pass `restrictPermissions` with exact node IDs to limit an operation. For example, a trusted scheduler can execute a stored request only while its author still has permission:

```json
{"node":"TELEGRAM_APP","method":"telegram.sendMessage","data":{"chatId":42,"text":"Ready"},"restrictPermissions":["IVAN_USER"]}
```

The recipient sees the scheduler as the caller. The scheduler and Ivan must both be allowed to make the call, including its data and any required administrator access. USERs, APPs and TEAMs can act as permission subjects. A TEAM contributes its own effective permission paths. Relative selectors retain their ordinary meaning for each subject. The optional `permissions` field adds an inline list of ordinary rules relative to the caller. An empty `restrictPermissions: []` adds no subjects and preserves all inherited limits. An inline `permissions: []` contributes an empty permit list.

Restricted discovery first finds nodes visible to every participant, then adds the structural ancestors of those nodes. Help describes a directly discoverable node's features. Use `checkPermissions` to check whether a specific invocation of a documented feature is allowed.

A queued method call is checked again before delivery. Once accepted, the receiving APP handles the method with its own permissions. Delegated file operations continue to check the caller's restrictions. A running child process retains its existing sandbox mounts when a permit changes. Later RPC requests and new launches use the current permissions. See the [CLI options and examples](dev/terminal-cli.md#command-options).

## Manage membership

Call `$.children.createMembership({"target":"NODE_ID"})` on the receiving TEAM. The target can be an APP, USER, PROFILE or TEAM. A TEAM cannot be added to itself or to one of its structural descendants. Each receiving TEAM and target pair can have one saved link. The optional `name` defaults to the target's current name.

Creation delegates the ability to offer the receiving TEAM's permissions through the new link. Scope the creation permit to eligible targets when delegating it. Broad method patterns such as `$.children.**` can include this method. The new node starts stopped with `permissions: []`. Set its ordinary permission rules, then start it with `$.lifecycle.start({})`. Stop or delete the link on that MEMBERSHIP node.

Use `discover()` to find visible saved MEMBERSHIP nodes. Each discovered MEMBERSHIP includes its fixed `targetId`; permission to discover the link is sufficient to read this ID. On the target, `$.memberships.list({})` returns the working, accepted links that point directly to it. Entries use the discover format and their `parentId` identifies the receiving TEAM.

### Accept a membership

A working link can delegate only when the target and each of its structural ancestors accepts that MEMBERSHIP. At each level, `null` accepts all links. An ordered rule list uses the first matching rule with `membership: true`. If that rule also has `deny: true`, or no rule matches, the level rejects the link. Match the link using, for example, `{"node":"MEMBERSHIP_ID","membership":true}` or `{"node":"TEAM_ID/*","membership":true}` to accept links directly under the receiving TEAM.

### How delegation changes the path

A delegated path replaces the linked target and its structural ancestors with the MEMBERSHIP and its parent chain. Levels below the linked target stay on the path. For example, a link directly to a USER offers the path `MEMBERSHIP → receiving TEAM → workspace`. The USER's own rules still participate in acceptance of that link. Accepting a link trusts the receiving TEAM's current and future ordinary permissions, including its memberships.

For successive links, the controller tests each link's acceptance on its own target's structural path. It visits each MEMBERSHIP at most once per candidate path, so cyclic team links can coexist. Once candidate paths are built, the controller drops unrestricted levels, merges paths with the same remaining levels and discards a path if another requires only a subset of its levels.

## Observe changes

Subscribe to `$.permissions.changed` on the node whose stored rules you monitor. It sends `{}` after a change, including a change of rule order. A repeated write of the same rules is silent.

The target publishes `$.memberships.changed({membershipId, action})` when a link enters or leaves its effective direct membership list. The action is `added` or `removed`. To observe a move, follow the structural node events or `$.effectivePermissions.invalidated`.

`$.effectivePermissions.invalidated` sends `{}` from the affected node when a structural or delegated path may have changed, including a membership move or a change to acceptance. Refresh the relevant view or repeat the permission check. After reconnecting, fetch current state.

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
