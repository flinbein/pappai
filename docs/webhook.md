# A persistent APP with a public webhook

Before starting, copy the bundled example into the workspace from an administrator terminal with `cp -R /opt/pappai/examples/webhook /workspace/webhook` on a fresh installation.

The Linux image includes a [webhook example](../examples/webhook/webhook.mjs) and its [file manifest](../examples/webhook/pappai-manifest.json). The process receives HTTP over a private Unix socket and checks a request secret. Incoming requests require `http:true`. Outbound connections require a separate `network:true` permission.

Set `PAPPAI_APP_HOST_TEMPLATE` on the controller, for example `{name}.apps.example.org`. Configure DNS, TLS and original Host forwarding on the reverse proxy for those names. The panel uses its own host from `PAPPAI_ORIGIN`.

Choose `call` in the panel and create the example APP. Replace the example secret with your own value.

Create it with `$.children.createApp({"name":"Webhook"})` on the parent. Call the following methods on the new APP in order.

**$.permissions.set**

```json
{
  "permissions": [
    {
      "read": "/workspace/webhook",
      "http": true
    }
  ]
}
```

**$.app.http.set**

```json
{
  "name": "telegram-demo"
}
```

**$.app.manifest.set**

```json
{
  "source": {
    "file": "/workspace/webhook/pappai-manifest.json"
  }
}
```

**$.app.options.set**

```json
{
  "values": {"webhookSecret": "replace-me"}
}
```

Open and start the new APP. The `listener` declared in the manifest starts automatically and owns the APP HTTP socket. The runner passes the saved secret to it through `TELEGRAM_WEBHOOK_SECRET`. Test the address of your installation.

```sh
curl https://telegram-demo.apps.example.org/healthz
curl https://telegram-demo.apps.example.org/webhook \
  -H 'X-Telegram-Bot-Api-Secret-Token: replace-me' \
  -H 'Content-Type: application/json' -d '{"update_id":42}'
```

Both requests return `200 ok`. An incorrect webhook secret returns 403. For a known, permitted name the proxy returns 503 while the APP is stopped, restarting or still opening its socket. An HTTP request alone does not launch a process. New connections after restart go to the new executor's socket. If the connection drops, the client decides whether it can safely repeat the request.

## Update a package

The controller watches one self-contained JSON file. It checks the path with the APP's own permissions on each read. The manifest directory is the default working directory for a file source. A relative `cwd` resolves against that directory. An inline source requires an absolute `cwd` for the process runner.

To rotate the secret, save the new `webhookSecret` with `$.app.options.set` and restart the APP. The permanent process keeps its current settings until restart. The secret is masked in option reads.

The runner can apply independent temporary routes when the manifest changes. Restart the APP to apply changes to the persistent listener. A source that becomes unreadable requires attention before restarting the APP. For delegated installation, constrain the source path and APP permissions in the permit. Use paths without symbolic links for such installations.

[Manage an APP](manage-app.md) · [File sources and HTTP routing](dev/manifest-http.md)
