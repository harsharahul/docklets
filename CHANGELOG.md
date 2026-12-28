# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Docklets can stay out of search engines. With `DOCKLETS_SEARCH=listed`
  the gateway serves every public slug with `X-Robots-Tag: noindex` unless
  the slug holds an empty `.searchable` file; private slugs are always
  served that way. A sync session lists or unlists slugs by name, and
  `GET /sync/manifest` reports the listed ones. The default (`all`) is
  unchanged. `docs/access.md` and `docs/sync.md` describe it.
- `DOCKLETS_ROOT_REDIRECT` sets where the gateway redirects a request for
  `/` (default `/status/`). `docs/container.md` lists it with the other
  gateway settings.
- A secret link can keep its browser signed in: `access.mjs link <slug>
  --keep` (`"keep": true` on the link in `access.json`) sets a cookie valid
  for 400 days instead of 7. Revoking the link signs that browser out.
  `docs/access.md` describes it.
- `env.NOTIFY` for worker docklets on hosted names: `send(topic, data)`
  posts a signed webhook to each URL the owner registered for the app, so
  an agent hears that something changed without polling. Deliveries carry
  `X-Docklets-Event`, `X-Docklets-Timestamp` and an HMAC-SHA256
  `X-Docklets-Signature`, and are retried for about a day.
  `docs/manifest.md` has the API, the limits and how to verify a delivery;
  `examples/guestbook-worker` sends a notice for each new entry.

### Security

- The gateway refuses its hidden names (its own folders, a slug's access
  file, the file types it never serves) under any letter case, and any
  first path segment that starts with a dot other than `.docklets`,
  `.status.json` and `.well-known`. A paused app's manifest is hidden too.
- The sync receiver refuses names the disk cannot store and paths that are
  both a file and a folder, and an upload that cannot be stored fails that
  request only. Slug lists in a sync session hold at most 1000 names.
- A sync applies a slug's access file before the slug's other files and
  removes it after them, so a private docklet stays closed throughout a
  sync, including one that stops part way. A purged tenant folder leaves
  the served tree in one step.
- The sync receiver neither reads nor writes through a folder that is a
  symbolic link, and a link in the folder no longer fails the sync that
  removes it.
- A paused app serves nothing until it is resumed, and the gateway removes
  `Service-Worker-Allowed` from every response.
- Every access cookie sent for a slug is tried, so a stale or foreign one
  cannot hide a valid one. In a cell, one tenant holds at most half of the
  password-check slots.
- An access file over 64 KiB keeps its slug closed and is refused by a
  sync.

## [0.7.0] - 2026-11-06

### Added

- Connector calls for worker docklets on hosted names: a `connector` key in
  `app.json` (`true`, or `methods` and `paths` allow lists) lets the
  account's connected AI clients send the app requests, as the owner, to
  seed or sync its data or to test it after a publish. The app sees the
  call like a visitor's request, plus `X-Docklets-Caller: connector`,
  `X-Docklets-Client` and `X-Docklets-Request-Id`. `docs/manifest.md` and
  `docs/access.md` describe the key, the headers and the limits.
- `examples/hello-worker` and `examples/guestbook-worker` allow connector
  calls and answer `GET api/health`.

### Security

- The gateway removes `X-Docklets-Caller`, `X-Docklets-Client`,
  `X-Docklets-Request-Id` and `X-Docklets-Connector-Key` from every request,
  so a visitor cannot pass as a connector call.

## [0.6.0] - 2026-11-02

### Added

- A third manifest runtime, `"worker"`: the slug is an ES module exporting
  a fetch handler, served by a worker host behind the gateway instead of a
  container (no port, nothing idling). The receiver and the deployer keep an
  empty `.worker` marker beside such a manifest, and the gateway routes a
  marked slug to `DOCKLETS_WORKER_UPSTREAM` with the `/<slug>/` prefix
  stripped and the tenant, slug and prefix as headers; the access check
  runs in front of it as for every slug. Without a worker host attached the
  slug answers a readable 502 page. Self-hosted deployers report worker
  slugs `pending` until a local worker runtime exists. `docs/manifest.md`
  has the contract and limits; `examples/hello-worker` is a first handler.
