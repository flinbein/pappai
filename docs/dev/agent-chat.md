# Agent chat

The panel recognizes named chat through the schemas advertised by `help()`. It sends the version advertised for each method and filters incoming updates by APP ID and session key.

| Method | Input | Output |
|---|---|---|
| `agent.session.list` | `{}` | `{"sessions":["inbox","daily"]}` |
| `agent.session.sendMessage` | `{"session":"daily","input":"Hello"}` | `{"accepted":true,"messageId":"…"}` |
| `agent.session.getHistory` | `{"session":"daily","limit":20}` | `{"messages":[…],"hasMoreBefore":false,"hasMoreAfter":false}` |

History pages are chronological. A single opaque `before` or `after` anchor selects the nearest records on that side. The default page ends at the newest record. Pass the session key with every session operation. Messages carry a stable ID, role and text. A user message can include its sender. The roles `event` and `method` identify inputs from other APPs. The history reader returns up to 8 KiB per record and marks shortened records with `truncated:true`.

An acknowledgement containing the same message ID as history lets the panel update a queued message even when the history notification arrives before the response. Creating a chat in the browser prepares its URL. The runner creates the session when it accepts the first message or a trigger starts work for that key. The browser remembers the last existing chat for each USER and APP.

## Optional features

- Publish `agent.session.historyChanged` to prompt readers to fetch new records.
- Expose `agent.session.status.get` and publish `agent.session.status.updated` with `status` and `session`.
- Expose `agent.session.interrupt` to let a permitted caller stop the current turn.
- Publish context estimates under `agent.session.context` when the selected configuration enables context tracking.

## Codex delivery

Each named session can run one turn at a time. A busy session can serve history and status reads during the turn. New chat messages attempt to steer that turn. A definitive steer refusal queues the message. An uncertain reply after a disconnected worker ends the send with an error so a retry cannot happen automatically.

The APP has a common pending-work limit and a separate concurrency setting for turns. A normal runner recovery restores pending entries. A turn interrupted by lost execution is recorded as interrupted. A legacy persistent Codex thread appears as `default` after converting the same APP to a named configuration.

Each session starts with the manifest's named subscriptions. The Codex `sessionSubscriptions` tool can read or replace the current session's map. Event routes can also supply a session key via a Pattern. If both routes match, the session receives one event with the IDs of all matching subscriptions. A route can specify a tracked queue action for an original event that is absent, pending or processing. A trigger's track rule takes precedence over a session subscription's track rule.

[Codex APPs](../codex.md) · [Runner protocol](runners/registry.md)
