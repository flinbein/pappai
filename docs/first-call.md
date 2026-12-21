# First call with the CLI

This walk-through runs pappai locally with Docker Compose, creates an APP from the container's root shell, configures it with a small manifest and calls its method. The root shell uses the administrator socket and acts as the workspace with owner rights.

## Start the controller

From the repository root, copy `examples/pappai.example.json` to `pappai.json`, adjust it (see [configuration](deploy.md#configuration)) and start the container:

```sh
docker compose up -d --build
docker compose exec controller pappai me
```

`pappai me` prints `{"id": "~", "type": "workspace", ...}`.

## Create and configure an APP

Open a shell in the container and create an APP under the workspace:

```sh
docker compose exec controller sh
APP=$(pappai call '~/+' '$.new.app' '{"name": "hello"}' | jq -r .id)
```

Write the manifest. The `greet` handler starts a process for every call; the input arrives through a [substitution](apps.md#substitutions) and the process's stdout is the result:

```sh
cat > /tmp/hello.json <<'EOF'
{"manifest": {
  "handlers": {
    "greet": {"run": {"command": "/bin/sh", "args": ["-c", "printf 'Hello, %s' \"$1\"", "sh", "{{input.name}}"], "stdout": "text"}}
  },
  "features": {
    "hello.greet": {"type": "method", "handler": "greet", "description": "Greet someone.",
      "schema": {"input": {"type": "object", "required": ["name"], "properties": {"name": {"type": "string"}}}}}
  }
}}
EOF
pappai call "$APP" '$.app.configure' @/tmp/hello.json
pappai call "$APP" '$.lifecycle.start'
```

The APP needs no file keys or permits for this: `/bin`, `/usr` and the other system directories are visible read-only in every sandbox.

## Call the method

```sh
pappai help "$APP"
pappai help "$APP" 'hello.*' --schema
pappai call "$APP" hello.greet '{"name": "Ann"}'
```

`help` shows the compact index of the APP: system interfaces such as `$.node` and the feature `hello.greet`; the second command adds its schema. The call prints `"Hello, Ann"`. An input without `name` fails with `pappai.invalid_input` before any process starts.

## Sign in to the panel

The panel needs SMTP in the configuration: a new person creates a passkey through an emailed link, then signs in with it. Create an owner account and a USER for yourself:

```sh
ACCOUNT=$(pappai call '~' '$.accounts.create' '{"email": "you@example.org", "owner": true}' | jq -r .id)
pappai call '~/+' '$.new.user' "{\"name\": \"you\", \"account\": \"$ACCOUNT\", \"permissions\": null, \"files\": {\"open\": [{\"action\": \"open\"}]}}"
```

`permissions: null` and opening every received key give this USER full access; see [permissions](permissions.md) and [file access](files.md) for narrower setups. Open the panel's origin and ask for a link with your address. Open the link from the email, create a passkey, and sign in with it on the sign-in page. See [accounts and sign-in](accounts.md).

Next: [an APP from a manifest](app-setup.md) with its own files, secrets and a persistent handler.