- The gateway's document root can be set with `DOCKLETS_CADDY_ROOT`.
- `env.DB` for worker docklets on hosted names: the docklet's own SQLite
  database (`query`, `exec`, and a `kv` helper), documented in
  `docs/manifest.md` with its limits; `examples/guestbook-worker` keeps a
  guestbook in it.
- Cells: one container serving one folder per tenant. The receiver's cell
  mode (`DOCKLETS_SYNC_HASH_DIR`) keeps a folder, a hash file, a session,
  a dashboard and a status feed per tenant, chosen by `X-Docklets-Tenant`
  and proven by that tenant's own token; `POST /sync/purge` removes a
  tenant's folder and `GET /sync/roots` lists them for a control plane.
  The access service's per-tenant mode (`DOCKLETS_ACCESS_MULTI_ROOT`) keeps
  policies, cookie keys and failure limits per tenant. The gateway names
  the tenant from the host and checks `DOCKLETS_HOST_GUARD` before it
  answers anything. `DOCKLETS_CELL=1` runs the container as a cell, and
  the sync client addresses one tenant with `DOCKLETS_SYNC_TENANT`.

## [0.5.1] - 2026-10-28

### Fixed

- The deployer no longer floods its logs while Docker is stopped. Passes that
  cannot reach Docker back off from the poll interval up to 5 minutes
  (`DOCKLETS_MAX_BACKOFF_MS`) and return to normal on the first good pass; a
  failure is logged when its reason or the wait changes, recovery is logged
  once, and the Docker CLI's error text is folded into that line instead of
  being written to the error log on every pass. Failures that are not about
  reaching Docker keep the normal interval.

## [0.5.0] - 2026-10-27

### Upgrading

- Self-hosted and tunneled: re-run the setup wizard once
  (`curl -fsSL https://docklets.dev/install | bash`, or `install/setup.sh`
  from your checkout). It pulls this release, saves your folder and port to
  `~/.config/docklets/install.env`, and asks about nightly updates. After
  that, `install/update.sh` (or the nightly job) moves you from release to
  release.

### Added

- `install/update.sh` moves an install to the newest release: it switches
  the checkout to the newest `vX.Y.Z` tag, re-runs the platform installer
  with the saved settings, and restores the previous release if the gateway
  does not answer afterwards. `--check` only reports whether an update
  exists. Checkouts with local changes or on a branch other than `main` are
  left alone, and release candidates are skipped.
- Opt-in automatic updates: the setup wizard asks, and a yes installs a
  nightly job (launchd `com.docklets.updater`, or the systemd
  `docklets-updater.timer`) that runs the update between 3 and 5 am. The
  choice is saved in `~/.config/docklets/install.env` with the folder and
  port, and later re-runs keep it.
- The tunnel connector reports its docklets version to the edge as login
  metadata, so a managed edge can say when an update is available.

### Changed

- New installs from the setup wizard start on the newest release tag
  instead of `main`. Existing checkouts that follow a branch keep pulling
  it on re-run.
- The Linux installer restarts running services on every run, as the macOS
  installer already did, so a re-run (or an update) applies at once.

## [0.4.0] - 2026-10-26

### Upgrading

- Self-hosted and tunneled: pull, then re-run the installer (or restart the
  gateway service) so `bin/serve.sh` starts the new access service beside
  the gateway. Every request now passes through it, and the gateway answers
  `502` without it.
- Compose: the gateway joins the docklets container's network
  (`network_mode: "service:docklets"`), as in the updated example in
  `docs/container.md`, so it reaches the access service on `127.0.0.1:9100`.

### Fixed

- Sync receiver: a top-level `lost+found` is reserved like `status`, so it
  is never walked, listed, written, or pruned. When the receiver's folder
  is a volume's root, fsck can recreate that folder readable by root only
  after the volume is re-attached, and every manifest, start, and finish
  then failed with a 500.
- Connector: the generated tunnel client config keeps frp's application
  heartbeat on (`transport.heartbeatInterval` 30s, timeout 90s). frp turns
  it off under tcpMux, which left a managed edge's Ping hook silent, so a
  name's "last seen" never advanced. A connector test runs the script
  against a stand-in tunnel client and checks the generated config.

