# Connect an external MCP client

Inside a pappai terminal, configure a **stdio** MCP server with command `/usr/local/bin/pappai` and arguments `["mcp"]`. It uses the terminal's local RPC identity and permission limits. The interactive Codex PROFILE terminal configures this connection automatically. Each local connection owns its streams until it disconnects. [Terminal CLI](dev/terminal-cli.md)

Add your workspace URL ending in `/api/mcp` as a Streamable HTTP server in your local agent. In Codex, run:

```sh
codex mcp add pappai --url https://YOUR-WORKSPACE/api/mcp
codex mcp login pappai
```

Sign in to pappai with a passkey and review the client name and permissions in the browser. **Connect** creates a CLIENT under your USER. The default `null` delegates all current and future USER permissions. Enter an ordered permissions array to narrow access. Both the USER and CLIENT must allow an operation. Methods receive the USER as caller.

Use `pappai_me` to identify the user, `pappai_discover` and `pappai_help` to find methods, and `pappai_call` for JSON methods. For interactive or pipe methods, use `pappai_stream_open`, exchange base64 chunks with `pappai_stream_read` and `pappai_stream_write`, and read until exit. Close pipe input with `pappai_stream_close_input`. Resize a terminal with `pappai_stream_resize` or cancel either mode with `pappai_stream_cancel`.

Each authorized installation has its own CLIENT and streams. Stop the CLIENT to suspend access and cancel live streams. Starting it again allows valid tokens to work. Use `$.node.delete({})` on the CLIENT or `$.user.removeClient({id})` on its USER to revoke and delete it permanently. Authorized MCP clients can also call these methods. Local clients use a loopback callback and PKCE. The public MCP endpoint requires HTTPS (localhost supports HTTP).

USER nodes currently declare no application events. Publishing as a USER is rejected on every transport. System events are emitted by the controller.

When a process APP call fails after the controller allocates it, `pappai_call` returns `structuredContent.callId`. This value matches the worker’s call ID. When the APP returns an object with ok: false, the result fields appear beside the ID. Errors before allocation may omit it.
