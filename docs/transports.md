# Transports

Every transport carries the same protocol: `{id, method, params}` answered with `{id, result}` or `{id, error}`. MCP clients speak JSON-RPC 2.0 to an adapter that translates it.

| Transport | Who | Identity |
| --- | --- | --- |
| Descriptor 3 of a persistent handler | the [APP](apps.md) | the APP |
| `/run/pappai/rpc.sock` | CLI and processes in sandboxes | the process's node or [lease](leases.md) |
| `/run/pappai-admin/rpc.sock` | root in the container | `~` with owner rights |
| `/api/ws/web?as=ID` | a panel tab | [the chosen identity](accounts.md#choosing-an-identity) |
| `/api/ws/terminal?as=ID` | a terminal tab | the chosen identity |
| `/api/files/…`, `/api/files-zip` | the browser | the chosen identity |
| `/api/transfers/ID` | the browser | the account that has the terminal |
| `pappai mcp`, `POST /api/mcp` | MCP clients | the socket's identity, or the lease of an OAuth token |

## HTTP limits

Headers must arrive within 30 seconds. A request body that pauses for more than 30 seconds is answered with 408 and the connection closes. JSON bodies of the panel's routes are at most 64 KiB and must be objects (anything else is 400). Idle keep-alive connections close after 5 seconds, and the server accepts at most 1024 connections at once. A file upload has no total time limit as long as its body keeps arriving.

## Web sockets

A web socket needs the session cookie, `?as=ID` and the panel's `Origin`; an elevated owner adds `elevation=`. The identity is checked when the socket opens, before every request and every few seconds: a session that ended, a USER in `error` or an elevation that lapsed closes the socket, and ends a terminal, also one without a socket. Each frame is one protocol message. A socket whose first message is `{"stream": {"key", "channel"}}` carries the raw bytes of that stream instead. The controller pings every web socket each 30 seconds, so that a proxy does not close a quiet one.

The terminal socket starts with a text frame `{"start": {rows, cols, pixelWidth?, pixelHeight?, argv?, cwd?, keep?}}`, then carries the terminal's bytes as binary frames; `{"resize": {rows, cols, pixelWidth?, pixelHeight?}}` changes the size. Without `argv` it runs [the identity's shell](terminal.md#in-the-panel); `cwd` is an absolute path of any folder the sandbox shows, also one without a file key; when it cannot be opened the terminal says so and exits with 1. The controller ends with `{"exit": {exitCode, signal}}` or `{"error": …}`. Closing the socket stops the process, unless `keep` was given. Through a lease the terminal needs `exec`.

With `keep`, a new random ID of 16 to 64 letters, digits, `_` and `-`, the terminal [outlives a lost socket](terminal.md#when-the-connection-is-lost). The client then ends it with `{"end": true}`, also as the answer to `exit`, after which the controller closes the socket and forgets the output. It comes back on a new socket of the same session and identity with the first frame `{"attach": {id, received}}`. `received` is the position up to which it has the output: each text frame of the controller except `attached` counts 1, binary data its length. The answer `{"attached": {from}}` is followed by everything from position `from`, which is greater than `received` when the output between them is no longer kept. An unknown or ended terminal answers `pappai.not_found`. A new socket replaces one that is still open.

[`upload` and `download`](terminal.md#files-between-the-terminal-and-the-browser) use text frames of the same socket. The controller sends `{"transfer": {id, kind, name?, size?, prompt?, multiple?, fileId?, from?}}` (`from` names the asking node when it is not the terminal's), `{"transferSend": {id, index, key}}` to ask for the content of a chosen file as the `browser` channel of a stream, `{"transferProgress": {id, bytes}}` and `{"transferEnd": {id}}`; the panel answers `{"transferFiles": {id, files: [{name, size}]}}` or `{"transferCancel": {id}}` and fetches a download from `/api/transfers/ID`. For a method with a terminal on `/api/ws/web`, a client that answers them adds `transfers: true` to `call`: the frames then arrive as `terminal.transfer` notifications with the ID of the call in `request`, and the answers go to the operation `terminal.transfer.answer({request, …})`. Without it the commands fail in that terminal.

## Files over HTTP

- `GET /api/files/<path>?as=ID` returns a file, with `Range` support, or a directory listing as JSON. One range `bytes=A-B`, `A-` or `-N` answers 206; a range starting past the end answers 416; any other `Range` (several ranges, `B` before `A`) is ignored and the whole file is sent.
- `PUT /api/files/<path>?as=ID&mode=create|replace` writes the body. It goes to a hidden temporary file (`.pappai-upload-…`) in the target's directory and replaces the target in one move. `create` answers 409 when the file exists, also when it appears during the upload; `replace` keeps the replaced file's permission bits. A failed or abandoned upload leaves nothing behind (unless the controller itself stops mid-upload).
- `GET /api/files-zip?as=ID&path=…&path=…` streams a zip of files and directories (stored, not compressed; zip64 when an entry, the archive or the entry count needs it). Requested paths with the same name get `name (2)`, `name (3)`; a backslash in a name becomes `_`.

Paths with `.`, `..` or empty segments are refused, also when percent-encoded. Responses carry `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`. HTTP sees exactly what a process of the identity sees: a path outside its keys answers 404.

## MCP

The adapter offers these tools:

- `pappai_me`, `pappai_discover`, `pappai_help` and `pappai_call`;
- `pappai_stream_open` for streaming methods;
- `pappai_exec` for a process or a terminal in the session's sandbox;
- `pappai_subscribe` for events;
- `pappai_stream_read({streamId, waitMs})`, a long poll of up to 25 seconds;
- `pappai_stream_write`, `pappai_stream_resize`, `pappai_stream_close_input` and `pappai_stream_cancel`;
- `pappai_send_file({path, name?})` and `pappai_request_file({folder, prompt, multiple?, overwrite?})`, which exchange files with the person at the terminal. Their descriptions tell the agent that the request appears at the bottom of the terminal, so that it can say where to look.

The file tools are listed only in a session through [a lease lent to a call](leases.md#a-lease-for-one-call) that a person opened on a terminal of the panel, so never over HTTP. They run [`download` and `upload -d`](terminal.md#files-between-the-terminal-and-the-browser) in the sandbox of the session, which needs `exec`, and return when the person has answered; the other tools go on meanwhile, and `notifications/cancelled` ends the wait. `pappai_request_file` returns `{files: [paths]}`: one file, or with `multiple` as many as the person chose. Existing files are an error without `overwrite`.

`pappai_help({node, features?, schema?, doc?, description?})` returns the [catalog](workspace.md#browse-a-nodes-contract): its description tells the agent to start from the compact index and drill down with `features`. `pappai_call` takes an optional `version`, and for a method that declares `lease` also `read` and `write` (lists of absolute paths lent for the call) and `lease` (the lease object itself), as `pappai call --read --write --lease` do; see [a lease for one call](leases.md#a-lease-for-one-call).

`pappai_exec` is marked `destructiveHint`; `pappai_discover`, `pappai_help` and `pappai_subscribe` are marked `readOnlyHint`. An error is returned as `isError: true` with the error object as text. A stream buffers up to 1000 events or 4 MiB of output and reports what it dropped as `{"dropped": N}`. Output is decoded as UTF-8, each channel apart, so a character split between reads stays whole; invalid bytes become U+FFFD. A finished stream is released after the read that returns `closed: true`, or 10 minutes after it finished if nobody reads it; later reads answer `pappai.not_found`.

`pappai mcp` serves MCP on stdio with the identity of its socket; `pappai --as LEASE mcp` works through a lease, with `--tag NAME=VALUE` under a [tag](leases.md#working-through-a-lease). `--tools pappai_call,pappai_help` offers only the named tools: others are not listed and calling one fails. When the session cannot start (a closed lease, an unknown tool), its first request is answered with the reason and the connection ends.

## Connecting an MCP client

`POST /api/mcp` needs an OAuth bearer token. A client finds the authorization server through `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, then:

1. Registers itself at `/oauth/register`.
2. Sends the person to `/oauth/authorize` with PKCE (`S256` only).
3. The panel's consent page (`/connect`) shows the redirect host prominently and the client's unverified name, and asks which USER to act as, which template to use and what to name the lease.
4. The consent creates a lease under that USER, held by that USER, and records the redirect host on the lease.
5. The client exchanges the code at `/oauth/token`.

| Template | `rpc` | Files | `exec` |
| --- | --- | --- | --- |
| `full` | all of the USER's rights | `files: true` | yes |
| `readOnly` | read-only methods, events, discover | every key read-only | no |
| `isolated` | none | none | no |

Errors in the authorization request (an unknown client or redirect URI, a response type other than `code`, missing PKCE) are shown as an error page instead of being sent to the redirect URI: anyone can register a client with any redirect URI. Only the consent page's answer, approve or deny, goes back to the client.

An access token lives an hour, a refresh token 30 days. A refresh returns a new pair and revokes the previous access token; a refresh token works once, and presenting one that was already used revokes every token of that grant (the client must connect again). A registered client with no tokens, codes or pending requests is removed a day after registration.

Deleting the lease revokes the client's tokens; `$.lifecycle.stop` on it suspends the client.

`/api/mcp` follows the Streamable HTTP transport without SSE. `initialize`, sent alone and without `Mcp-Session-Id`, opens a session and returns its ID in that header; every other request must carry it (400 without it, 404 for an unknown or ended session; start again with `initialize`). `DELETE /api/mcp` with the header ends the session; `GET` answers 405. A session closes after 30 idle minutes. One lease keeps at most 16 sessions: opening another closes its least recently used one.
