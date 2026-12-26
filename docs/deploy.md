# Deployment

The controller runs in one container. It reads one configuration file, stores its state in SQLite, serves the panel from a read-only directory and starts every process in a bubblewrap sandbox with cgroup v2 limits. A reverse proxy in front of it terminates TLS for the panel's host and for the hosts of APPs.

## The image

`Dockerfile` builds the controller on `node:26-alpine` with `bubblewrap`, `python3` (the `pappai` CLI, the file and PTY helpers) and `tini`, which runs as PID 1 and reaps orphaned sandbox processes. The controller starts as `node --enable-experimental-regexp-engine-on-excessive-backtracks src/server.ts`; the flag keeps a hostile regular expression in a permission schema from hanging it. It listens on port 8080 and on the administrator socket `/run/pappai-admin/rpc.sock`.

## Docker requirements

| Setting | Why |
|---|---|
| `cap_add: [SYS_ADMIN]` | bubblewrap creates namespaces and mounts as root, and the controller remounts `/sys/fs/cgroup` read-write to manage limits. The container does not need `--privileged` |
| `security_opt: [seccomp=unconfined]` | Docker's default seccomp profile refuses system calls bubblewrap needs. Sandboxes get their own seccomp filter that blocks new user namespaces |
| `security_opt: [apparmor=unconfined]` | On hosts with AppArmor (Ubuntu, Debian), Docker's default profile denies `mount`, so sandboxes cannot start |
| `security_opt: [systempaths=unconfined]` | Docker masks parts of `/proc` with read-only mounts; the kernel then refuses the fresh `/proc` each sandbox mounts (`bwrap: Can't mount proc on /proc: Operation not permitted`). Docker Desktop may not need it |
| `cgroup: private` | A host with cgroup v2, and a private cgroup namespace (Docker's default on cgroup v2). At start the controller moves every process of the cgroup root it sees into `pappai-init`, which must be the container's own root, never the host's |

Without cgroup v2 access the controller starts with a warning and resource limits disabled. Sandboxes keep uid 0 inside their own user namespace with every capability dropped.

## Volumes and files

| Path in the container | Contents |
|---|---|
| `/var/lib/pappai` (`paths.data`, `paths.tmp`) | `pappai.sqlite` with the tree, accounts, sessions and secrets; nodes' private `/tmp` directories |
| `/workspace` | Files of the workspace: the `workspace` key and the default `HOME` |
| `/run/secrets/pappai` | The configuration file, read-only |
| `paths.web` | The panel's files, read-only |

## Configuration

All settings are in one JSON file, `/run/secrets/pappai` by default, mounted read-only (a Compose or Kubernetes secret). pappai never changes it and reads no environment variables; `--config PATH` selects another file, for development. Changes take effect after a restart. An invalid file stops the controller with the file path and the offending field.

```json
{
  "origin": "https://pappai.example.eu",
  "listen": {"host": "0.0.0.0", "port": 8080},
  "http": {"trustProxy": true},
  "paths": {"data": "/var/lib/pappai", "sockets": "/run/pappai-sockets", "tmp": "/var/lib/pappai/tmp",
            "web": "/opt/pappai-web/node_modules/@flinbein/pappai-web/dist"},
  "smtp": {"host": "smtp.example.eu", "port": 465, "tls": "tls", "user": "pappai@example.eu", "password": "…", "from": "pappai <pappai@example.eu>"},
  "limits": {"memory": 2147483648, "cpu": 2, "processes": 512, "tmp": 1073741824},
  "apps": {"host": "pappai-app-{id}.example.eu"}
}
```

| Field | Meaning |
|---|---|
| `origin` | Required. Public origin of the panel: `https://host[:PORT]` or `http://localhost[:PORT]`, nothing else. Passkeys are bound to its host name: changing the host makes every passkey unusable (people create new ones through an emailed link); changing the scheme or port does not |
| `listen` | `host` (default `0.0.0.0`) and `port` (default `8080`) |
| `http` | `trustProxy` (default `false`): set it only when the controller is reachable solely through a [reverse proxy](#reverse-proxy) that appends the client address to `X-Forwarded-For`. The last entry of that header is then the client address, and sign-in requests get [per-address quotas](accounts.md#limits). Without it the header is ignored and only the global caps apply. Never set it when clients can reach port 8080 directly: they could then pick any address |
| `paths` | `data` (default `/var/lib/pappai`), `sockets` (per-process sockets, default `/run/pappai-sockets`), `tmp` (default `/var/lib/pappai/tmp`), `web` (the directory holding the panel's `index.html`, default `/run/pappai/web`) |
| `smtp` | `host`, optional `port`, optional `tls` (`tls` or `starttls`), `user`, `password`, `from`. Without it the controller starts with a warning and emailed links are unavailable; since every account creates its first passkey through a link, nobody can sign in to the panel, and only the CLI works |
| `limits` | Defaults for the workspace: `memory` and `tmp` in bytes (integers, at least 1048576), `cpu` in cores, `processes` a count |
| `apps` | `host`: the host name of APPs' public HTTP, with `{id}` in the first label standing for the APP's node ID. It must not match the panel host (`{id}.example.eu` with the origin `https://pappai.example.eu` is refused at start). Without it, APP HTTP is off. See [HTTP](apps.md#http) |

See [the example](../examples/pappai.example.json).

## The panel

The controller does not bundle the panel. Install [`@flinbein/pappai-web`](https://github.com/flinbein/pappai-web) on the host and mount it read-only:

```sh
npm install --prefix /srv/pappai-web @flinbein/pappai-web@VERSION
```

Mount `/srv/pappai-web` at `/opt/pappai-web` and set `paths.web` to `/opt/pappai-web/node_modules/@flinbein/pappai-web/dist`. To update, run `npm install` again with the new version; the controller needs no restart. Mount a directory above the one that gets replaced, as here: a bind mount of the replaced directory itself would keep showing the old files. Use a panel release compatible with the controller. Without `index.html` the panel host answers 503 and the controller logs a warning; the API keeps working.

## Compose

```yaml
services:
  controller:
    build: .
    ports: ["127.0.0.1:3000:8080"]
    secrets: [pappai]
    cap_add: [SYS_ADMIN]
    security_opt: [seccomp=unconfined, apparmor=unconfined, systempaths=unconfined]
    cgroup: private
    volumes:
      - platform:/var/lib/pappai
      - workspace:/workspace
      - /srv/pappai-web:/opt/pappai-web:ro
secrets:
  pappai:
    file: ./pappai.json
volumes:
  platform:
  workspace:
```

For a local installation use `"origin": "http://localhost:3000"` and `"apps": {"host": "pappai-app-{id}.localhost:3000"}`: browsers resolve every `*.localhost` name to the loopback address.

## Reverse proxy

The proxy routes two kinds of host names to port 8080 of the controller and must forward the original `Host` header: the controller tells the panel from an APP by it. Web sockets (`/api/ws/*`, and any path on an APP host) must pass through. An example with Traefik v3, a wildcard certificate from a DNS challenge and the controller's labels:

```yaml
services:
  traefik:
    image: traefik:v3.1
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --entrypoints.websecure.address=:443
      - --certificatesresolvers.le.acme.email=ops@example.eu
      - --certificatesresolvers.le.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.le.acme.dnschallenge.provider=cloudflare   # your DNS provider
    environment: [CF_DNS_API_TOKEN]
    ports: ["443:443"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - letsencrypt:/letsencrypt
  controller:
    # ... as above, without "ports"
    labels:
      - traefik.enable=true
      - traefik.http.services.pappai.loadbalancer.server.port=8080
      - traefik.http.routers.pappai.rule=Host(`pappai.example.eu`)
      - traefik.http.routers.pappai.entrypoints=websecure
      - traefik.http.routers.pappai.tls.certresolver=le
      - traefik.http.routers.pappai-apps.rule=HostRegexp(`^pappai-app-[0-9a-f-]+\.example\.eu$$`)
      - traefik.http.routers.pappai-apps.entrypoints=websecure
      - traefik.http.routers.pappai-apps.tls.certresolver=le
      - traefik.http.routers.pappai-apps.tls.domains[0].main=example.eu
      - traefik.http.routers.pappai-apps.tls.domains[0].sans=*.example.eu
volumes:
  letsencrypt:
```

`$` is Compose's escape for `# Deployment

The controller runs in one container. It reads one configuration file, stores its state in SQLite, serves the panel from a read-only directory and starts every process in a bubblewrap sandbox with cgroup v2 limits. A reverse proxy in front of it terminates TLS for the panel's host and for the hosts of APPs.

## The image

`Dockerfile` builds the controller on `node:26-alpine` with `bubblewrap`, `python3` (the `pappai` CLI, the file and PTY helpers) and `tini`, which runs as PID 1 and reaps orphaned sandbox processes. The controller starts as `node --enable-experimental-regexp-engine-on-excessive-backtracks src/server.ts`; the flag keeps a hostile regular expression in a permission schema from hanging it. It listens on port 8080 and on the administrator socket `/run/pappai-admin/rpc.sock`.

## Docker requirements

| Setting | Why |
|---|---|
| `cap_add: [SYS_ADMIN]` | bubblewrap creates namespaces and mounts as root, and the controller remounts `/sys/fs/cgroup` read-write to manage limits. The container does not need `--privileged` |
| `security_opt: [seccomp=unconfined]` | Docker's default seccomp profile refuses system calls bubblewrap needs. Sandboxes get their own seccomp filter that blocks new user namespaces |
| `security_opt: [apparmor=unconfined]` | On hosts with AppArmor (Ubuntu, Debian), Docker's default profile denies `mount`, so sandboxes cannot start |
| `security_opt: [systempaths=unconfined]` | Docker masks parts of `/proc` with read-only mounts; the kernel then refuses the fresh `/proc` each sandbox mounts (`bwrap: Can't mount proc on /proc: Operation not permitted`). Docker Desktop may not need it |
| `cgroup: private` | A host with cgroup v2, and a private cgroup namespace (Docker's default on cgroup v2). At start the controller moves every process of the cgroup root it sees into `pappai-init`, which must be the container's own root, never the host's |

Without cgroup v2 access the controller starts with a warning and resource limits disabled. Sandboxes keep uid 0 inside their own user namespace with every capability dropped.

## Volumes and files

| Path in the container | Contents |
|---|---|
| `/var/lib/pappai` (`paths.data`, `paths.tmp`) | `pappai.sqlite` with the tree, accounts, sessions and secrets; nodes' private `/tmp` directories |
| `/workspace` | Files of the workspace: the `workspace` key and the default `HOME` |
| `/run/secrets/pappai` | The configuration file, read-only |
| `paths.web` | The panel's files, read-only |

## Configuration

All settings are in one JSON file, `/run/secrets/pappai` by default, mounted read-only (a Compose or Kubernetes secret). pappai never changes it and reads no environment variables; `--config PATH` selects another file, for development. Changes take effect after a restart. An invalid file stops the controller with the file path and the offending field.

```json
{
  "origin": "https://pappai.example.eu",
  "listen": {"host": "0.0.0.0", "port": 8080},
  "http": {"trustProxy": true},
  "paths": {"data": "/var/lib/pappai", "sockets": "/run/pappai-sockets", "tmp": "/var/lib/pappai/tmp",
            "web": "/opt/pappai-web/node_modules/@flinbein/pappai-web/dist"},
  "smtp": {"host": "smtp.example.eu", "port": 465, "tls": "tls", "user": "pappai@example.eu", "password": "…", "from": "pappai <pappai@example.eu>"},
  "limits": {"memory": 2147483648, "cpu": 2, "processes": 512, "tmp": 1073741824},
  "apps": {"host": "pappai-app-{id}.example.eu"}
}
```

| Field | Meaning |
|---|---|
| `origin` | Required. Public origin of the panel: `https://host[:PORT]` or `http://localhost[:PORT]`, nothing else. Passkeys are bound to its host name: changing the host makes every passkey unusable (people create new ones through an emailed link); changing the scheme or port does not |
| `listen` | `host` (default `0.0.0.0`) and `port` (default `8080`) |
| `http` | `trustProxy` (default `false`): set it only when the controller is reachable solely through a [reverse proxy](#reverse-proxy) that appends the client address to `X-Forwarded-For`. The last entry of that header is then the client address, and sign-in requests get [per-address quotas](accounts.md#limits). Without it the header is ignored and only the global caps apply. Never set it when clients can reach port 8080 directly: they could then pick any address |
| `paths` | `data` (default `/var/lib/pappai`), `sockets` (per-process sockets, default `/run/pappai-sockets`), `tmp` (default `/var/lib/pappai/tmp`), `web` (the directory holding the panel's `index.html`, default `/run/pappai/web`) |
| `smtp` | `host`, optional `port`, optional `tls` (`tls` or `starttls`), `user`, `password`, `from`. Without it the controller starts with a warning and emailed links are unavailable; since every account creates its first passkey through a link, nobody can sign in to the panel, and only the CLI works |
| `limits` | Defaults for the workspace: `memory` and `tmp` in bytes (integers, at least 1048576), `cpu` in cores, `processes` a count |
| `apps` | `host`: the host name of APPs' public HTTP, with `{id}` in the first label standing for the APP's node ID. It must not match the panel host (`{id}.example.eu` with the origin `https://pappai.example.eu` is refused at start). Without it, APP HTTP is off. See [HTTP](apps.md#http) |

See [the example](../examples/pappai.example.json).

## The panel

The controller does not bundle the panel. Install [`@flinbein/pappai-web`](https://github.com/flinbein/pappai-web) on the host and mount it read-only:

```sh
npm install --prefix /srv/pappai-web @flinbein/pappai-web@VERSION
```

Mount `/srv/pappai-web` at `/opt/pappai-web` and set `paths.web` to `/opt/pappai-web/node_modules/@flinbein/pappai-web/dist`. To update, run `npm install` again with the new version; the controller needs no restart. Mount a directory above the one that gets replaced, as here: a bind mount of the replaced directory itself would keep showing the old files. Use a panel release compatible with the controller. Without `index.html` the panel host answers 503 and the controller logs a warning; the API keeps working.

## Compose

```yaml
services:
  controller:
    build: .
    ports: ["127.0.0.1:3000:8080"]
    secrets: [pappai]
    cap_add: [SYS_ADMIN]
    security_opt: [seccomp=unconfined, apparmor=unconfined, systempaths=unconfined]
    cgroup: private
    volumes:
      - platform:/var/lib/pappai
      - workspace:/workspace
      - /srv/pappai-web:/opt/pappai-web:ro
secrets:
  pappai:
    file: ./pappai.json
volumes:
  platform:
  workspace:
```

For a local installation use `"origin": "http://localhost:3000"` and `"apps": {"host": "pappai-app-{id}.localhost:3000"}`: browsers resolve every `*.localhost` name to the loopback address.

## Reverse proxy

The proxy routes two kinds of host names to port 8080 of the controller and must forward the original `Host` header: the controller tells the panel from an APP by it. Web sockets (`/api/ws/*`, and any path on an APP host) must pass through. An example with Traefik v3, a wildcard certificate from a DNS challenge and the controller's labels:

```yaml
services:
  traefik:
    image: traefik:v3.1
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --entrypoints.websecure.address=:443
      - --certificatesresolvers.le.acme.email=ops@example.eu
      - --certificatesresolvers.le.acme.storage=/letsencrypt/acme.json
      - --certificatesresolvers.le.acme.dnschallenge.provider=cloudflare   # your DNS provider
    environment: [CF_DNS_API_TOKEN]
    ports: ["443:443"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - letsencrypt:/letsencrypt
  controller:
    # ... as above, without "ports"
    labels:
      - traefik.enable=true
      - traefik.http.services.pappai.loadbalancer.server.port=8080
      - traefik.http.routers.pappai.rule=Host(`pappai.example.eu`)
      - traefik.http.routers.pappai.entrypoints=websecure
      - traefik.http.routers.pappai.tls.certresolver=le
      - traefik.http.routers.pappai-apps.rule=HostRegexp(`^pappai-app-[0-9a-f-]+\.example\.eu$$`)
      - traefik.http.routers.pappai-apps.entrypoints=websecure
      - traefik.http.routers.pappai-apps.tls.certresolver=le
      - traefik.http.routers.pappai-apps.tls.domains[0].main=example.eu
      - traefik.http.routers.pappai-apps.tls.domains[0].sans=*.example.eu
volumes:
  letsencrypt:
```

. Traefik forwards the original `Host` by default.

**Client addresses.** Traefik sets `X-Forwarded-For` itself: from a client it does not trust (the default, without `forwardedHeaders.trustedIPs` or `insecure` on the entry point) it drops the incoming `X-Forwarded-*` headers and writes the address it sees. The last entry is therefore the real client address, and `"http": {"trustProxy": true}` is safe as long as port 8080 is published only to the proxy (no `ports:` on the controller, as here). Behind a further proxy or CDN, list its ranges in `--entrypoints.websecure.forwardedheaders.trustedips=…` so that Traefik appends to the header it receives; the last entry is then still the address Traefik saw. The panel's session cookie is `__Host-pappai_session`, so APPs under the same domain can neither read nor replace it; a separate domain for APPs works the same way.

## First owner

Sign-in needs an account, and accounts are created by owners. Create the first one from the container's root shell:

```sh
docker compose exec controller pappai call '~' '$.accounts.create' '{"email": "you@example.eu", "owner": true}'
```

Then open the panel's origin and ask for a link with that address, or send it from the shell (the command prints only `{"sent": true}`; the link goes to the address and never to the terminal):

```sh
docker compose exec controller pappai call '~' '$.accounts.link' '{"account": "ACCOUNT_ID"}'
```

Open the link from the email, create a passkey, and sign in with it on the sign-in page. An account acts through its USER nodes; an owner may also elevate a tab to `~`. See [first call](first-call.md#sign-in-to-the-panel) and [accounts](accounts.md).

## Backups and upgrades

Stop the controller and archive both volumes: the database holds accounts, sessions, secrets and OAuth tokens, so keep the archive private.

```sh
docker compose stop controller
docker compose run --rm --no-deps -v "$PWD/backups:/backup" controller tar czf /backup/pappai.tgz -C / var/lib/pappai workspace
docker compose start controller
```

The controller upgrades the database schema at start, in order and forward only, so keep the backup and the previous image together for a rollback. There is no compatibility with v1 data: a v2 controller needs fresh volumes.
