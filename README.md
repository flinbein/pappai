# pappai

pappai is a shared workspace for people, applications and agents on one server. A tree of teams, users, applications and leases holds everyone's rights. The controller checks every method call and event against them, gives each node only the files it was handed through file keys, and runs application handlers, terminals and agents in bubblewrap sandboxes with cgroup limits. People sign in with passkeys; agents connect through the CLI or MCP.

## Quick start

1. Copy `examples/pappai.example.json` to `pappai.json` and set `origin` and `smtp` ([configuration](docs/deploy.md#configuration)).
2. Install the panel on the host and mount it read-only ([the panel](docs/deploy.md#the-panel)).
3. Start the controller and create the first owner account:

```sh
docker compose up -d --build
docker compose exec controller pappai call '~' '$.accounts.create' '{"email": "you@example.org", "owner": true}'
```

Then open the origin and ask for a link; open it from the email, create a passkey and sign in with it. [First call with the CLI](docs/first-call.md) walks through creating and calling an APP.

## Documentation

- [Wiki](docs/README.md): concepts, how-tos and reference for configuring a workspace.
- [Deployment](docs/deploy.md): Docker requirements, configuration, the panel and a reverse proxy.
- [Developer guide](docs/dev/README.md): controller internals and implementation decisions.
