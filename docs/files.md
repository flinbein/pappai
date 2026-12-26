# File access

A node reaches files only through **file keys**. A key points to a directory or a file and carries a mode, `R` or `RW`. Paths are the same for every process; pappai does not translate them.

A node receives the keys its parent opened and the keys of the groups it belongs to. A received key grants nothing until the node opens it. Opening a key lets the node use it and passes it on to the node's children and to the members of the node when it is a group. Keys a node creates are always open. A node's access is the union of its open keys; where keys overlap, the higher mode wins.

```json
{
  "open": [
    {"via": "..", "action": "open"},
    {"origin": "SALES_TEAM", "key": "archive", "action": "ignore"},
    {"via": "./^", "action": "open-r"}
  ],
  "keys": {
    "reports": {"origin": "..", "key": "home", "path": "/reports", "access": "RW", "exclude": ["/private"]},
    "logs": {"path": "/workspace/logs/sales", "access": "R"}
  }
}
```

Read and replace the setting with `$.files.get` and `$.files.set({files, baseVersion?})`. `$.files.state` shows what the node received, how each key was opened, the node's own keys, the resulting access by path and warnings. Each received and own key carries its `root`, the directory it starts from (`null` for an own key without a source), so a key derived from it can be built with a `path` relative to that root. On a [lease](leases.md) both work for the lessor and administrators: `$.files.get` gives `files: true` for a lease of everything, and the state also lists what is lent of the lessor's `/tmp`.

## Opening received keys

`open` is an ordered list of rules. Each rule applies to every receipt of a key separately; the first matching rule decides, and a key that no rule matches stays closed. When the same key arrives through several channels, the highest result counts.

| Field | Meaning |
| --- | --- |
| `via` | Selector of the channel: `..` is the parent, `./^` the node's groups, a node ID one group |
| `origin` | Selector of the node that created the key |
| `key` | Name of the key at its origin; requires `origin` |
| `action` | `open` keeps the received mode, `open-r` lowers it to `R`, `ignore` leaves the key closed |

`[{"action": "open"}]` opens everything the node receives, `[{"via": "..", "action": "open-r"}]` opens what comes from the parent read-only, and `[]` opens nothing.

## Creating keys

A key with `origin` and `key` is derived from one key: `origin` names the node that created the source key — `"."` for the node itself, `".."` for its parent, or a node ID such as `"~"` for the workspace key — and the node must have received that key. `path` is `""` or a sub-path of the source. The key's mode is capped by the mode at which the node received the source, and `$.files.state` warns when `access` asks for more. A key cannot point inside an exclusion of its source. Such a key follows the source when its directory moves.

A key without `origin` is an absolute path; it cannot be `/` or cover a system path such as `/etc`, `/usr`, `/run` or `/tmp`. For each sub-path its mode is the lower of `access` and what the node received there, so it never widens access and respects the restrictions of the keys that cover it. The workspace owns the key `workspace` on `/workspace`.

`exclude` lists sub-paths that the key hides. An exclusion applies to its own key only: another open key that covers the same path, or a received key opened inside the excluded path, still grants access, and `$.files.state` warns about it once (`exclude_overridden`). A key of the node's own inside an exclusion is a deliberate exception and does not warn.

Changing keys affects new processes. A key whose source is no longer received grants nothing, and `$.files.state` reports `source_missing`; so does an absolute key whose path the node received nothing on, and an absolute key asking for more than it received reports `wider_than_source`. Derived keys that reference each other, also across nodes, report `cycle`. An open rule that names a key warns `rule_unreceived` when no received key matches its selectors.

## File operations

The `files.*` operations see exactly what a process of the identity would see: each request runs in a short-lived helper inside the identity's sandbox. On the administrator socket the owner works on the real filesystem.

