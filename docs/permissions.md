# Permissions and membership

Each node stores an ordered list of permission rules. `null` leaves that level unrestricted and `[]` grants nothing. A permission path runs from the acting node up to the workspace (`~`), and every level must allow the action. A node can have several paths: its structural path and paths through the groups it belongs to. One allowed path is enough.

An APP always may call its own application methods, without a rule and whatever the levels above it say. Its system methods (`$.*`) and events need rules as any other node's do. A [lease](leases.md) of the APP reaches these methods only through its own `rpc` rules, for example `{"node": ".", "methods": "inbox.*"}`.

Rights depend only on paths. To restrict a set of apps or agents, move them into their own TEAM and restrict that TEAM: everything they create inside it inherits the restriction.

Read and replace rules with `$.permissions.get` and `$.permissions.set({permissions, baseVersion?})`. A changed `baseVersion` fails with `pappai.conflict`.

```json
[
  {"node": "./**", "methods": true, "events": true, "discover": true},
  {"node": "TELEGRAM_APP", "methods": {"telegram.sendMessage": {"properties": {"chatId": {"const": 42}}}}},
  {"network": true}
]
```

## Rules

A rule names its target with `node` and grants one or more capabilities. The first rule that matches an action decides it: the action is allowed, or denied when the rule has `"deny": true`. When no rule matches, the level denies the action.

