# Workspace and nodes

The workspace is a tree of nodes. Rights, file keys, environment variables and resource limits are set on nodes and flow down the tree, much like folders: whoever administers a TEAM sees and changes everything inside it, and siblings are isolated unless access is given explicitly.

| Type | What it is |
|---|---|
| WORKSPACE (`~`) | The root. It owns the `workspace` file key on `/workspace` and sets `HOME=/workspace` |
| TEAM | A space for other nodes; it can also act as a group with `members` ([membership](permissions.md#membership)) |
| USER | A person's identity in the tree, bound for good to one [account](accounts.md) |
| APP | An application: a [manifest](apps.md), handlers, secrets |
| LEASE | Part of an APP's or USER's rights lent to others ([leases](leases.md)) |

Only the workspace and TEAMs have TEAM, USER and APP children; a LEASE lives under its APP or USER. Accounts are outside the tree.

## Creating nodes

Every node that can have children has a virtual child `+`. Create a node by calling a `$.new.*` method on it, so the right to create is an ordinary `methods` permit on `TEAM/+`:

```sh
pappai call 'TEAM_ID/+' '$.new.team' '{"name": "Sales"}'
pappai call 'TEAM_ID/+' '$.new.app' '{"name": "mailer", "permissions": [{"network": true}]}'
pappai call 'TEAM_ID/+' '$.new.user' '{"name": "Ann", "account": "ACCOUNT_ID"}'
```

`$.new.team`, `$.new.app` and `$.new.user` take `name` and optional `icon`, `description`, `permissions`, `files` and `env`. Without them the node gets the safest settings: `permissions: []` (no rights), `files: {open: []}` (no files) and inherited environment variables. `$.new.user` needs an existing `account`. The reply is `{id}`. Node IDs are UUIDs. Templates such as "Full access" or "Local administration" are presets of the panel, not of the server.

## Reading and changing a node

`$.node.get` returns `id`, `type`, `name`, `icon`, `description`, `parentId` and `version`, plus `account` for a USER. `$.node.set({name?, icon?, description?, baseVersion?})` changes them; `description` is plain text, `icon` an emoji or `null` for the default. Each settings interface (`$.permissions`, `$.files`, `$.env`, `$.limits`, `$.members`) follows the same pattern: `get` returns the value and its `version`, `set({..., baseVersion?})` replaces it as a whole and fails with `pappai.conflict` when `baseVersion` is stale, and `state` returns the computed result. See the [protocol reference](protocol.md#system-interfaces).

## Moving, cloning and deleting

- **Move**: `$.new.move({node})` on the destination's `+`; the caller also needs the right `$.node.move` on the node. The node keeps its ID.
- **Clone**: `$.new.clone({node, name?})` on the destination's `+`, with the right `$.node.clone` on the source. The copy gets new IDs and copies names, icons, descriptions, permissions, file settings, environment variables and group member lists. A cloned USER is bound to the same account. It also copies resource limits and APP manifests: a cloned APP is `stopped` until it is started. Leases and secrets are not copied.
- **Delete**: `$.node.delete` on the node removes its subtree. Running APPs in it are stopped first, leases in it are revoked, and the deleted nodes leave every group that listed them. The workspace cannot be deleted.

## Finding nodes and features

`discover({node?, description?, home?})` lists the nodes the caller may discover under `node` (default `~`), with their ancestors so the result is a tree: `{nodes: [{id, parentId, type, name, icon, description?, home?}]}`. `home: true` adds each node's computed `HOME`. A root the caller cannot see answers `pappai.not_found`, as for a missing node.

### Browse a node's contract

`help({node, features?, schema?, doc?, description?})` returns the node's catalog: an object keyed by feature name that mixes documents, methods and events, system and application. Each entry has `type` (`method`, `event` or `document`), `version` (a string, `"1"` when the APP does not set one) and `description`. A method also has `readOnly: true` when it promises not to change anything and `streams` when it takes streams. An entry with listed descendants has `provides`, counting them by type (`methods`, `events`, `documents`; zero counts are omitted). Names are dotted, and any entry may have children.

Without `features` only entries with no listed ancestor are shown: a compact index. Drill down with `features`: an exact name, `x.*` for one level below `x`, `x.**` for every level below, `true` for everything, or a list combining them (a `!` prefix excludes). `schema: true` adds `schema` (`{input, result}` for methods, `{data}` for events) and [`hints`](apps.md#schemas-and-hints), which pappai does not check, `doc: true` adds the markdown `doc`, and `description: false` drops descriptions. An APP can have a hundred methods: choose by names and descriptions first, then ask for `schema` and `doc` only of the methods that you are about to call. For example, `{"node": "APP_ID"}` answers with entries such as:

```json
{"$.node": {"type": "document", "version": "1", "description": "The node itself: …", "provides": {"methods": 5, "events": 3}},
 "deploy": {"type": "document", "version": "2", "description": "Deployments.", "provides": {"methods": 2, "events": 1}}}
```

and `{"node": "APP_ID", "features": ["deploy", "deploy.*"], "schema": true, "doc": true}` returns the `deploy` manual with its methods, their schemas and its event.

System interfaces appear as documents named after them (`$.node`, `$.files`, `$.app`, …, `$.new` on `NODE/+`) with their methods and events below: every node type that supports an interface implements it the same way, at version `"1"`. Their `doc` explains each interface; the [protocol reference](protocol.md#system-interfaces) lists them. An APP adds the features of its current [contract](apps.md#features-and-documents); `$.app.contract.changed` tells that its catalog changed. `help` needs a rule that lets the caller [discover or use the node](permissions.md#reading-help); a node without one, a missing node and an empty selection all answer `{}`.

## Events

A node emits `$.node.created {parentId}`, `$.node.changed {fields}` (a move reports `parentId`) and `$.node.deleted`. Settings changes emit `<interface>.changed`, for example `$.permissions.changed`. `$.access.changed` tells a node that its effective rights or file keys may have changed and should be recomputed. Subscribe with the `subscriptions.*` operations or `pappai subscribe NODE PATTERN`; receiving an event needs the `events` permit on its source.
