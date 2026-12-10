# File Storage System

A file storage service with a web UI. It supports **resumable chunked uploads** for very large
files, folders, drag-and-drop, move/rename/delete, and search with filters.

```
server/   Node.js + TypeScript + Express 5 REST API, SQLite metadata (node:sqlite), filesystem blobs
web/      React + TypeScript (Vite) single-page app, including the resumable upload engine
```

## Quick start

Requires Node.js ≥ 22.13 (no native modules; SQLite is built into Node).

```bash
npm install
npm run dev          # API on :4000, UI on http://localhost:5173 (proxied); create an account on first visit
npm test             # server + upload-engine integration tests
npm run typecheck
```

Production build (one process serves both the API and the UI):

```bash
npm run build
WEB_DIST_DIR=web/dist DATA_DIR=/var/lib/fss HOST=0.0.0.0 npm start
```

## Features

| Requirement | How it is met |
|---|---|
| Large files | Files are split into chunks (8 MiB by default, up to 10,000 chunks; 100 GiB default cap, configurable). Chunks are streamed to disk, so memory use stays flat whatever the file size. |
| Network resilience | Each chunk is retried with exponential backoff and jitter. Uploads wait (without using up retries) while the browser is offline and continue as soon as it reconnects. A stalled connection is detected and retried. Before (re)starting, the client asks the server which chunks it already has, so nothing gets re-sent. |
| Restart / resume | Session ids are saved in `localStorage` by file fingerprint. After a reload or crash, the upload panel lists interrupted uploads; re-selecting the file picks up where it left off. Server restarts are harmless because every chunk is committed durably and on its own. |
| Upload / download / delete | Downloads stream with `Range`/`If-Range` support, so browsers and download managers can resume them. Deleting a folder deletes everything inside it, and blob cleanup cannot leave orphans (see below). |
| Folders, move, drag & drop | Folder tree, breadcrumbs, and multi-select (click, Ctrl/Cmd, Shift). Drag rows onto folders in the table, tree or breadcrumbs to move them. Drag files *or whole folders* from the desktop to upload them; the folder structure is recreated. Moves are atomic, and moving a folder into its own subtree is rejected. |
| Built-in viewer | Click a file (or press Enter) to preview it full-screen. Use ←/→ to step through the folder's files and Esc to close. Supported: **images** (fit or actual size, shows dimensions), **video and audio** (streamed with seeking), **PDFs** (the browser's own PDF viewer), **text and code** (line numbers, line wrapping), **JSON** (pretty-printed), and **CSV/TSV** (rendered as a table). Text previews load only the first 512 KB. Other types (e.g. Office documents) offer a download instead. If an image can't be shown, the viewer finds out why and says so. Possible reasons: session expired, file deleted, server or network error (retried once automatically), contents not really an image (e.g. an iPhone HEIC photo renamed to `.png`), too many pixels, or a damaged file. |
| Accounts | Sign up with name, email and password; sign in and sign out. The email address is not verified yet. Every API route except `/api/health` and `/api/auth/*` requires a signed-in user. |
| Search & filtering | Case-insensitive name search in the current folder's subtree or across all files. Filters: type category, size range, modified date. Sort by any column, with pagination. Results show where each file lives. |

Keyboard: `Delete` deletes, `F2` renames, `Enter` opens, `Ctrl/Cmd+A` selects all, `Esc` clears the selection.

## Upload protocol

```
POST   /api/uploads                     {parentId, fileName, size, mimeType?, chunkSize?, checksumSha256?, onConflict?}
                                        → session {id, chunkSize, totalChunks, receivedChunks, ...}
PUT    /api/uploads/:id/chunks/:index   raw bytes; optional X-Chunk-Sha256 header (verified)
GET    /api/uploads/:id                 → which chunks are stored (used to resume)
POST   /api/uploads/:id/complete        → the created file (idempotent)
DELETE /api/uploads/:id                 abort
```

* Chunks may arrive in any order, in parallel, and any number of times. A chunk is written to a temp
  file, checked (size and SHA-256), then atomically renamed into place. A bad retry can never
  overwrite a good chunk.
* `complete` joins the chunks into a single blob, computes the file's SHA-256 (exposed as the `ETag`),
  and creates the file record in one transaction. Calling it again returns the same file, so a lost
  response does no harm.
* Name conflicts: `rename` (default, gives `file (1).txt`), `replace` (keeps the file id), or `fail`
  (rejected up front, before any bytes are sent).
* Idle sessions expire after 24 h. A maintenance job removes them along with their staged chunks.

## Other API endpoints

```
POST   /api/auth/signup                  {name, email, password}  → {user}, sets session cookie
POST   /api/auth/signin                  {email, password}        → {user}, sets session cookie
POST   /api/auth/signout                 revokes the session server-side
GET    /api/auth/me                      → {user} or 401

GET    /api/nodes?parentId=&recursive=&q=&type=&category=&minSize=&maxSize=&modifiedAfter=&modifiedBefore=&sort=&order=&limit=&offset=
GET    /api/nodes/:id                    node + breadcrumb path
PATCH  /api/nodes/:id                    {name}         rename
DELETE /api/nodes/:id
POST   /api/nodes/move                   {ids, targetParentId}   atomic, all-or-nothing
POST   /api/nodes/delete                 {ids}
POST   /api/folders                      {parentId, name}
POST   /api/folders/ensure-path          {parentId, path: [..]}  mkdir -p
GET    /api/files/:id/content            download (Range supported); ?disposition=inline to display safe types
GET    /api/health
```

Errors always have the shape `{ "error": { "code", "message", "details?", "requestId" } }`.

## Design notes (for extending it)

* **Layering:** routes (validation with zod) → services (business rules) → repositories (SQL) /
  storage. Everything is wired together in `server/src/container.ts`.
