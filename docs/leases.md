# Leases

> This page describes pappai v2. Leases granted through OAuth Connect and terminals through a lease are planned and not implemented yet.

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
| `delegate` | Who may add holders: `false` (default), `true`, a depth (holders added by the original holders have depth 1) or a selector of new holders |
| `expires` | An ISO time after which the lease is deleted |
| `bind` | `"process"`: deleted when the process that created it exits (only from a process socket). `"app"`: deleted when the APP lessor stops |

The lessor may create its own leases. Anyone else needs the right to call `$.new.lease` on `LESSOR/+`. Either way the lessor's rules need a `lease` permit on every holder, `true` or a JSON Schema the lease must match. A connection through a lease never creates a lease.

`$.lease.get` shows `to`, `exec`, `delegate`, `expires`, `bind` and `createdBy`. The lessor and administrators change `rpc` with `$.permissions.set`, `files` with `$.files.set` (`true` lends every key and the whole `/tmp` again; any other value withdraws the whole `/tmp`) and the rest with `$.lease.set({exec?, delegate?, expires?})`; a holder may only move `expires` earlier. A holder adds another holder with `$.lease.holders.add({node})` when `delegate` allows it and its own rules give a `lease` permit on the new holder. Holders cannot be removed: close the lease instead.

The lessor, the holders and administrators who may discover the node see a lease in `discover`. Cloning a lessor does not copy its leases.

## Working through a lease

A holder switches a connection to the lease with `as({node: LEASE})` (`pappai --as LEASE …`). From then on the connection acts as the lessor, narrowed by the lease, and cannot switch again, nor change any lease. Streams of `run` and `call` may connect from the holder's own socket. `me` returns the lessor with `lease` and `holder`. A method called through a lease sees `call.from` as the lessor and `call.lease` and `call.holder`. `fail`, `update` and `secret.*` are not available through a lease.

- `run` needs `exec`. The process sees only the keys the lease opens. Its `/tmp` is the lessor's `/tmp` with `files: true`, otherwise an empty one containing the paths of the lessor's `/tmp` the lease names. A path there that is or contains a symbolic link is refused. A named path that does not exist yet is created as an empty file for an `RW` key and left out for an `R` key.
- `files.*` through a lease see the same view and do not need `exec`.
- `publish` through a lease publishes the lessor's event when the lease's rules allow that event on the lessor.

## Lifecycle

A lease works while it is not suspended and an APP lessor is `running`; a USER lessor never stops. Otherwise actions through it fail with `pappai.lease_suspended`. `$.lifecycle.stop` on the lease suspends it and `$.lifecycle.start` resumes it.

Suspending the lease or stopping the lessor closes the connections and processes working through it. Narrowing `exec` or changing `files` stops its processes.

The lessor, any holder and administrators close a lease with `$.node.delete`. Actions on a closed lease fail with `pappai.not_found` or `pappai.lease_revoked`.

Holders receive `pappai.lease.added`, `pappai.lease.suspended`, `pappai.lease.resumed` and `pappai.lease.revoked` with `data: {lease, reason?}` without subscribing. Reasons: `suspended`, `lessorStopped`, `revoked`, `lessorDeleted`, `expired` and `processExited`. An APP holder receives them on the channel of its persistent handlers.

## A lease for one call

`call` accepts `lease`. An object `{files?, rpc?, exec?}` creates a lease for the target that exists only during the call and does not appear in the tree; `call.lease` names it. A lease with only `files` needs nothing beyond the right to call; `rpc` or `exec` needs the lend permit. Leases for one call and `bind: "process"` leases are deleted when the controller starts. A string passes an existing lease of the caller whose holders include the target. A connection through a lease cannot lend.

```sh
pappai call REVIEWER_APP review.run --read /tmp/report.md --write /workspace/out
```

`--read` and `--write` lend paths for the call: paths in `/tmp` directly, other paths through the key that gives the caller access. The handler reads them through the lease:

```sh
pappai --as "$LEASE" files read /tmp/report.md
```
