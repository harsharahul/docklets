# Running docklets in a container

A prebuilt multi-arch image is published as
`ghcr.io/harsharahul/docklets:main` (also tagged `sha-<commit>`).

The repo's `Dockerfile` builds a single image with the node-side stack:
the deployer, the sync receiver, and the tunnel connector, supervised by
tini. The frp client is baked in at build time, checksum-verified, so
container start needs no network fetch.

The image deliberately does not include the gateway. Pair it with a stock
caddy container serving the same folder; on one host they share a network,
in a pod they share localhost. That keeps the serving container read-only
and the writing container without a public port.

## What runs, and when

| Process | Runs when |
|---|---|
| deployer | always; `DOCKLETS_DRIVER` defaults to `none` in the container (status feed only, no app containers) |
| access | always, on `127.0.0.1:9100`: the gateway's default upstream for private slugs (see docs/access.md); its key is created under `<root>/.gateway/` |
| receiver | `DOCKLETS_SYNC_TOKEN_HASH_FILE` is set |
| connector | the file named by `DOCKLETS_CONNECTOR_CONFIG` (default `/etc/docklets/connector.env`) exists |

With `DOCKLETS_CELL=1` the container serves a cell instead: one folder per
tenant under `DOCKLETS_ROOT`, the receiver in cell mode (it needs
`DOCKLETS_SYNC_HASH_DIR`, see docs/sync.md) and the access service keyed by
tenant. No deployer and no connector run; a cell serves files and worker
slugs only.

If any process exits, the container exits; let the supervisor (compose,
kubernetes, systemd) restart it.

## Environment

| Env | Default | Meaning |
|---|---|---|
| `DOCKLETS_ROOT` | required | the mounted folder |
| `DOCKLETS_DRIVER` | `none` | app runner mode; `docker` needs a docker socket, which this container does not have |
| `DOCKLETS_SYNC_TOKEN_HASH_FILE` | unset | enables the receiver (see docs/sync.md) |
| `DOCKLETS_SYNC_TOKEN_HASH_FILES` | unset | colon-separated extra hash files for additional writers |
| `DOCKLETS_RECEIVER_ADDR` | `0.0.0.0` | receiver listen address inside the container |
| `DOCKLETS_CONNECTOR_CONFIG` | `/etc/docklets/connector.env` | connector config (see docs/tunnel.md) |
| `DOCKLETS_ACCESS_SECURE` | `auto` | `1` marks access cookies `Secure` regardless of the host (set it when the folder is only ever served over https) |
| `DOCKLETS_WORKER_UPSTREAM` | `127.0.0.1:9200` | host:port of a worker host for slugs with `"runtime": "worker"` (read by the gateway's Caddyfile); with nothing listening, such a slug answers the readable 502 page |
| `DOCKLETS_CADDY_ROOT` | `/srv` | the gateway's document root; a cell's gateway sets `/srv/{http.request.host.labels.2}` (one folder per host) |
| `DOCKLETS_HOST_GUARD` | `.*` | a regular expression the request's Host must match before the gateway answers anything; a cell's gateway sets the hosts it serves, for example `^[a-z0-9-]+\.docklets\.dev(:[0-9]+)?$`, so a deeper or foreign host never reaches a folder its labels happen to name |
| `DOCKLETS_SEARCH` | `all` | `listed` keeps public slugs out of search engines unless they hold an empty `.searchable` file (see docs/access.md) |
| `DOCKLETS_ROOT_REDIRECT` | `/status/` | where the gateway redirects a request for `/`; it may hold Caddy placeholders, for example `https://example.com/home/{http.request.host.labels.2}` |
| `DOCKLETS_CELL` | unset | `1` runs the container as a cell (above) |

## Compose example

Static serving plus sync on one host:

```yaml
services:
  docklets:
    build: .
    environment:
      DOCKLETS_ROOT: /folder
      DOCKLETS_SYNC_TOKEN_HASH_FILE: /etc/docklets/sync-hash
    ports: ["8080:8080", "127.0.0.1:9000:9000"]
    volumes:
      - ./folder:/folder
      - ./sync-hash:/etc/docklets/sync-hash:ro
  gateway:
    image: caddy:2.11-alpine
    # Shares the docklets container's network, as in a pod, so it reaches
    # the access service on 127.0.0.1:9100 (docs/access.md).
    network_mode: "service:docklets"
    volumes:
      - ./folder:/srv:ro
      - ./gateway/Caddyfile:/etc/caddy/Caddyfile:ro
      - ./folder/.gateway/routes:/etc/caddy/routes:ro
    read_only: true
    tmpfs: [/tmp, /data, /config]
```

Create `folder/.gateway/routes/00-placeholder.caddy` once (any comment
line) so caddy's route import always matches, mint the sync hash per
docs/sync.md, and sync from anywhere:

```sh
DOCKLETS_SYNC_URL=http://host:9000 DOCKLETS_SYNC_TOKEN=... \
  node bin/sync.mjs ~/my-folder
```

Add a connector config mount and the same container also gives the folder
a public URL through an frp edge (docs/tunnel.md).
