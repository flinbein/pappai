# Leases

A lease lends part of an APP's or USER's rights to other apps or users, its holders. It is a LEASE node under the lessor. Its rights are the lessor's rights narrowed by the lease, because the permission path of a lease runs through the lessor.

## Creating a lease

Call `$.new.lease` on `LESSOR/+`:

```json
{"name": "Report for the reviewer", "to": ["REVIEWER_APP"], "rpc": [{"node": "TRACKER_APP", "methods": "issues.*"}],
 "files": {"open": [], "keys": {"report": {"path": "/tmp/report.md", "access": "R"}}}, "exec": true, "expires": "2026-12-31T00:00:00Z"}
```

| Field | Meaning |
| --- | --- |
| `to` | Holders: apps and users. The list only grows |
| `rpc` | [Permission rules](permissions.md), relative to the lessor; `true` gives all of the lessor's rights except `$.secrets.*`, which needs an explicit rule. Default `[]` |
| `files` | [Open rules and keys](files.md) over the keys the lessor opened, plus keys naming paths in the lessor's `/tmp`. `true` opens every key of the lessor and its whole `/tmp`. Default: nothing |
| `exec` | `true` lets holders run processes with the lease's keys and the lessor's network; `{"network": false}` drops the network. Requires `files` |
| `delegate` | Who may add holders: `false` (default), `true`, a depth (holders added by the original holders have depth 1) or a selector of new holders. Only the lessor sets it |
| `expires` | An ISO time after which the lease is deleted |
| `bind` | `"process"`: deleted when the process that created it exits (only from a process socket). `"app"`: deleted when the running APP lessor stops, also for a restart; a lease created while the APP is down lives until the APP has run and stopped again. The state survives a controller restart |

The lessor may create its own leases. Anyone else needs the right to call `$.new.lease` on `LESSOR/+`. Either way the lessor's rules need a `lease` permit on every holder, `true` or a JSON Schema the lease must match. A connection through a lease never creates a lease.

