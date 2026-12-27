# An APP from a manifest

pappai does not install code. You create the APP, give it permits and file keys, put its code somewhere it can read, and configure it with a manifest. This page walks through an APP with its own directory and a persistent handler. The manifest format is described in [applications](apps.md).

## 1. Create the APP with a file key

The APP below gets a key on `/workspace/apps/counter`, derived from the workspace key, and outgoing network access:

```sh
pappai call '~/+' '$.new.app' '{"name": "counter", "permissions": [{"network": true}],
  "files": {"open": [], "keys": {"code": {"origin": "~", "key": "workspace", "path": "/apps/counter", "access": "RW"}}}}'
```

A new APP is `unconfigured`. Change keys later with `$.files.set` and rights with `$.permissions.set`; see [file access](files.md) and [permissions](permissions.md).

## 2. Put the code in place

Use any means: `git clone`, `npm install`, an upload through the panel or `pappai files write`. A persistent handler reads calls as JSON lines on descriptor 3 and answers each with `{id, result}`:

```python
# /workspace/apps/counter/counter.py
import json, socket

chan = socket.socket(fileno=3).makefile('rw')
count = 0
for line in chan:
    msg = json.loads(line)
    if msg.get('method') == 'counter.next':
        count += 1
        chan.write(json.dumps({'id': msg['id'], 'result': {'count': count}}) + '\n')
        chan.flush()
```

Lines without `id` are notifications such as `$.event` and `$.cancel`.

## 3. Configure and start

```json
{"manifest": {
  "handlers": {"main": {"run": {"command": "/usr/bin/python3", "args": ["/workspace/apps/counter/counter.py"]}, "persistent": true}},
  "features": {"counter.next": {"type": "method", "handler": "main", "description": "Return the next number."}}
}}
```

```sh
pappai call APP_ID '$.app.configure' @counter.json
pappai call APP_ID '$.lifecycle.start'
pappai call APP_ID counter.next
```

Configuring a running APP restarts it with the new manifest. `$.app.configure` accepts `baseVersion` (0 for the first manifest) to refuse a concurrent change. An agent can write the manifest itself from the schema in [applications](apps.md) and call `$.app.configure` directly.

## Setup sessions

A configurator program can do steps 2 and 3 on behalf of whoever runs it, without the right to change the APP's rights. `pappai setup APP -- PROGRAM [ARG...]` opens a setup session (`$.app.setup`; the right to call it is as good as the right to configure the APP) and runs PROGRAM with `PAPPAI_SETUP` set to the ID of a setup [lease](leases.md). Through it the configurator reaches the APP's files and `/tmp`, writes secrets and submits the manifest:

```sh
echo '{"x": 1}' | pappai --as "$PAPPAI_SETUP" files write /workspace/apps/bot/config.json
pappai --as "$PAPPAI_SETUP" secret set token "$TOKEN"
pappai --as "$PAPPAI_SETUP" submit @manifest.json
```

PROGRAM runs as a child of the CLI, with the caller's own view of the files. A configurator that is itself an APP may use the setup lease from its own socket: through the lease, `secret set` and `secret list` reach the APP being set up, not the configurator's own secrets. The setup lease works while the APP is unconfigured or stopped. `submit` configures the APP and ends the session; a session closed without `submit` changes nothing. `pappai setup` prints `{"configured": true|false}`.

## Secrets

Store a secret with `$.secrets.set({key, value})` (or `pappai secret set` in a setup session) and use it in the manifest as `{{secret.token}}` in `run.env`, `run.stdin` or `run.tempFiles`. Nothing reads a secret back. See [secrets](apps.md#secrets).
