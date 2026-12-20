# File access

> This page describes pappai v2. Process sandboxes that apply this access are described with the process runtime.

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

Read and replace the setting with `$.files.get` and `$.files.set({files, baseVersion?})`. `$.files.state` shows what the node received, how each key was opened, the node's own keys, the resulting access by path and warnings.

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

`exclude` lists sub-paths that the key hides. An exclusion applies to its own key only: another open key that covers the same path still grants access, and `$.files.state` warns about it.

Changing keys affects new processes. A key whose source is no longer received grants nothing, and `$.files.state` reports `source_missing`.

## Checking access

`checkPermissions` accepts `{"type": "read", "path": "/workspace/x"}` and `{"type": "write", "path": …}`. Subscribe to `$.files.changed` on a node to see setting changes and to `$.access.changed` to learn that its effective access may have changed.