A lessor may [check](permissions.md#checking-permissions) what its lease allows: `checkPermissions({action, as: LEASE})`. `$.lease.get` shows `to`, `exec`, `delegate`, `expires`, `bind`, `createdBy`, `suspended`, `tmp` (whether it lends the lessor's whole `/tmp`) and `clientHost` (the redirect host of an [OAuth client](transports.md#connecting-an-mcp-client), fixed at creation). The lessor and administrators change `rpc` with `$.permissions.set`, `files` with `$.files.set` (`true` lends every key and the whole `/tmp` again; any other value withdraws the whole `/tmp`) and the rest with `$.lease.set({exec?, delegate?, expires?})`, except `delegate`, which only the lessor (or an owner) changes; a holder may only move `expires` earlier. A holder adds another holder with `$.lease.holders.add({node})` when `delegate` allows it and its own rules give a `lease` permit on the new holder; a JSON Schema permit is matched against the lease in the shape of `$.new.lease` input (`exec` is `false` when absent, `rpc` is `true` for all rights). Holders cannot be removed: close the lease instead.

The lessor, the holders and administrators who may discover the node see a lease in `discover`. Cloning a lessor does not copy its leases.

## Working through a lease

A holder switches a connection to the lease with `as({node: LEASE})` (`pappai --as LEASE …`). From then on the connection acts as the lessor, narrowed by the lease, and cannot switch again, nor change any lease. Streams of `run` and `call` may connect from the holder's own socket. `me` returns the lessor with `lease` and `holder`. A method called through a lease sees `call.from` as the lessor and the lease in `call.lease` with `call.holder`. `fail`, `update` and `secret.*` are not available through a lease.

A holder that serves several users of one lease can mark its connection: `as({node: LEASE, tag: {"session": "42"}})` or `pappai --as LEASE --tag session=42 …`. A tag is an object of up to 8 strings (at most 256 bytes each, names of lowercase letters, digits, `-` and `_`). `me` shows it, methods called through the connection receive it as `call.tag`, and processes started through it inherit it. Only the holder sets a tag, when it enters the lease, so a process of the lease cannot change it. It gives no rights.

- Application methods of an APP lessor itself are reached only when `rpc` allows them (`{"node": ".", "methods": "inbox.*"}`, or `rpc: true`); the lessor needs no rule on itself.
- `run` needs `exec`. The process sees only the keys the lease opens. Its `/tmp` is the lessor's `/tmp` with `files: true`, otherwise an empty one of its own that goes away with the process, containing the paths of the lessor's `/tmp` the lease names. The lessor's `/tmp` is the shared one, or, for a lease created by one of the lessor's processes that has its own `/tmp` (a handler running for one call, with its `tempFiles`), that process's `/tmp`; once that process is gone, launching through the lease fails with `reason: "tmp_gone"`. A path there that is or contains a symbolic link is refused, and the sandbox binds the very file that was checked, so renaming afterwards changes nothing. A named path that does not exist yet is created as an empty file for an `RW` key and left out for an `R` key. `exclude` of such a key hides its paths: an empty directory over a directory (created when missing), an empty file over a file.
- A holder may give a process it starts through the lease something of its own: `pappai --as LEASE run --forward-holder SRC:DST[:ro|rw] …` binds a path from the holder's keys or `/tmp`, with no more than the holder's access. It is the one way for a process to see more than the lease gives, and only the connection with which the holder entered the lease can ask for it, not the processes of the lease. Everything else, such as the network, stays the lessor's. The path cannot contain a symbolic link, and directories with pappai's own sockets are refused.
- `files.*` through a lease see the same view and do not need `exec`.
- `publish` through a lease publishes the lessor's event when the lease's rules allow that event on the lessor.
- Events reach a connection through the lease when the lease's rules allow them. An event published `to` the lessor [does not reach its leases](apps.md#who-receives-an-event).

## Lifecycle

A lease works while it is not suspended and its lessor (an APP or a USER) is `running`. Otherwise actions through it fail with `pappai.lease_suspended`. `$.lifecycle.stop` on the lease suspends it and `$.lifecycle.start` resumes it.

Suspending the lease or stopping the lessor closes the connections, processes and request streams working through it. Narrowing `exec` or changing `files` stops its processes and closes the streams of requests through it (including a launch still under way). An expired lease is refused at once, even before it is deleted.

The lessor, any holder and administrators close a lease with `$.node.delete`. Closing it ends everything working through it. Actions on a closed lease fail with `pappai.not_found` or `pappai.lease_revoked`.

Holders receive `pappai.lease.added`, `pappai.lease.suspended`, `pappai.lease.resumed` and `pappai.lease.revoked` with `data: {lease, reason?}` without subscribing. Reasons: `suspended`, `lessorStopped`, `revoked`, `lessorDeleted`, `expired` and `processExited`. An APP holder receives them on the channel of its persistent handlers.

## A lease for one call

A method that declares [`lease`](apps.md#features-and-documents) accepts a lease in the `lease` field of `call`, an object `{files?, rpc?, exec?, delegate?}`: a lease for the target that exists only during the call and does not appear in the tree. The handler gets its ID as `call.lent`; `call.lease` names only a lease the caller itself acts through. A lease with only `files` needs nothing beyond the right to call; `rpc`, `exec` or `delegate` needs the lend permit. With `delegate`, in the form of `$.new.lease`, the target may add holders with `$.lease.holders.add` and so pass its work on to another app; the end of the call takes the lease from all of them. Leases for one call and `bind: "process"` leases are deleted when the controller starts. To give an app a lasting lease, create it with `$.new.lease` and pass its ID as an ordinary input field of the method; the app checks it with `$.lease.get`.

A connection through a lease may lend too, but only `files`, and only what the lease itself gives: a named path it does not open, or opens read-only while `RW` is asked, fails with `pappai.permission_denied`. The lessor of such a lease is the lessor of the first one. It follows the first lease: narrowing its files narrows what the call may still read, and closing it ends the call. Suspending it stops the caller's connection and processes, and with them the call. In `/tmp` it lends the paths that the lease names (the whole `/tmp` with `files: true`) and, from a process started through the lease with `--rpc`, that process's own `/tmp`; never the `/tmp` of the holder's process. A lease for one call lends further only when it has `delegate`: `true`, a number above 0, or a selector that takes in the target. The terminal of an agent that you open with **Run with your permissions** has such a lease, so the agent can pass a file on, for example to `codex.imagegen`.

```sh
pappai call REVIEWER_APP review.run --read /tmp/report.md --write /workspace/out
```

`--read` and `--write` lend paths for the call: paths in `/tmp` directly, other paths through the key that gives the caller access. A path must exist: to let the target create a file, lend its folder. The handler reads them through the lease (here `run.env` has `"LEASE": "{{call.lent}}"`):

```sh
pappai --as "$LEASE" files read /tmp/report.md
```
