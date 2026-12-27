# Folder sync

`bin/sync.mjs` mirrors a local folder to a machine running the sync receiver
(`bin/receiver.mjs`). The local folder is the source of truth: after a sync,
the remote folder contains exactly the files the local one does. Files that
are gone locally are deleted remotely. Use it to publish a folder to a hosted
deployment, or to mirror a docklets asset root between your own machines.

## What a sync carries, and what it never touches

A sync moves regular files with relative paths. It never touches, in either
direction:

- dot-entries at any depth (`.data`, `.gateway`, `.status.json`, `.git`,
  dotfiles): generated state and app data stay where they are. In
  particular, a dynamic app's `/data` state is not part of its code and
  does not travel with a sync.
- symlinks: skipped by the client, refused by the receiver.
- the top-level `status` folder: reserved for the dashboard, which the
  receiver seeds on first start.
- the top-level `lost+found` folder: when the receiver's folder is a
  volume's root, the filesystem owns it, and fsck may recreate it readable
  by root only.

A `404.html` at the folder root syncs like any other file, so a custom
not-found page works on the far side.

After every applied sync the receiver reconciles worker markers: a slug
whose `app.json` names `"runtime": "worker"` gets an empty `.worker` file
beside it, and a slug whose manifest changed or went away loses a stale
one. The marker is what the gateway routes on ([manifest.md](manifest.md),
Workers); as a dot-entry it is never listed, read, or deleted by a sync.

A slug's `access.json` (which makes it private, see [access.md](access.md))
syncs like any other file, with one exception: leaving it out never makes a
docklet public. If it exists only on the receiver and the slug still has
other files in the manifest, the receiver keeps it and reports it as
`kept`. Name the slug with `--public` to remove it; removing the whole slug
removes it too.

A slug's `.searchable` file (which offers it to search engines when the
access service runs with `DOCKLETS_SEARCH=listed`, see
[access.md](access.md)) is a dot-entry, so no sync lists, reads or deletes
it. A session names the slugs to list or unlist instead (Protocol, below);
a slug it does not name keeps its setting, and a slug that loses all its
files loses the marker with them.

## Client

```sh
DOCKLETS_SYNC_URL=https://example.net \
DOCKLETS_SYNC_TOKEN=... \
node bin/sync.mjs ~/my-folder
```

| Setting | Meaning |
|---|---|
| `DOCKLETS_SYNC_URL` | base URL of the receiver (endpoints are appended) |
| `DOCKLETS_SYNC_TOKEN` | the sync token |
| `DOCKLETS_SYNC_TOKEN_FILE` | read the token from a file instead |
| `DOCKLETS_SYNC_TENANT` | the folder to sync into when the receiver is a cell (below) |
| `--dry-run` | report what would upload and what would be deleted, change nothing |
| `--yes` | required to sync an empty folder (which deletes everything remote) |
| `--public <slug>` | make a slug public: remove its `access.json` on the receiver even though the local folder has none (repeatable) |

The client fingerprints every file with sha256 and uploads only what the
receiver does not already have; unchanged files cost nothing.

## Receiver

```sh
DOCKLETS_ROOT=/srv/folder \
DOCKLETS_SYNC_TOKEN_HASH_FILE=/etc/docklets/sync-hash \
node bin/receiver.mjs
```

| Env | Default | Meaning |
|---|---|---|
| `DOCKLETS_ROOT` | required | the folder syncs apply to |
| `DOCKLETS_SYNC_TOKEN_HASH_FILE` | required | file holding the scrypt hash of the token, one hash per line |
| `DOCKLETS_SYNC_TOKEN_HASH_FILES` | unset | colon-separated extra hash files; a missing one is skipped |
| `DOCKLETS_RECEIVER_PORT` | 9000 | listen port (0 picks a free one) |
| `DOCKLETS_RECEIVER_ADDR` | 127.0.0.1 | listen address |
| `DOCKLETS_SYNC_MAX_BYTES` | 2 GiB | total size cap for the mirrored folder |
| `DOCKLETS_SYNC_MAX_FILES` | 20000 | manifest entry cap |
| `DOCKLETS_SYNC_MAX_FILE_BYTES` | 100 MiB | per-file cap |
| `DOCKLETS_DASHBOARD` | bundled | dashboard dir seeded to `<root>/status` once |

Mint the token hash with:

```sh
node bin/receiver.mjs --hash "$(head -c 32 /dev/urandom | base64)"
```