### Added

- Private docklets: a slug holding an `access.json` is private. Visitors
  get in with a secret link (the token travels in the URL fragment, so it
  never reaches a server log) or a password; API clients use the link token
  as a `dkl_` bearer token, which the gateway strips before the app. The
  gateway asks a new access service (`bin/access.mjs`, decision logic in
  `bin/access-core.mjs`) about every request through `forward_auth`,
  refuses ambiguous paths and case variants of app slugs, marks private
  responses `Cache-Control: private`, and fails closed. Cookies are
  stateless HMACs bound to the credential that issued them, so revoking a
  link or changing the password logs out exactly its visitors. The access
  command (`node bin/access.mjs link | password | revoke | public | list`)
  writes the file and prints each secret once. `bin/serve.sh` runs the
  service as a hardened read-only container on an internal network only the
  gateway joins; the container image starts it beside the receiver. The
  sync receiver keeps a slug's `access.json` that a session
  omits (`--public <slug>` removes it), and `/healthz` advertises the
  feature. Private slugs are left out of the public status feed.
  Documented in `docs/access.md`; CI runs the full flow and a path-bypass
  matrix against the real gateway.
- Folder sync (`bin/sync.mjs` + `bin/receiver.mjs`): mirror a local folder
  to another machine over HTTPS. The client fingerprints files with sha256
  and uploads only changes; the receiver stages uploads, verifies every
  byte against the declared digest, and applies the mirror atomically
  behind a lock the deployer honors. Auth is a bearer token stored only as
  an scrypt hash. Documented in `docs/sync.md`; unit tests cover the
  protocol and CI runs a full round-trip.
- Container image (`Dockerfile`): the deployer, sync receiver, and tunnel
  connector in one image with the frp client baked in checksum-verified.
  Pairs with a stock caddy container serving the same folder. Documented
  in `docs/container.md`; CI builds the image and serves synced content
  through a tunnel end to end.
- Deployer app-runner modes (`DOCKLETS_DRIVER`): `docker` (the default,
  unchanged) or `none`, which publishes the status feed without running
  apps, for deployments without a docker socket. App folders show as
  `pending` on the dashboard in `none` mode.
- Connector `--fetch-only`: download and verify the tunnel client, then
  exit; lets images bake the binary at build time.
- Sync receiver: token hashes verify in both supported encodings
  (base64url and hex), so managed control planes can share one stored
  hash with the receiver.
- Published container image: every main push publishes the multi-arch
  image to `ghcr.io/harsharahul/docklets` (`:main` and `:sha-<commit>`).

- Not-found page: a request for a path nothing serves answers with a
  readable page naming the missing path instead of an empty response, in
  light or dark to match the visitor. An asset root's own `404.html`
  replaces it. CI covers the built-in page, its content type, and the
  override.
- Tunnel connector (`bin/connector.sh`): exposes a self-hosted asset root
  through any frp-compatible edge while files, containers, and data stay
  local. Dials out only, refuses to tunnel the admin plane, pins the frp
  client by version and per-platform sha256, keeps the ingress token outside
  the asset root, and reconnects automatically. Documented in
  `docs/tunnel.md`; CI runs a full tunnel round-trip (static asset and
  docklet API through a local edge, admin-port refusal, unknown-tenant 404).
- Websocket transport for the connector (`TUNNEL_PROTOCOL=wss`): the tunnel
  dials the edge as a TLS websocket, so it enters through HTTPS ingresses,
  reverse proxies, and CDNs, and works from networks that only allow
  outbound HTTPS. wss verifies the edge certificate against the system CA
  bundle or `TUNNEL_CA_FILE` and refuses to connect unverified. CI covers
  refusal without trust and a full round-trip through a TLS-terminating
  proxy.
- Managed-edge authentication for the connector (`TUNNEL_USER`): the
  connector can authenticate as an assigned user with a per-tenant token
  sent as connection metadata, so multi-tenant edges can validate and
  revoke tenants individually. Classic edge-wide token auth is unchanged
  and remains the default. CI covers both configuration shapes and a
  managed-mode round-trip.
