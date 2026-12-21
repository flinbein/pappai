# Developing pappai

The controller owns the node tree, permissions, file keys, accounts, leases and APPs. It runs every handler, terminal and helper in a bubblewrap sandbox under cgroup v2 limits and serves the protocol over unix sockets, web sockets and MCP. The panel lives in a separate repository, [`pappai-web`](https://github.com/flinbein/pappai-web).

## Internals

- [Core](v2.md): protocol, configuration, administrator socket, tree and permissions, file keys.
- [Sandboxes and processes](sandbox.md): mount plans, seccomp, cgroups, soft stop, streams, the file helper and batches.
- [Leases](leases.md): lease identities, what a revocation closes, pinned forwards.
- [Web](web.md): panel files, accounts and sign-in, HTTP limits, web sockets, files over HTTP, MCP, OAuth, the APP HTTP proxy.
- [Applications](apps.md): manifest validation, the runtime, queues, persistent handlers, substitutions.

Operators: [deployment](../deploy.md).

## Source layout

| Area | Files |
|---|---|
| Entry point, configuration | `src/server.ts`, `src/config.ts`, `src/context.ts`, `src/db.ts` |
| Protocol and connections | `src/protocol.ts`, `src/connection.ts`, `src/ops.ts`, `src/admin-socket.ts`, `src/process-sockets.ts`, `src/streams.ts`, `src/events.ts` |
| Tree and permissions | `src/tree.ts`, `src/rules.ts`, `src/selectors.ts`, `src/authorize.ts`, `src/system.ts` |
| Files | `src/grants.ts`, `src/keys.ts`, `src/files-state.ts`, `src/mount-plan.ts`, `src/files-api.ts`, `src/files-batch.ts`, `src/files-helper.py` |
| Sandboxes | `src/sandbox.ts`, `src/process.ts`, `src/cgroups.ts`, `src/env.ts`, `src/terminal.ts`, `src/terminal-pty.py` |
| Applications | `src/manifest.ts`, `src/apps.ts`, `src/substitute.ts`, `src/secrets.ts`, `src/app-http.ts`, `src/app-host.ts` |
| Leases | `src/leases.ts` |
| Accounts and web | `src/accounts.ts`, `src/account-ops.ts`, `src/auth.ts`, `src/mail.ts`, `src/http.ts`, `src/http-files.ts`, `src/web-socket.ts`, `src/web-static.ts` |
| MCP and OAuth | `src/mcp.ts`, `src/oauth.ts` |
| CLI | `src/pappai` (Python, no dependencies) |

Source files run through Node.js type stripping, so they avoid TypeScript features that need a compiler: parameter properties, enums and namespaces.

## Build verification

Run `npm ci`, `npm run typecheck` and `npm test`. Tests that need Linux namespaces and cgroups are skipped elsewhere; run them with `npm run test:linux`, which builds `Dockerfile.test` and runs it with `SYS_ADMIN`, an unconfined seccomp profile and a private cgroup namespace.

`npm run test:browser` (`tests/browser-e2e.mjs`, not part of `npm test`) checks the controller and the panel together in headless Chrome. It builds the panel from `PAPPAI_WEB_REPO` (default: the `pappai-web` checkout next to this repository) or takes a built one from `PAPPAI_WEB_DIST`, builds the image, and runs one container with its own configuration and a small SMTP sink on the host (reached as `host.docker.internal`) that captures emailed links; the browser opens them. A virtual WebAuthn authenticator stands in for passkeys. Scenarios cover sign-in and passkeys, owner elevation, creation popups and templates, node tabs, an APP with a method and HTTP, leases between two accounts, the file browser and its batches, the terminal, accounts and OAuth Connect with MCP. A failure saves screenshots, console logs and the controller log to a temporary directory and prints the paths. `PAPPAI_CHROME_BIN` selects the browser, `PAPPAI_E2E_ONLY=a,b` runs some scenarios and those they need, and `PAPPAI_E2E_KEEP=1` keeps the container.
