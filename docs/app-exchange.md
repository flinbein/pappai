# Events and method calls between APPs

Declare the publisher's event and schema in the selected runner configuration's `settings.features`. For example, `mail.received` can require a payload with a string field named `text`.

```json
{
  "mail.received": {
    "type": "event",
    "description": "An email arrived",
    "version": "1",
    "schema": {"data": {"type": "object", "required": ["text"], "properties": {"text": {"type": "string"}}}}
  }
}
```

Give the receiving APP permission for events from the publisher. Use a runner trigger to start an executor, or a subscription to deliver an event to a process or agent session. Declare the receiver's `methods` permissions separately if it calls a method on the publisher.

```json
{
  "permissions": [{"node": "mailbox-id", "events": "mail.received", "methods": "message.extractText"}]
}
```

Publish using the APP's RPC channel. Set `to` to an optional recipient ID or selector. The controller checks the publisher's contract and each receiver's event permissions. A successful publication returns `{}`. A schema or version mismatch rejects the publication. The runner decides which of its handlers receive an admitted event and when to deliver it.

See [Process Runner triggers and subscriptions](dev/runners/process.md) and [Codex APP sessions](codex.md).

## USER and browser tab subscriptions

A signed-in USER can open `/api/ws/web` on the panel host. Each connection starts with its own empty subscription list. The panel shares a connection across browser tabs in the same login session and routes notifications to the components that registered each listener. The controller checks the host, origin, session and USER permissions. Requests and notifications are JSON-RPC 2.0 text messages.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"subscriptions.add","params":{"subscriptions":[{"id":"mail","node":"mailbox-id","events":"mail.received"}]}}
{"jsonrpc":"2.0","id":1,"result":{}}
{"jsonrpc":"2.0","method":"event","params":{"from":"mailbox-id","event":"mail.received","subscriptionIds":["mail"],"data":{"text":"Hello"}}}
```

A connection subscription has a unique string `id`, an optional source selector `node`, and an optional `events` filter (true, a name pattern, or an array of patterns). Omitted filters match all permitted sources or events. A connection receives one notification containing the IDs of all matching subscriptions.

Use `subscriptions.add` or `subscriptions.set` with `{subscriptions: [...]}`, `subscriptions.delete` with `{ids: [...]}`, and `subscriptions.get` with `{}`. The controller must apply each subscription change synchronously while handling its request, before it begins processing the next request on that connection. A client can send `subscriptions.add` and then immediately request a data snapshot without waiting for the add acknowledgement; events may arrive before that acknowledgement or before the snapshot response. Match responses by request ID.

The connection supports `discover`, `help`, `call`, `checkPermissions`, `publish` and `cancel`. See [checking and narrowing permissions](permissions.md#checking-and-narrowing-permissions) for the restriction fields and an example. To cancel an outstanding `call` with ID 42 on that connection, pass `{"id":42}` to `cancel`. Disconnecting cancels outstanding calls. A command may already have taken effect. After reconnecting, register active listeners and fetch a fresh snapshot with `discover`. The controller does not replay missed events.
