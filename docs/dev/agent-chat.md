# Agent chat

The panel recognizes named chat through the schemas advertised by `help()`. It sends the version advertised for each method and filters incoming updates by APP ID and session key.

| Method | Input | Output |
|---|---|---|
| `agent.session.list` | `{}` | `{"sessions":["inbox","daily"]}` |
| `agent.session.sendMessage` | `{"session":"daily","input":"Hello"}` | `{"accepted":true,"messageId":"message-id"}` |
| `agent.session.getHistory` | `{"session":"daily","limit":20}` | `{"messages":[{"id":"message-id","role":"user","text":"Hello"}],"hasMoreBefore":false,"hasMoreAfter":false}` |

History pages are chronological. A single opaque `before` or `after` anchor selects the nearest records on that side. The default page ends at the newest record. Pass the session key with every session operation. Messages carry a stable ID, role and text. A user message can include its sender. An application event has role `event`. History created by an earlier runner can include entries with role `method`. The history reader returns up to 8 KiB per record and marks shortened records with `truncated:true`.

An acknowledgement containing the same message ID as history lets the panel update a queued message even when the history notification arrives before the response. Creating a chat in the browser prepares its URL. The runner creates the session when it accepts the first message or a trigger starts work for that key. The browser remembers the last existing chat for each USER and APP.

## Optional features

- Publish `agent.session.historyChanged` to prompt readers to fetch new records.
- Expose `agent.session.status.get` and publish `agent.session.status.updated` with `status` and `session`.
- Expose `agent.session.interrupt` to let a permitted caller stop the current turn.
- Publish context estimates under `agent.session.context` when the selected configuration enables context tracking.

## Model settings

The Codex runner advertises APP defaults under `agent.model` and saved session settings under `agent.session.model`.

| Method | Input example | Result |
|---|---|---|
| `agent.model.get` | `{}` | APP defaults for future sessions |
| `agent.model.set` | `{"model":"gpt-6.2-sol","effort":"high"}` | Updated APP defaults for future sessions |
| `agent.model.list` | `{}` | Available models and their supported efforts |
| `agent.session.model.get` | `{"session":"daily"}` | Saved pair for the named session |
| `agent.session.model.set` | `{"session":"daily","model":"gpt-6.2-sol","effort":"high"}` | Saved pair for the next turn in that session |

Model settings responses contain `model` and `effort`. A `null` session field appears as **Unknown** in the chat. The panel refreshes settings after `agent.session.model.updated` for the open session. This event includes `session`, `previous`, `current` and `changed`. The APP defaults event `agent.model.updated` reports changes to the defaults for new sessions.

## Codex delivery

Each named session can run one turn at a time. A busy session can serve history and status reads during the turn. New chat messages attempt to steer that turn. A definitive steer refusal queues the message. An uncertain reply after a disconnected worker ends the send with an error so a retry cannot happen automatically.

The APP has a common pending-work limit and a separate concurrency setting for turns. A normal runner recovery restores pending entries. A turn interrupted by lost execution is recorded as interrupted. New APPs start without sessions.

Manifest subscriptions route events to existing sessions. Event triggers can also supply a session key via a Pattern. The Codex `sessionSubscriptions` tool lets the agent list, read, create or remove its own subscriptions for the current session. If multiple routes match, the session receives one event with the IDs of all matching personal subscriptions. A route can specify a tracked queue action for an original event that is absent, pending or processing. A trigger's track rule takes precedence over a session subscription's track rule.

A session event trigger or subscription with `batch.key` can group up to 10 consecutive queued events from the same sender and session. The first event waits up to 200 ms when the session is idle. A busy session processes ready events when its current turn ends. Codex receives an object with `events` and `subscriptionReasons`, even for a single event or a one-shot event trigger. Each event includes `from`, `event`, `data`, `messageId` and `subscriptionIds`. `subscriptionReasons` maps each matched personal subscription name to its configured instruction or `null`. History keeps each event as a separate entry with its original message ID.

[Codex APPs](../codex.md) · [Runner protocol](runners/registry.md)
