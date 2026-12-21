# pappai wiki

pappai is a shared workspace for people, applications and agents. A tree of nodes holds everyone's rights; the controller checks every call against them and runs application handlers in sandboxes that see only the files they were given. This wiki is for people and agents configuring a workspace. Operators start with [deployment](deploy.md); controller developers with the [developer guide](dev/README.md).

## Concepts

| Page | What it covers |
|---|---|
| [Workspace and nodes](workspace.md) | The tree, node types, creating, moving, cloning and deleting nodes, `discover` and `help` |
| [Permissions and membership](permissions.md) | Rules, node selectors, groups, `checkPermissions` |
| [File access](files.md) | File keys, opening received keys, exclusions, the files API and batches |
| [Leases](leases.md) | Lending part of an APP's or USER's rights and files to others |
| [Accounts and sign-in](accounts.md) | Accounts, passkeys, emailed links, choosing an identity, owners |
| [Applications](apps.md) | Manifests, handlers, substitutions, secrets, calls, events, terminals, HTTP |
| [Processes and sandboxes](processes.md) | What a sandbox sees, `pappai run`, resource limits |
| [Environment variables](environment.md) | Inherited and computed variables of a node |

## How-tos

- [First call with the CLI](first-call.md): create an APP, configure it and call its method.
- [An APP from a manifest](app-setup.md): give an APP its files, write the manifest, use a setup session.
- [Open a terminal](terminal.md) in the panel, from the CLI or as an APP method.
- [Connect an MCP client](transports.md#connecting-an-mcp-client) through OAuth Connect, or locally with `pappai mcp`.
- [Serve HTTP from an APP](apps.md#http) on its own host (`apps.host`); the proxy side is in [deployment](deploy.md#reverse-proxy).

## Reference

- [Protocol](protocol.md): messages, errors, built-in operations and system interfaces.
- [CLI](cli.md): the `pappai` command.
- [Files API](files.md#file-operations), including [batches](files.md#batches) and [files over HTTP](transports.md#files-over-http).
- [Transports](transports.md): sockets, web sockets, HTTP files, MCP and OAuth.
- [Configuration file](deploy.md#configuration).