| Field | Allows |
| --- | --- |
| `methods` | Calling methods: `true`, a name pattern, an ordered list of patterns, or an object mapping patterns to JSON Schemas of the input |
| `events` | Receiving events from the target, in the same forms |
| `discover` | Seeing the target in `discover` and reading its [`help`](#reading-help) |
| `checkPermissions` | Checking the target's permissions |
| `lease` | Lending rights to the target: `true` or a JSON Schema of the lease |
| `membership` | Taking part in the target group |
| `network`, `http` | Outgoing network access and incoming public HTTP requests. These ignore `node` |
| `readOnly` | Narrows `methods` to methods marked read-only |

Schemas in rules cannot use `$id`, `$ref` or anchors. Name patterns split on dots. `*` matches one part and a trailing `**` matches the rest. In a list, the first matching entry decides, `!pattern` excludes and `true` matches everything else: `["!$.**", true]` allows application methods but no system methods.

A method or feature marked `readOnly` promises not to change anything. The mark comes from the application, so it is a hint, not a guarantee.

## Reading help

Whoever may use a node may read how. `help` needs a rule for the node with `discover`, `methods` or `events` at every level; only the `node` selector counts, not the names or schemas. So `{"node": "BOT_APP", "methods": "message.send"}` is enough to read the whole catalog of `BOT_APP`, also the features that the rule does not allow, while the node stays out of `discover`. `checkPermissions` tells whether a call is allowed.

A rule with `deny` hides the help only when it names `discover`; put it before the rules that allow something: `{"node": "SECRET_APP", "discover": true, "deny": true}`. An APP always may read its own help.

## Node selectors

A selector is `true` (any node), a path, or an ordered list of paths where `!path` excludes and `true` matches everything else. A path starts at a node ID, `~`, `@` (the node whose rights are checked) or, when it starts with a step, at the rule owner. Each step applies to the whole current set.

| Step | Result |
| --- | --- |
| `.` | The current nodes |
| `..` | Their parents |
| `*` | Their children |
| `**` | Their descendants, not the nodes themselves |
| `...` | Their ancestors, not the nodes themselves |
| `+` | Their creation point (see below) |
| `&` | Members listed by the current groups |
| `^` | Groups that list the current nodes |

For example, `./**` is everything inside the rule owner, `../*` its siblings and itself, and `./^` the groups the owner is listed in.

## Creating nodes

Every workspace, TEAM, USER and APP has a virtual child `+`. Create nodes by calling `$.new.team`, `$.new.app` or `$.new.user` on `TEAM/+`, so a permission on `TEAM/+` is a permission to create there. `+` is part of `*` and `**`, so `{"node": "./**", "methods": true}` lets members of a TEAM create nodes anywhere inside it.

Errors in rules name the offending field from the method input in `data.path`, for example `/permissions/0/node`.

Move a node with `$.new.move({node})` on the destination's `+`; the caller also needs `$.node.move` on the node itself. Copy a subtree with `$.new.clone({node, name?})`, which needs `$.node.clone` on the source. `$.node.move` and `$.node.clone` are rights, not methods: rules and `checkPermissions` take them as method names, but there is nothing to call. A lease cannot be cloned. `discover({node})` of a node the caller cannot see answers `pappai.not_found`, as for a missing node.

## What rules do not decide

Before a system method runs, pappai decides once whether the caller may call it. Rules are the main part; the rest is fixed:

- **Prohibitions that no rule lifts.** `$.accounts.*` is for USERs and owners, and some of it for owners only. Through a lease nobody creates or changes leases, adds holders or opens a setup session. `delegate` of a lease is changed by its lessor or an owner.
- **Rights without a rule.** The [parties of a lease](leases.md) reach it: the lessor manages it and lends from its own node, a holder reads and closes it, brings its expiry earlier and adds holders within `delegate`.
- **A second right.** `$.new.move` and `$.new.clone` need `$.node.move` or `$.node.clone` on the source; `$.new.lease` needs the lessor's `lease` permit on every holder but itself; `$.lease.holders.add` needs the caller's `lease` permit on the new holder.

`checkPermissions` gives the same decision, and a refused call names the right that is missing.

## Restricting a call

`call({node, method, input, restrictPermissions: [NODE, …]})` makes a call only if the caller **and every listed node** may make it. The call stays the caller's: its rights are not extended, and the APP sees it in `call.from`. It is for an APP that acts for somebody else, such as a scheduler that runs a task later with its own rights and those of the task's author (`call.lease ?? call.from` of the call that made the task).

- The list holds up to 16 USERs, APPs, TEAMs or leases. The caller needs a `checkPermissions` permit on each, except itself and leases it lends.
- System methods and features of APPs are checked alike, a second right included. Owner rights of the caller do not extend to the listed nodes.
- A stopped USER in the list and a revoked, expired or suspended lease refuse the call.
- It cannot be combined with a [lease for the call](leases.md#a-lease-for-one-call).
- The APP finds the list in [`call.restrictedBy`](apps.md#handlers).

## Membership

A TEAM can act as a group. Its `members` list holds node IDs; manage it with `$.members.get`, `add`, `remove` and `set`. A group is the same second parent for every member: a member gets the group's rights through a path where the group and its ancestors replace the member and its ancestors.

On that path the member's own rules and its ancestors' rules do not apply, so accepting a group trusts its current and future rights. A rule such as `{"node": true, "membership": true}` on an ancestor lets any group lift that ancestor's restrictions for its descendants.

A membership is active only when the member and each of its ancestors allow it with a rule such as `{"node": "GROUP_ID", "membership": true}`; `null` accepts any group. `checkPermissions` with `{"type": "membership", "node": GROUP_ID}` answers the same way and ignores group paths. A node cannot be a member of itself or of one of its descendants, and the workspace has no members. Group cycles are allowed. `$.memberships.list` returns the active memberships of a node.

## Checking permissions

`checkPermissions({action, mode?, as?})` answers whether an action is allowed. The default mode returns `{"allowed": true|false}`. With `"mode": "withoutData"` it returns `{"decision": "allowed" | "denied" | "dependsOnData"}` for an action whose input is not known yet; a method with a second right depends on its data. An `exact` check of a call without its `data` cannot see a right that the data names, such as the source of a move. `as` checks another node; it needs a `checkPermissions` rule on that node, except for the caller's own leases.

```json
{"action": {"type": "call", "node": "TELEGRAM_APP", "method": "telegram.sendMessage", "data": {"chatId": 42}}}
```

Action types: `call` (`node`, `method`, `data?`), `event` (`node`, `event`, `data?`), `discover`, `help`, `checkPermissions`, `membership`, `lease` (`node`), `network`, `http`.

## Changes

Subscribe to `$.permissions.changed` on a node to learn about rule changes, `$.members.changed` on a group and `$.memberships.changed` (`{group, action}`) on a member. `$.access.changed` tells a node that its effective rights may have changed. A rule change notifies the node's subtree and members of groups there; a move, delete, clone or members change notifies every node, since selectors elsewhere may now select differently. Removing a node a group does not list changes nothing and emits nothing.
