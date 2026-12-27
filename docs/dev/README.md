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
| Tree and permissions | `src/tree.ts`, `src/rules.ts`, `src/selectors.ts`, `src/authorize.ts`, `src/access.ts`, `src/system.ts` |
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

`npm run test:browser` (`tests/browser-e2e.mjs`, not part of `npm test`) checks the controller and the panel together in headless Chrome. It builds the panel from `PAPPAI_WEB_REPO` (default: the `v2-ui` worktree of the `pappai-web` checkout next to this repository, `pappai-web/.dev/worktrees/v2-ui`) or takes a built one from `PAPPAI_WEB_DIST`, builds the image, and runs one container with its own configuration and a small SMTP sink on the host (reached as `host.docker.internal`) that captures emailed links; the browser opens them. A virtual WebAuthn authenticator stands in for passkeys. Each scenario is one line of the result: sign-in by link and passkey (removing a passkey confirms with it), two tabs with different identities, owner elevation, the tree menu and creation dialogs with templates, a creation refused after the right went away, the setting editors (permissions with a version conflict, files with warnings, environment, limits in units, members), an APP manifest with a method and its public HTTP address, the Features tree, leases between two accounts in the account menu, a stopped USER, the file browser and its batches (and a move whose target holds the source), cloning a USER and an APP and deleting the original, the shell terminal and a method with a terminal, accounts, OAuth Connect with MCP, an email change confirmed with a passkey and the debug console. A scenario runs only when the scenarios it builds on passed. A failure saves screenshots, console logs, the text of `/console` of each browser and the controller log to a temporary directory and prints the paths. `PAPPAI_CHROME_BIN` selects the browser, `PAPPAI_E2E_ONLY=a,b` runs some scenarios and those they need, and `PAPPAI_E2E_KEEP=1` keeps the container.