* **`BlobStore` interface** (`server/src/storage/BlobStore.ts`): implement it for S3, GCS or Azure
  to move content off local disk. Metadata never stores paths, only opaque keys.
* **Metadata in SQLite** (WAL mode, append-only migrations in `db/migrations.ts`). Moving to
  Postgres only touches the repository and upload SQL. Names are unique per folder,
  case-insensitively, and the database enforces this with an index.
* **Crash safety:** blob deletions go into a `blob_gc` queue in the *same transaction* as the
  metadata change, and the maintenance job works through it. Uploads stuck in `completing` after a
  crash are reset at startup. Staging directories with no session are swept.
* **Client upload engine** (`web/src/upload/UploadManager.ts`) has no framework dependency, and its
  transport can be swapped (XHR in the browser for progress events, fetch in tests and workers).
* **Serving user content safely:** downloads use `Content-Disposition: attachment`, `nosniff` and a
  sandboxing CSP. The viewer shows images and media through `<img>`/`<video>`/`<audio>`, and text
  through a Range `fetch`, so none of these need inline display. `?disposition=inline` is honoured
  only for an allowlist: PDF, raster images, video, audio and `text/plain` (sent as
  `text/plain; charset=utf-8`). These may be framed by this origin only. HTML, SVG, XML, scripts
  and unknown types are always attachments. Raster images, media and plain text stay inside a CSP
  sandbox. PDFs get only `frame-ancestors 'self'`, because browsers won't run their PDF viewer in a
  sandboxed document. Scripts inside a PDF run in the viewer's own sandbox, never with this origin.

### Authentication

* **Passwords** are hashed with scrypt (`lib/password.ts`). The parameters are stored inside each
  hash, so they can be raised later without breaking existing accounts. Passwords must be 8–128
  characters. Emails are compared case-insensitively.
* **Sessions** are random 256-bit tokens, sent in an `HttpOnly; SameSite=Lax` cookie (`Secure` when
  `COOKIE_SECURE=true`, which is the default in production). The database stores only a SHA-256 of
  each token. Sessions expire after 7 days of inactivity, and signing out revokes them on the server.
  A cookie was chosen over bearer tokens so that plain `<a href>` downloads are authenticated too.
* **CSRF:** besides SameSite, state-changing requests from a foreign `Origin` are rejected.
* **Brute force:** after 10 failed sign-ins for an account within 15 minutes, further attempts get
  `429`. This limit is held in memory per process. Wrong-password and unknown-email attempts return
  the same error and take about the same time, so the response doesn't reveal which emails are
  registered.
* **Ownership:** upload sessions belong to the user who started them. The file tree is a **shared
  team workspace**: every signed-in user sees and manages the same files.

### Not included yet (intentional seams)

* Email verification, password reset, and changing name/email/password (none needed yet).
  SSO/OIDC can be added alongside the existing session model.
* Office document previews (would need server-side conversion, e.g. to PDF), thumbnails in the
  file list, and syntax highlighting.
* Per-user or per-folder permissions (ownership/ACL checks would go in the services).
* Rate limiting beyond sign-in, quotas, audit log, trash/restore, versioning, folder download as zip,
  previews, virus scanning, multi-instance deployment (needs shared blob storage, Postgres, and a
  shared store for the sign-in limiter).

## Configuration (environment variables)

| Variable | Default | |
|---|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `4000` | |
| `DATA_DIR` | `./data` | Database, blobs, upload staging |
| `WEB_DIST_DIR` | – | Serve the built UI from here |
| `MAX_FILE_SIZE` | 100 GiB | |
| `DEFAULT_CHUNK_SIZE` / `MIN_CHUNK_SIZE` / `MAX_CHUNK_SIZE` | 8 MiB / 256 KiB / 64 MiB | |
| `MAX_CHUNKS` | 10000 | Chunk size is raised automatically to stay under this |
| `UPLOAD_SESSION_TTL_MS` | 24 h | Idle upload expiry |
| `MAINTENANCE_INTERVAL_MS` | 5 min | Expiry and blob garbage collection |
| `CORS_ORIGINS` | – | Comma-separated; empty means same-origin only |
| `SESSION_TTL_MS` | 7 days | Sign-in session idle timeout (sliding) |
| `COOKIE_SECURE` | `true` if `NODE_ENV=production` | Set `true` whenever served over HTTPS |
| `LOG_LEVEL` | `info` | JSON-lines logs with request ids |

## Tests

* `server/test`: 74 API tests. They include the inline-display policy (active content is never
  served inline) and missing/truncated stored content being reported as an explicit error. They cover sign-up/sign-in/sign-out, validation, duplicate emails,
  throttling, session expiry and revocation, cross-origin rejection, and upload-session privacy, plus uploads (out of order, duplicates, corrupt or short chunks,
  checksum, expiry, lost staging, conflicts), downloads (ranges, If-Range, filename encoding),
  folders, moves (atomicity, cycles), deletion and garbage collection, search and filters, and
  input validation.
* `web/test/preview.test.ts`: 21 unit tests covering preview-type detection, binary detection, truncated
  UTF-8 decoding, the CSV parser and JSON formatting.
* `web/test/diagnose.test.ts`: 19 unit tests covering image format sniffing (PNG, JPEG, GIF, WebP,
  HEIC, AVIF, TIFF, …), header dimensions, and failure classification.
* `web/test/uploadManager.test.ts`: 9 tests that run the upload engine against a real server through a transport that
  injects faults. They cover 30% request failure (before *and* after the server handles the
  request), pause/resume, resume after a "page reload", offline periods, expired sessions,
  folder uploads, cancel, non-retryable errors, and an expired session.
