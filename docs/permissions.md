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
| `discover` | Seeing the target in `discover` and reading its `help` |
| `checkPermissions` | Checking the target's permissions |
| `lease` | Lending rights to the target: `true` or a JSON Schema of the lease |
| `membership` | Taking part in the target group |
| `network`, `http` | Outgoing network access and incoming public HTTP requests. These ignore `node` |
| `readOnly` | Narrows `methods` to methods marked read-only |

Schemas in rules cannot use `$id`, `$ref` or anchors. Name patterns split on dots. `*` matches one part and a trailing `**` matches the rest. In a list, the first matching entry decides, `!pattern` excludes and `true` matches everything else: `["!$.**", true]` allows application methods but no system methods.

A method or feature marked `readOnly` promises not to change anything. The mark comes from the application, so it is a hint, not a guarantee.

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

Move a node with `$.new.move({node})` on the destination's `+`; the caller also needs `$.node.move` on the node itself. Copy a subtree with `$.new.clone({node, name?})`, which needs `$.node.clone` on the source. A lease cannot be cloned. `discover({node})` of a node the caller cannot see answers `pappai.not_found`, as for a missing node.

## Membership

A TEAM can act as a group. Its `members` list holds node IDs; manage it with `$.members.get`, `add`, `remove` and `set`. A group is the same second parent for every member: a member gets the group's rights through a path where the group and its ancestors replace the member and its ancestors.

On that path the member's own rules and its ancestors' rules do not apply, so accepting a group trusts its current and future rights. A rule such as `{"node": true, "membership": true}` on an ancestor lets any group lift that ancestor's restrictions for its descendants.

A membership is active only when the member and each of its ancestors allow it with a rule such as `{"node": "GROUP_ID", "membership": true}`; `null` accepts any group. `checkPermissions` with `{"type": "membership", "node": GROUP_ID}` answers the same way and ignores group paths. A node cannot be a member of itself or of one of its descendants, and the workspace has no members. Group cycles are allowed. `$.memberships.list` returns the active memberships of a node.

## Checking permissions

`checkPermissions({action, mode?, as?})` answers whether an action is allowed. The default mode returns `{"allowed": true|false}`. With `"mode": "withoutData"` it returns `{"decision": "allowed" | "denied" | "dependsOnData"}` for an action whose input is not known yet. `as` checks another node; it needs a `checkPermissions` rule on that node, except for the caller's own leases.

```json
{"action": {"type": "call", "node": "TELEGRAM_APP", "method": "telegram.sendMessage", "data": {"chatId": 42}}}
```

Action types: `call` (`node`, `method`, `data?`), `event` (`node`, `event`, `data?`), `discover`, `help`, `checkPermissions`, `membership`, `lease` (`node`), `network`, `http`.

## Changes

Subscribe to `$.permissions.changed` on a node to learn about rule changes, `$.members.changed` on a group and `$.memberships.changed` (`{group, action}`) on a member. `$.access.changed` tells a node that its effective rights may have changed. A rule change notifies the node's subtree and members of groups there; a move, delete, clone or members change notifies every node, since selectors elsewhere may now select differently. Removing a node a group does not list changes nothing and emits nothing.
