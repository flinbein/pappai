# Upgrading stored node service contracts

When upgrading an older database format that requires fresh storage, run the advisory inventory against a consistent backup of the previous SQLite database. The tool reports older method and event names in saved permission rules, subscriptions and manifests.

```sh
node src/catalog-upgrade.ts /path/to/pappai.sqlite
```

The command opens one read-only snapshot and prints JSON with node IDs, rule positions, allow/deny/subscription effects and matching system names. It checks exact names, wildcard selectors and method/event keys in argument-schema filters. It includes disabled subscriptions for the next time they are enabled. A finding identifies a rule for review. Its effective reach depends on the ordered rules, node selectors, parent teams and memberships.

## Updating permissions

| Previous contract | Current contract |
|---|---|
| `$.team.create`, `$.user.create`, `$.app.create`, `$.profile.create` | `$.children.createTeam`, `createUser`, `createApp`, `createProfile` on the parent |
| `$.app.start`, `$.app.stop`, `$.profile.enable`, `$.profile.disable` | `$.lifecycle.start` and `$.lifecycle.stop` on APP, USER, PROFILE and MEMBERSHIP |
| `$.app.start({force:true})` | Separate APP-only `$.app.forceStart` permission |
| Status in `$.app.get` and `$.profile.get` | `$.lifecycle.get` or `$.node.get`. Read PROFILE scope with `$.profile.scope.get` |
| `$.node.permissions.get/set` | `$.permissions.get/set` |
| `$.team.members.add`, `$.app.memberships.add` | `$.children.createMembership({target, name?})` on the receiving TEAM, followed by configuring and starting the link |
| `$.team.members.remove`, `$.team.members.delete`, `$.app.memberships.delete` | `$.lifecycle.stop` to suspend the link or `$.node.delete` to remove it on the MEMBERSHIP |
| `$.team.members.list` | Read saved links as TEAM children through `discover` |
| `$.app.memberships.list` or the former TEAM ID result of `$.memberships.list` | `$.memberships.list` on the target returns effective direct MEMBERSHIP entries in discover format |
| `$.node.subscriptions.*` | `$.subscriptions.*`, with `remove` for the former `delete` |
| `$.runners.get` | `$.runners.list` |

Review both positive and negative rules. A first-match deny for `$.app.**` followed by a broad allow can expose the renamed lifecycle operations. Preserve the deny's position and applicable target types. An old grant for `$.app.start` could start APPs and USERs. An unrestricted rewrite to `$.lifecycle.start` would also enable PROFILEs and MEMBERSHIP nodes. Choose the intended node types explicitly. Review payload schemas as well, including argument constraints on `force`, `appId` and former self-membership writes.

TEAM and USER creation now use the method permit on the parent. Rules such as `methods:true` can delegate creation where an additional administrator check previously applied. A new TEAM receives the branch-management template. Set explicit rules on the TEAM after creation. Apply policy constraints to the corresponding configuration and start methods.

The migration removes legacy explicit team links. Record any links you need before upgrading and recreate them as MEMBERSHIP nodes afterward. In stored rules and profile scopes, review `TEAM_ID/&` and change references intended to follow direct links to `TEAM_ID/*/&`. Review broad `$.children.**` grants because they include membership creation on a TEAM. Scope lifecycle and deletion grants for MEMBERSHIP nodes as needed and configure each target's [membership acceptance](../permissions.md#accept-a-membership). The advisory inventory checks a fixed list of names. Review these newer membership contracts and selector changes separately.

## Updating event consumers

| Previous event | Current event |
|---|---|
| `$.app.statusChanged` | `$.lifecycle.statusChanged` on APP, USER, PROFILE and MEMBERSHIP |
| `$.node.lastIssueUpdated` | `$.app.lastIssueChanged` |
| `$.app.executor.failed` | `$.app.executors.failed` |
| `$.node.permissions.updated` | `$.permissions.changed` |
| `$.node.subscriptions.updated` | `$.subscriptions.changed` |
| `$.team.members.changed` | Structural events on saved links and `$.memberships.changed({membershipId, action})` on a target whose effective direct membership changed |

The new `$.effectivePermissions.invalidated` event can match broad event permits or subscriptions. Review each matching rule's source selector and payload schema. A write that preserves stored permissions or subscriptions produces no change event.

The report covers APP personal subscriptions, the applied manifest and the saved inline manifest or file override. An entry marked `source.file` identifies a publisher file for separate inspection. Read the saved source for that APP, check the publisher's manifest and update any override. An explicit `override.subscriptions` replaces the file's list. Check running code, external clients and browser subscriptions for references to old names, including scripts that construct calls at runtime. The inventory reads database rule selectors only.

Exercise representative allowed and denied calls and verify delivery from an event source with its actual subscriber before rolling out the updated configuration. [Backing up and restoring the workspace](restore.md)

## Node icons

The controller validates icons against the Unicode 17.0 emoji test data. The generated table groups each fully qualified emoji with its documented aliases and excludes standalone components. Run `node scripts/update-node-emoji.mjs` to regenerate the table. The SQLite schema upgrade adds a nullable column and keeps the existing node records. Node identity, structural events and membership lists now include an optional icon. Clients that specify a feature version should refresh HELP before invoking these updated contracts.