- The installers manage the tunnel connector as a service
  (`com.docklets.connector` on macOS, `docklets-connector.service` on
  Linux) once `~/.config/docklets/connector.env` exists; installs without
  that config are unchanged, and the uninstaller removes the service
  either way.

- Receiver read endpoints: `GET /sync/manifest` lists the live tree by
  manifest rules and `GET /sync/file?path=` returns one file, so a client
  can change a few files without re-declaring the whole folder from
  scratch. Both sit behind the same bearer check as writes.
- Extra hash files for the receiver: a hash file may hold several hashes,
  one per line, and `DOCKLETS_SYNC_TOKEN_HASH_FILES` names optional extra
  files, so a second writer holds its own token and is revoked on its own.
  CI proves a second writer through the container image.

- README: docklets.dev as an MCP connector (Claude, ChatGPT, Claude Code,
  Codex, VS Code), pointing at docklets.dev/connect.

### Changed

- README, install wizard, and docs/tunnel.md describe the three ways to
  publish a docklets.dev name: from your own machine through the tunnel,
  hosted as a synced copy, or straight from an AI connector. Names are
  hosted on claim; a tunnel is granted per name on request.

### Fixed

- Receiver: two `POST /sync/start` requests that overlapped while the
  receiver hashed files already on disk could both proceed, and the later
  one silently replaced the first session. The slot is now reserved before
  hashing, so the second start answers 409 as documented.

## [0.3.0] - 2026-08-25

### Added

- The installers drop a filled-in `AGENTS.md` (plus a `CLAUDE.md` symlink)
  into the asset root, so any coding agent opened in that folder picks up the
  publishing instructions automatically. Both files are hidden from public
  serving. The README gains per-harness quick-start instructions.

## [0.2.1] - 2026-08-25

### Changed

- The gateway root (`/`) now redirects to the status dashboard instead of
  serving a browsable file index, so a public deployment no longer enumerates
  every slug. Individual routes are unaffected. The installers deploy the
  dashboard to `/status/` by default so the redirect always resolves.

### Security

- `admin-ui.html` is added to the gateway hide list, so installs that keep the
  deployer inside the asset root do not serve the admin UI shell publicly.

## [0.2.0] - 2026-08-25

### Added

- Public status feed: the deployer writes a minimal `.status.json` (slug and
  coarse run state only) into the asset root on every converge pass.
- Read-only status dashboard shipped in `dashboard/`, deployable as a plain
  static asset.
- Opt-in local admin plane (`DOCKLETS_ADMIN_PORT`): token-authenticated UI
  and API on 127.0.0.1 with restart, pause, resume, and capped log tailing.
  Token stored outside the asset root; strict Host allowlist; no cookies and
  no CORS grants. Pause and resume are manifest renames applied by the
  converge loop.
- Agent setup skill at `skills/docklets/SKILL.md` covering install, dashboard,
  admin plane, and publishing wiring.

### Security

- CI now asserts the admin plane's properties: 401 without the token, 403 on
  foreign Host headers, absence of CORS grants, slug validation, log tail cap,
  and that the public status feed carries no ports, paths, or hashes.

## [0.1.0] - 2026-08-24

### Added

- Gateway: hardened Caddy container serving an asset root read-only, with
  directory-per-route static hosting, security headers, and infrastructure
  files hidden from listings and requests.
- Deployer: host daemon that converges Docker to the `app.json` manifests in
  the asset root. One hardened container per dynamic asset (capabilities
  dropped, no-new-privileges, memory and pid caps, code mounted read-only,
  persistent `/data`), route files hot-reloaded into the gateway with zero
  downtime, redeploy on content change, cleanup on manifest removal.
- Runtimes: `node` (node:20-alpine) and `python` (python:3.12-alpine), with
  optional dependency install at container start.
- `--once` deployer mode for single-pass converge in tests and CI.
- Installers for macOS (launchd user services) and Linux (systemd user
  services), plus a macOS uninstaller that leaves the asset root untouched.
- `AGENTS.md`: drop-in publishing instructions for AI agents.
- Examples: static site and a zero-dependency guestbook app with a JSON API
  and persistent storage.