Store the printed hash in the hash file; keep the plaintext for the client.
The receiver re-reads the hash files on every request, so rotating a token
is a file write, no restart. An unreadable primary hash file fails closed.

A hash file may hold several hashes, one per line, and
`DOCKLETS_SYNC_TOKEN_HASH_FILES` can name extra files. Any hash in any
readable file authorizes, so two writers (a laptop and a second machine, or
a managed control plane publishing on your behalf) each hold their own
token and can be rotated or revoked independently. Extra files are optional
by design: one that is missing is skipped, while the primary file must
always be readable.

## Protocol

Six endpoints, all JSON except file bodies. Every request except
`GET /healthz` carries `Authorization: Bearer <token>`. `GET /healthz`
answers `{"ok":true,"features":["access"]}`; a writer checks `features`
before relying on the `access.json` keep rule.

1. `POST /sync/start` with `{"files":[{"path","size","sha256"}, ...]}`,
   plus an optional `"public":[slugs]` and optional `"listed":[slugs]` and
   `"unlisted":[slugs]`, which create or remove each slug's `.searchable`
   file when the session finishes. Answers
   `{"session","need":[paths],"extraneous":[paths],"kept":[paths]}`: what
   to upload, what the mirror will delete, and which `<slug>/access.json`
   files it keeps although the manifest omits them. One session at a time;
   a stale session (10 minutes) is discarded automatically.
2. `PUT /sync/file?session=S&path=P` with the raw file body. The receiver
   verifies size and sha256 while writing; a mismatch discards the upload
   (422). Files land in a hidden staging area, invisible to serving.
3. `POST /sync/finish` with `{"session"}`. Only now does the live folder
   change: staged files move into place, files absent from the manifest
   are deleted (except the kept `access.json` files), empty directories
   are pruned. During this step the
   receiver holds `.sync-lock`, which the deployer's converge pass honors,
   so a half-applied sync is never deployed. Answers
   `{"ok",added,updated,deleted,bytes}`.
4. `POST /sync/abort` with `{"session"}` discards the staging area and
   changes nothing.
5. `GET /sync/manifest` answers
   `{"files":[{"path","size","sha256"}, ...],"listed":[slugs]}`
   for the live tree, by the same rules as a client manifest (regular files
   only, sorted by path, dot-entries and the reserved folders excluded). A
   client that wants to change a few files fetches this, edits it, and
   runs a normal session with the result, so a partial update never
   deletes what it did not mean to.
6. `GET /sync/file?path=P` answers the raw bytes of one file as
   `application/octet-stream` with its `content-length`; 400 for a path
   the sync would never write (dot-entries, reserved folders, traversal),
   404 when the path is not a regular file.

Errors are explicit: 401 wrong token, 400 invalid manifest entry or path,
404 no such file, 409 concurrent session or missing uploads, 413 over a
size cap, 422 content mismatch. Only one session exists at a time, and a
second `/sync/start` that overlaps the first answers 409 even while the
first is still hashing.

## Cells: one receiver, one folder per tenant

A receiver started with `DOCKLETS_SYNC_HASH_DIR` instead of
`DOCKLETS_SYNC_TOKEN_HASH_FILE` serves a cell: every tenant has a folder
`<root>/<tenant>/` and a hash file `<hash dir>/<tenant>` (one hash per
line, as above). Every request names its tenant in the `X-Docklets-Tenant`
header (the sync client sends `DOCKLETS_SYNC_TENANT`), and the bearer token
must verify against that tenant's hash file: the header only chooses which
hashes are checked, so it opens nothing by itself. A tenant without a hash
file answers 401; a missing or malformed tenant answers 400.

Everything above holds per tenant: one session at a time per folder, a
lock and a staging area per folder, the dashboard seeded into each folder,
worker markers kept per folder. A cell has no deployer, so the receiver
writes each folder's `.status.json` after every applied sync. `/healthz`
lists `cell` in `features`.

Two endpoints exist only in a cell:

- `POST /sync/purge` (the tenant's own token) removes the tenant's folder
  whole. The credential stays valid; the next request starts an empty
  folder.
- `GET /sync/roots` lists the tenant folders on disk, for a control plane
  reconciling them against its records. It takes the cell credential from
  `DOCKLETS_CELL_ADMIN_HASH_FILE`, never a tenant token.

| Env | Meaning |
|---|---|
| `DOCKLETS_SYNC_HASH_DIR` | directory of per-tenant hash files; turns on cell mode |
| `DOCKLETS_CELL_ADMIN_HASH_FILE` | hash file for the cell credential (`/sync/roots`); unset = no listing |
