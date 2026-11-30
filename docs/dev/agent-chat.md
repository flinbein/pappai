# Agent chat

The web panel recognizes chat through the schemas of two ordinary RPC methods in `help()`. Any runner can implement them. The panel tests sample inputs and outputs locally, including a nonempty history page. It uses the version advertised by each node when calling its methods.

| Method | Input | Output |
|---|---|---|
| `agent.sendMessage` | `{"input":"Hello"}` | `{"accepted":true,"messageId":"…"}` |
| `agent.getHistory` | `{"limit":20}`, optionally with `before` or `after` | `{"messages":[…],"hasMoreBefore":false,"hasMoreAfter":false}` |

Pages are chronological. The default page ends at the latest message. A single opaque anchor selects the nearest messages strictly before or after its ID. Codex accepts limits of 1–20. Each message carries a stable `id`, `role` and `text`. A user message may include its `sender` node ID. Assistant messages support Markdown in the panel. External events use the `event` role.

The Codex history reader returns up to 8 KiB of UTF-8 text per record and marks shortened messages with `truncated:true`. Anchors survive worker restarts. Reading far back through a large Codex conversation can require scanning multiple native history pages.

A runner that acknowledges a send with only `{"accepted":true}` can still provide chat. Returning the same message ID in the acknowledgement and history lets the panel reconcile a local queued message even if a history notification arrives first.

## Optional features

- Publish `agent.historyChanged` to tell subscribers to read new records. Readers still need permission to call the history method.
- Expose `agent.status.get({})` with a `status` of `idle` or `working`, and publish `agent.status.updated` on changes.
- Provide `agent.interrupt({})` to let an authorized caller stop an active turn.

## Persistent Codex delivery

The worker advertises `chatControls:true` in its `started` notification. A busy worker can receive a read request through `notify.chat` and reply under its call ID. This lets the user read history and status during generation.

When a follow-up arrives during the same sender's chat turn, the controller retains its queue entry and sends `notify` with `steer` and `expectedWorkId`. The runner checks the active work ID and sender before calling Codex. Its `steered` acknowledgement identifies the worker and message. Success removes the queue entry. A declined steer leaves the entry in its original position for ordinary delivery. If the worker disconnects with an acknowledgement outstanding, replay could duplicate an already accepted message, so the controller discards that ambiguous entry.

[Codex APPs](../codex.md) · [Runner protocol](runners/registry.md)
