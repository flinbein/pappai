# Installing the Codex runner and CLI

The external runner is distributed as an npm package from [pappai-runner-codex](https://github.com/flinbein/pappai-runner-codex). The administrator selects the runner and Codex CLI versions independently. [First Codex APP](../../codex.md)

Open **Add runner** on the workspace, choose **npm**, enter `@flinbein/pappai-runner-codex`, and confirm the installation name. Each named installation owns a persistent directory under `/run/pappai/private/runners/`. The managed runner installs the native Codex CLI on first launch. Check progress with `runners.<name>.getVersion` on the workspace. Change the CLI version separately through `runners.<name>.installCodex({version})`.

For the default name `codex`, PROFILE credentials and persistent conversations retain their storage under `/run/pappai/private/profiles` and `/run/pappai/private/state`. Other named installations isolate their state. Removing the runner deletes its dedicated package and CLI files and preserves PROFILE and APP data.

## Upgrade

Prepare a release from the workspace and switch the entrypoint with `$.runners.restart({name,entrypoint})`. The previous package is available for rollback. A package rollback changes runner code only. CLI versions, credentials and stored conversation formats have their own lifecycle. See [installation](install.md) and [runner protocol](registry.md).

## Execution environment

The controller supplies a trusted launcher to runner hosts. The Codex runner uses it to start the installed exec-server inside the APP's bubblewrap namespace. A single-use authenticated loopback connection carries the exec-server protocol over its standard streams. Each turn selects this environment and requests external sandbox enforcement. The control process disables its local execution environment, including when resuming an older thread. Executor shutdown revokes its RPC socket and closes its terminal sessions.

The sandboxed PROFILE terminal runs the TUI and its tools inside a USER namespace. It intersects the USER's file and network access with the initiating CLIENT and parent terminal constraints. An MCP launch without a parent sandbox gets a private temporary directory. The terminal limits user files to permitted paths under `/workspace` and the mounted private `/tmp`. The built-in pappai bridge preserves the caller's RPC permissions and uses the mounted filesystem view for file operations. The controller checks MCP provenance independently of filesystem isolation before returning an unrestricted PTY.

Each terminal has a separate model gateway. The actor-authorization header in the TUI configuration identifies the provider as image-capable in Codex 0.172.0. The loopback bridge drops this marker before forwarding. Only the runner exchanges the PROFILE's credentials with the fixed provider. The gateway accepts Responses turns and two explicit Images routes. Image edits can carry up to five inline inputs and reject remote URLs and account file IDs. PNG output remains in the session's temporary Codex home until copied into permitted storage.

## Verification

On Alpine Linux x86_64 with Codex CLI 0.172.0, the [end-to-end test](../../../tests/codex-package.test.ts) registers the runner, imports an authorized profile and invokes APP methods. It checks one-shot JSON output, event batching and tracked replacement, persistent history after restart, project instructions and file isolation. It also checks that a Codex APP can call a Process APP's terminal and binary pipe methods.

In the [session history probe](../../../tests/probes/codex-sessions/README.md), two app-servers shared test Codex credentials and used separate state directories. After container recreation, each resumed its own conversation with its previous context. Even with the other thread's ID, `thread/resume` could not open it. The probe uses a local mock model and API-key authentication. Integration tests separately check that APP commands cannot read the other worker's files directly.
