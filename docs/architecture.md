# Architecture

Three components cooperate around one directory (the asset root), with a
small access service for private slugs. Nothing else exists: no database, no
message bus, no deploy service.

## The asset root

```
<root>/
├── <slug>/                  one directory per asset
│   ├── index.html           static content, served as files
│   ├── app.json             optional manifest: makes the slug a docklet
│   ├── access.json          optional policy: makes the slug private
│   └── server.js            docklet code (entry named by the manifest)
├── .data/<slug>/            per-app persistent state (host disk)
└── .gateway/
    ├── routes/*.caddy       generated route fragments, one per docklet
    ├── access-key           cookie signing key for private slugs (0600)
    └── logs/                service logs when installed via the installers
```

Slug names must match `^[a-z0-9][a-z0-9-]{0,40}$`. Dot-directories are
infrastructure and are hidden from the gateway's listings and requests.

## The gateway (`bin/serve.sh` + `gateway/Caddyfile`)

A Caddy container serves the asset root, mounted read-only at `/srv`, on one
published port (default 8080). Static slugs are served by `file_server` with a
directory index at `/`. Dynamic slugs are matched first by imported route
fragments and reverse-proxied to their app container; `reverse_proxy`
terminates matched requests, so proxied slugs never fall through to the file
server.

The container is hardened: read-only rootfs, all capabilities dropped except
`NET_BIND_SERVICE`, `no-new-privileges`, memory and pid caps. Its admin API is
bound to localhost inside the container's own network namespace and is never
published; the deployer reaches it exclusively through
`docker exec <gateway> caddy reload`, which applies route changes with zero
downtime.

Because the host filesystem does not exist inside the gateway container, a
symlink or path traversal placed in an asset resolves inside the container
(where the target is absent) and returns 404 instead of leaking host files.

## The deployer (`bin/deployer.mjs`)

A zero-dependency Node script that runs a converge loop (default every 7
seconds, or exactly once with `--once`):

1. **Desired state**: scan the asset root for slugs with a valid `app.json`.
   Each desired app gets a content hash computed from file paths, sizes, and
   mtimes (dependency directories and dot-entries excluded).
2. **Actual state**: `docker ps` filtered by the `docklet-root` label.
3. **Converge**:
   - missing, hash-changed, or port-changed app: recreate its container
   - stopped app: start it
   - container without a manifest: remove it and its route
   - orphaned route file: delete it
4. **Routes**: write one fragment per app
   (`redir` + `handle_path /<slug>/* { reverse_proxy ... }`) and reload the
   gateway only when a fragment actually changed.

Manifests are validated before anything runs (slug pattern, entry path
confinement, port range, env key pattern); symlinked manifests are ignored.

When `docker ps` fails (Docker stopped, socket gone), each following pass
waits twice as long as the last, up to 5 minutes (`DOCKLETS_MAX_BACKOFF_MS`),
and the loop returns to its normal interval as soon as a pass succeeds. Other
failures, such as an app that cannot start, keep the normal interval so a fix
deploys promptly. A failure is logged when its reason or the wait changes, and
recovery is logged once; the Docker CLI's own error text goes into that line
instead of straight to the error log.

## The access service (`bin/access.mjs`)

A slug holding an `access.json` is private. The gateway asks the access
service about every request under a top-level name (Caddy `forward_auth`)
and routes `/.docklets/access/*` (login page, password unlock, secret-link
redeem) to it. The decision logic is `bin/access-core.mjs`, pure functions
over WebCrypto. `bin/serve.sh` runs the service as the hardened, read-only
`docklets-access` container on an internal network only the gateway joins;
in the container image it runs beside the receiver on `127.0.0.1:9100`.
Without it, the gateway fails closed. Details: [access.md](access.md).

## App containers

One per docklet, named `<prefix><slug>` (default `docklet-<slug>`):

| Mount / setting | Value |
|---|---|
| `/src` | the slug directory, read-only |
| `/app` | writable copy of `/src` made at start (dependency install target) |
| `/data` | `<root>/.data/<slug>`, read-write, survives everything |
| network | internal docker network only; no published ports |
| restart | `unless-stopped` (crash recovery without the deployer) |
| user | the deployer's uid:gid, never container root |
| `/app`, `/tmp` | per-container tmpfs (world-writable mode, vanish with the container) |
| hardening | `cap-drop ALL`, `no-new-privileges`, `--init`, memory and pid caps |

Start sequence: copy `/src` to `/app`, optionally run the runtime's dependency
install (`npm install --omit=dev` / `pip install -r requirements.txt`), then
exec the entry with `PORT` set from the manifest.

## Request flow

```
client → gateway :8080
           ├── ambiguous path (dot segments, //)  → 400
           ├── case variant of an app slug        → 404
           ├── /<name>/...  → forward_auth → access service
           │                   ├── public, or signed in → continue below
           │                   └── private, not signed in → 303 login page / 401
           ├── /<static-slug>/...  → file_server from /srv (read-only)
           └── /<docklet-slug>/... → strip prefix → reverse_proxy →
                                     docklet container :PORT (internal network)
```

Apps therefore see prefix-stripped paths: a request to `/<slug>/api/x`
arrives at the app as `/api/x`.

## Status feed and admin plane

Each converge pass ends by atomically writing `<root>/.status.json`: slug and
coarse state (`running`, `starting`, `exited`, `paused`) for apps, plus the
static slug list. The file is served by the gateway like any asset, so it
carries nothing beyond what the public listing already reveals.

With `DOCKLETS_ADMIN_PORT` set, the deployer also serves a local admin plane
(UI and JSON API) on `127.0.0.1`. Authentication is a bearer token stored at
`~/.config/docklets/admin-token`, outside the asset root. Endpoints:
`GET /api/status` (rich view: runtime, port, hash, container status),
`GET /api/logs/<slug>?tail=n` (capped at 500), and
`POST /api/restart|pause|resume/<slug>`. Pause renames the manifest to
`app.json.paused`; the converge loop removes the container and its route, the
gateway answers 404 for the slug while it is paused, and resume renames it back. The security design is documented in SECURITY.md.