| Operation | Parameters |
| --- | --- |
| `files.stat` | `path` → `{type, size, mtime, access, executable?, target?}` |
| `files.list` | `path` → `{entries: [{name, type, size, mtime, access, …}]}` |
| `files.read` | `path`, `offset?`, `length?`, `encoding?` (`utf8` or `base64`) → `{content, encoding}` |
| `files.write` | `path`, `mode` (`create`, `replace`, `append`), `content`, `encoding?`, `atomic?` |
| `files.mkdir` | `path`, `parents?` |
| `files.remove` | `path`, `recursive?` |
| `files.move`, `files.copy` | `from`, `to`, `overwrite?`, `recursive?` (copy) |
| `files.access` | `path` → `{mode, sources, masked}` |

`files.move` without `overwrite` never replaces a file that appears at `to` during the move. `files.write` with `replace` swaps the file in one step; a file opened by a key of its own cannot be swapped and is written in place, unless `atomic: true` asks to fail instead. Inline content is limited to 1 MiB. Errors: `pappai.permission_denied`, `pappai.not_found`, `pappai.file_exists`, `pappai.not_empty`, `pappai.wrong_type` and `pappai.io`. A path inside an exclusion always gives `pappai.permission_denied`, whether or not it exists. The CLI offers `pappai files ls|stat|read|write|mkdir|rm|mv|cp|access`; `--` ends the options, so a later path may start with `-`.

A move between two keys is a move between mounts. The helper copies the item, checks that the copy has the same paths, types, sizes and link targets, and only then removes the source.

## Batches

The panel moves, copies, removes and uploads many items as one batch: a plan first, then one start with every answer.

1. `files.batch.plan({op, items, to})`: `op` is `move`, `copy`, `remove` or `upload`; `items` are absolute paths, or `{path, size}` with a path relative to `to` for an upload (folders by their relative paths). The reply is `{planId, items, bytes, conflicts: [{path, target, kind, existing, holdsSource?}], errors: [{path, code, message}]}`. Errors are items that cannot run: no access, a folder moved or copied into itself, a missing source. `kind` is `directory` when a folder meets a folder, else `file`. `holdsSource: true` marks a target that is the source itself or one of its folders (`/a/x/x` moved to `/a`, a folder copied into its own folder): replacing or merging it would destroy the source, so it accepts only `skip` and `keep-both`. Moving an item into its own folder does nothing.
2. `files.batch.start({planId, resolutions?})` with `resolutions: {default, byPath?}`, each `skip`, `replace`, `keep-both` (a free name such as `name (2).ext`) or `merge` (folders only: new entries arrive, the target's own stay, a clash inside keeps both). A plan with conflicts needs an answer for each; `replace` or `merge` for a `holdsSource` conflict, also through `default`, refuses the start with `pappai.invalid_input`. The reply is `{id}`. The helper also never removes a target that has come to contain the source after the plan; that item fails with `pappai.invalid_input`.
3. Items run one by one. An item's error does not stop the batch, and a conflict that appears after the plan is that item's error, without a new question. `$.files.batch.progress` notifications carry `{id, total, done, skipped, failed, current}`; `$.files.batch.done` carries `{id, status, total, done, skipped, failed: [{path, code, message}], touched}`, where `touched` lists the folders to read again.

An upload batch only prepares the uploads: `start` creates the missing folders and answers `{id, uploads: [{path, target, mode}]}`; the panel then sends each file with `PUT /api/files/<target>?mode=create|replace`.

A batch belongs to its identity, not to a connection. After a reload the tab calls `files.batch.attach({id})`, which returns the batch state and sends its notifications to that connection again. A batch that no connection has attached for 30 seconds is cancelled. `files.batch.cancel({id})` stops it after the current item. A plan not started within 10 minutes expires; a finished batch stays readable for 5 minutes.

## Checking access

`checkPermissions` accepts `{"type": "read", "path": "/workspace/x"}` and `{"type": "write", "path": …}`. Subscribe to `$.files.changed` on a node to see setting changes and to `$.access.changed` to learn that its effective access may have changed.
