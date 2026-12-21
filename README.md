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
npm run dev          # API on :4000, UI on http://localhost:5173 (proxied); register an organization on first visit
npm test             # server + upload-engine integration tests
npm run typecheck
npm run seed:demo    # optional: a demo organization with a full org chart (see below)
npm run seed:large   # optional: a 70,000-person organization for scale testing (see below)
```

`seed:demo` creates **Lumen Dynamics**: 45 people in 25 units nested up to three levels, with unit
leads, job titles, reporting lines, and two new hires not yet placed in a unit. Sign in as
`alex@lumen.example` / `demo password 2026` (an admin) and open **Organization settings →
Structure**. Everyone else is `firstname.lastname@lumen.example` with the same password. Run it with
the server stopped; it uses `DATA_DIR` like the server does, and does nothing if the demo is already
there.

`seed:large` creates **Megacorp** for scale testing: by default 70,000 people in about 4,800 units
across 10 divisions. It has seven levels of management (spans of 4–10), job titles, unit leads,
and 25 new hires not yet placed. Use `npm run seed:large -- --people=5000` for another size.
Sign in as `admin@mega.example` (the CEO, an admin) with `demo password 2026`; every generated
person (e.g. `ada.garcia@mega.example`) uses the same password. It takes about 8 seconds: the
password is hashed once and the rows are inserted in one transaction, while the database's
constraints still check every row. Like `seed:demo`, run it with the server stopped against a
fresh `DATA_DIR`; it does nothing if Megacorp is already there.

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
| Accounts | Sign in and sign out with email and password. The email address is not verified yet. Every API route except `/api/health`, `/api/auth/*` and the public-link routes (`/api/public/*`) requires a signed-in user. |
| Organizations (multi-tenancy) | Each company registers its own **organization** and the person registering becomes its first admin. Everyone else joins through an **invitation link** that an admin creates for their email address (single use, expires after 7 days). A user belongs to exactly one organization. Organizations are fully isolated: another tenant's spaces, files, members and groups behave exactly like ids that don't exist (404). |
| Spaces | Every file and folder lives in a **space**, a separate file tree. Each user has a private **My files** space. Each organization has one **shared space** that every member can use. Each **group** has a space that only its members can use. The sidebar shows all your spaces. Search can cover the current folder or **all my spaces**. Files and folders (with everything inside them) can be moved between spaces; moving something into a shared space by drag and drop asks for confirmation first. |
| Organization admin | Admins (**Organization settings**) can invite people, change roles (`admin`/`member`; there is always at least one admin), remove members, rename the organization, and create, rename and delete groups and manage who is in them. The member list is searched and paged on the server, and each group card shows its first few members, with a dialog for the rest (search, add, remove), so this screen works the same for any organization size. Changes take effect on the user's next request. Removing a member signs them out and deletes their personal space; files they put in shared spaces stay. Deleting a group deletes its space. Admins cannot see other users' personal spaces, and only see a group's space if they are in the group. Admins also set the **sharing policy**: whether public links are allowed and whether members may share with other organizations. |
| Organization structure | Admins define how the organization is organized, under **Organization settings → Structure**. **Units** (divisions, departments, teams) nest up to 12 levels deep. Each unit can have a description and a **lead**. Every member can have a **unit**, a **manager** and a **job title**. The screen has a unit tree with member counts and a filter, plus a details pane showing the unit's path, lead and sub-units. Its people list can include sub-units, and is searched (name, email or title) and paged on the server. Bulk actions (*Move to unit…*, *Set manager…*) are all-or-nothing. Clicking a person opens their **profile**: their direct manager (with an expander for the managers above, so the profile stays compact), their details (title, unit, email, units they lead, team size) and their direct reports. Every person shown is a card you can click to open their profile in place, with *Back* to retrace your steps. Admins switch to a short edit form (title, unit, manager) with **Edit**, and the pencil in the people list opens it directly. People are chosen with a **type-to-search picker** rather than a dropdown of everyone. Invalid choices aren't offered: a unit can't be moved into its own subtree, and the picker greys out anyone who reports to the person, so they can't be chosen as manager. The server rejects them anyway. Deleting a unit moves its sub-units and people up to its parent, so nothing is lost. Removing a member hands their direct reports to that member's own manager. Every member can read the structure, like a company directory. Only admins can change it. |
| Org chart | **Organization settings → Org chart** draws the reporting lines top-down as cards (name, title, unit). A team of individual contributors is stacked in a column under its manager, which keeps wide organizations readable. Only what is on screen is loaded: the chart opens three levels deep, and each manager's team is fetched when you expand it, with direct and total counts on every card. *Expand all* is offered when the team shown has at most 2,000 people; for larger ones, focus on a team first. **Find a person** searches the whole organization, loads everything above them in one request, and scrolls to their card. **Show only this team** focuses on one manager, with a breadcrumb back up the chain. **Highlight unit** emphasises the people shown who are in a unit (or its sub-units), dims the rest, and jumps to the unit's lead. Zoom and *Fit* are available, and you can drag the background to pan. Clicking a card opens the person's profile, the same one as in the Structure tab. People with no manager and no reports are listed below the chart. Colour isn't used to tell units apart: with more than three units side by side, hues can't be told apart reliably. Every card prints its unit instead. |
| Sharing with people | Members of a space can share any file or folder in it with another user by email, from **any organization**, as a **viewer** (see, preview and download) or an **editor** (also upload, create folders, rename, move and delete *inside* it). Sharing a folder covers everything in it, now and later; when shares overlap, the strongest role applies. Recipients find items under **Shared with me**. They see the item but nothing above it: paths start at the shared item. They can't re-share, and can't delete, move or re-parent the shared item itself. Items never move between spaces through a share, so data stays in the organization that owns it. The owner sees who has access, can change roles and revoke access; recipients can remove an item from their list. Items with shares or links are marked in the file list. |
| Public links | Members can create one read-only **public link** per file or folder, optionally expiring after 24 hours, 7 days or 30 days. Anyone with the link can browse, search, filter, preview and download without signing in, in the same file browser as the app (read-only). Nothing above the linked item, and no internal ids, are revealed. The link can be copied again at any time, its expiry changed, or it can be turned off (a new link gets a new URL). |
| Search & filtering | Case-insensitive name search in the current folder's subtree or across all files. Filters: type category, size range, modified date. Sort by any column, with pagination. Results show where each file lives. |

Keyboard: `Delete` deletes, `F2` renames, `Enter` opens, `Ctrl/Cmd+A` selects all, `Esc` clears the selection.

## Upload protocol

```
POST   /api/uploads                     {spaceId?, parentId, fileName, size, mimeType?, chunkSize?, checksumSha256?, onConflict?}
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
* Access is checked again on `complete`. If the uploader has lost access to the space since starting, the
  upload fails with 404. If the destination folder was moved to another space, the file goes there with it.

## Other API endpoints

A location is a folder (`parentId`) or the top level of a space (`spaceId` with no `parentId`). When
`parentId` is given, the space comes from that folder. If `spaceId` is also given it must match.

```
POST   /api/auth/signup                  {organizationName, name, email, password}  → {user}; registers an organization, user is its admin
GET    /api/auth/invitations/:token      → {invitation: {organizationName, email, role, expiresAt}}  (public)
POST   /api/auth/invitations/:token/accept  {name, password}   → {user}; joins the organization with the invited email
POST   /api/auth/signin                  {email, password}        → {user}, sets session cookie
POST   /api/auth/signout                 revokes the session server-side
GET    /api/auth/me                      → {user: {id, email, name, role, organization: {id, name, sharing: {publicLinks, externalSharing}}}} or 401

GET    /api/spaces                       → spaces you can use: [{id, kind: personal|organization|group, name, groupId}]

GET    /api/nodes?spaceId=&parentId=&recursive=&q=&type=&category=&minSize=&maxSize=&modifiedAfter=&modifiedBefore=&sort=&order=&limit=&offset=
                                         recursive=true with neither spaceId nor parentId searches all your spaces
                                         → {items, total, permission}; items carry `shared` for space members
GET    /api/nodes/:id                    → {node, path, permission}; for shared items the path starts at the shared item
PATCH  /api/nodes/:id                    {name}         rename
DELETE /api/nodes/:id
POST   /api/nodes/move                   {ids, targetSpaceId?, targetParentId}   atomic, all-or-nothing; may cross spaces
POST   /api/nodes/delete                 {ids}
POST   /api/folders                      {spaceId?, parentId, name}
POST   /api/folders/ensure-path          {spaceId?, parentId, path: [..]}  mkdir -p

GET    /api/org                          → {organization}
PATCH  /api/org                          {name?, sharing?: {publicLinks?, externalSharing?}}  (admin)
GET    /api/org/members?q=&limit=&offset=  → {items: [{…member, groups: [{id, name}]}], total}; by name, paged (admin)
PATCH  /api/org/members/:id              {role}                                   (admin)
DELETE /api/org/members/:id                                                       (admin)
GET    /api/org/invitations              → pending invitations                    (admin)
POST   /api/org/invitations              {email, role?}  → {invitation, token}; the token is shown only once  (admin)
DELETE /api/org/invitations/:id                                                   (admin)
GET    /api/org/groups                   → [{id, name, spaceId, memberCount, preview: first 8 members}]  (admin)
GET    /api/org/groups/:id/members?q=&limit=&offset=  → {items: [{id, name, email}], total}  (admin)
POST   /api/org/groups                   {name, memberIds?}                       (admin)
PATCH  /api/org/groups/:id               {name}                                   (admin)
DELETE /api/org/groups/:id               deletes the group's space and its files  (admin)
PUT    /api/org/groups/:id/members/:userId                                        (admin)
DELETE /api/org/groups/:id/members/:userId                                        (admin)
GET    /api/files/:id/content            download (Range supported); ?disposition=inline to display safe types

GET    /api/org/units                    → {items: [{id, parentId, name, leadId, memberCount, totalMembers}], stats: {people, unassigned}}  (any member)
GET    /api/org/units/:id                → unit with description, lead, path, memberCount, totalMembers  (any member)
GET    /api/org/people?q=&unitId=&includeSubunits=&unassigned=&managerId=&forManagerOf=&limit=&offset=
                                         → {items: [{id, name, email, title, unitId, managerId, managerName, directReports, totalReports, canManage?}], total}
                                         by name, ≤200 per page; forManagerOf (≤50 ids) flags who could manage them without a loop  (any member)
GET    /api/org/chart?rootId=&depth=&reveal=&limit=
                                         → {roots, nodes, truncated, loose, stats}: the tops of the reporting lines (or rootId)
                                         and `depth` levels of reports, never more than `limit` (≤5000) people; reveal adds
                                         everything needed to show one person  (any member)
POST   /api/org/units                    {name, description?, parentId?, leadId?}  → unit   (admin)
PATCH  /api/org/units/:id                {name?, description?, parentId?, leadId?}  rename / move with its subtree / change lead; null clears  (admin)
DELETE /api/org/units/:id                its sub-units and people move up to its parent  (admin)
GET    /api/org/people/:id               → {person, unitPath, managers (nearest first), directReports (first 50), leads}  (any member)
PATCH  /api/org/people/:id               {title?, unitId?, managerId?}; omitted = unchanged, null clears  (admin)
POST   /api/org/people/assign            {userIds, unitId?, managerId?}  → {items}; all or nothing  (admin)

GET    /api/nodes/:id/sharing            → {shares, link, policy}                 (space members)
POST   /api/nodes/:id/shares             {email, role: viewer|editor}  → share; 201, or 200 if the role was updated
PATCH  /api/shares/:id                   {role}                                   (space members)
DELETE /api/shares/:id                   revoke (space members) or leave (the recipient)
PUT    /api/nodes/:id/link               {expiresAt?: ISO date | null}  → link {token, expiresAt, active}; creates or updates
DELETE /api/nodes/:id/link               turn the public link off
GET    /api/shared-with-me               → {items: [{share: {id, role, sharedBy, organizationName, external}, node}]}

GET    /api/public/links/:token          → {root, organizationName, expiresAt}    (no sign-in)
GET    /api/public/links/:token/nodes?parentId=&recursive=&q=&type=…            list or search under the link (same filters as /api/nodes)
GET    /api/public/links/:token/nodes/:id   → {node, path}; path starts at the linked item
GET    /api/public/links/:token/files/:id/content   download / inline display, as above
GET    /api/health
```

Access to an item is `manage` for members of its space, otherwise `edit` or `view` from a share. Items
you can't access at all return 404. Items you can see but not change return 403. Invalid, expired and
turned-off public links all return the same 404 (`LINK_INVALID`).

Errors always have the shape `{ "error": { "code", "message", "details?", "requestId" } }`.

## Design notes (for extending it)

* **Layering:** routes (validation with zod) → services (business rules) → repositories (SQL) /
  storage. Everything is wired together in `server/src/container.ts`.
* **Tenancy:** `SpaceService` is the only place that decides who can access which space. Every
  `NodeService`/`UploadService` operation takes the acting `Principal` (user, organization, role) and
  goes through it. `OrgService` handles organization administration, and every query there is limited
  to the caller's organization. The schema enforces isolation too. Composite foreign keys mean a
  node's parent is always in the same space, and a group member or personal space always belongs to
  the same organization as its user and group.
* **Organization structure:** `OrgStructureService` owns it. Units are a per-organization tree
  (`org_units`). Each member's `unit_id`, `manager_id` and `title` are columns on `users`.
  Tenant isolation is enforced by the schema too. A composite foreign key keeps a unit's parent in
  the same organization. Triggers reject a unit, manager or unit lead from another organization,
  and reject anyone managing themselves. Loops (a unit inside its own subtree, A → B → A reporting)
  need recursive queries, which SQLite doesn't allow in triggers. The service checks them inside
  the write transaction instead. Bulk assignment checks the manager's own chain once, which is
  exact when everyone gets the same manager. Units have no `ON DELETE CASCADE` to their children,
  so a bug can't silently delete a subtree. Features that need the structure should use the
  service's helpers, which are scoped by organization id: `unitPath`, `unitSubtreeIds`,
  `unitMemberIds({includeSubunits})`, `managerChain` and `reportIds({indirect})`. The web client
  has unit-tree helpers in `web/src/lib/orgTree.ts`. Limits: 12 levels and 10,000 units per
  organization. Names are unique among siblings, case-insensitively.
* **Scale (tested with 70,000 people and 3,286 units):** nothing returns or renders a whole
  organization's people.
  * **Unit tree:** loaded in full, because it is small: 178 KB gzipped for 3,286 units.
  * **People:** always searched and paged. Lists are sorted by name; the `users_org_name` index
    serves the sort and deep pages (about 10 ms at offset 60,000).
  * **Org chart:** loads bounded slices from `GET /org/chart`.
  * **Team sizes and loop checks:** direct and total report counts, and the pickers' loop checks,
    come from an in-memory reporting hierarchy per organization. It is built in about 150 ms for
    70k people and dropped whenever reporting lines change. It lives in one process; running
    several server instances would need it moved to shared storage, or replaced by a closure table.
  * **Compression:** JSON responses over 1 KB are gzipped off the event loop (`compressJson`).
  * **Measured at 70k:** the Structure tab shows in about 0.35 s, the org chart in about 0.5 s and
    the Members tab in about 0.07 s, with no frame frozen longer than about 170 ms. Before this
    design, the slowest screen froze the page for minutes. Search matches are case-insensitive for
    ASCII only (SQLite `LIKE`).
* **Access control:** `NodeService.permissionOf` is the single decision point. Membership of the item's
  space (`SpaceService`) gives `manage`. Otherwise the strongest share on the item or any ancestor gives
  `edit` or `view` (`ShareRepository.grantedRole`, one recursive query). Structural changes need `edit`
  on the *folder* being changed (create inside it; delete or move something out of it), so a
  recipient can never delete or move the item that was shared with them. Moving between spaces needs
  membership of both, so an item's organization never changes. Organization policy is part of the
  access query, not just a check at share time, so turning an option off takes effect immediately and
  turning it back on restores existing shares and links. `ShareService` manages shares and links and
  serves public-link browsing, which always resolves ids relative to the linked item.
* **Public link tokens** are 256-bit random values, stored as they are (unlike session tokens, which
  are hashed) so that members can copy a link again later. They are only ever returned to members of
  the item's space. Public responses carry `X-Robots-Tag: noindex`, and the token is in the URL
  fragment of the page (`#/s/<token>`), so it is never sent in a `Referer` header.
* **Upgrading:** migration 3 moves an existing installation into a *Default organization*. Every
  existing user joins it, the earliest becomes admin, and the previously shared tree becomes the
  organization's shared space, so nobody loses access. Migration 4 adds shares, public links, and the
  sharing policy (both options default to allowed). Migration 5 adds the organization structure.
  Existing members start with no unit, manager or title.
* **`BlobStore` interface** (`server/src/storage/BlobStore.ts`): implement it for S3, GCS or Azure
  to move content off local disk. Metadata never stores paths, only opaque keys.
* **Metadata in SQLite** (WAL mode, append-only migrations in `db/migrations.ts`). Moving to
  Postgres only touches the repository and upload SQL. Names are unique per folder,
  case-insensitively, within a space, and the database enforces this with an index.
* **Crash safety:** blob deletions go into a `blob_gc` queue in the *same transaction* as the
  metadata change, and the maintenance job works through it. A database trigger does the queueing,
  so it covers every path, including cascades from deleting a group, a user or an organization. Uploads stuck in `completing` after a
  crash are reset at startup. Staging directories with no session are swept.
* **One file browser everywhere** (`web/src/components/browser/`). `FileBrowser` is the whole
  browsing experience: breadcrumbs, search and filters, the file list (selection, sorting, paging,
  search-result locations), drag and drop, keyboard shortcuts and the viewer. It is used for spaces,
  folders shared with you, *Shared with me* and public links. Each page provides only a `load`
  function (the signed-in API, the share list, or a public link), the search scopes, and the
  actions it allows (`ItemAction`: label, icon, minimum access, multi-select, shortcut keys). The
  browser hides actions the user's access doesn't allow. The viewer reads content through a
  `ContentSource` context, so it works with public links too. `TopBar` and `FolderTree` are shared
  in the same way. To add a feature (a new column, a grid view, thumbnails, a bulk action), add it
  here once rather than in each page. Browser code should only use `BrowserItem` fields, which are
  available from every source.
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
* **Ownership:** upload sessions belong to the user who started them. Files belong to spaces (see
  *Access control*), not to individual users.
* **Sharing with an email address** requires that the recipient already has an account. Shares are
  never handed to whoever registers that address later, because email ownership is not verified yet.

### Not included yet (intentional seams)

* Email verification, password reset, and changing name/email/password (none needed yet).
  SSO/OIDC can be added alongside the existing session model.
* Office document previews (would need server-side conversion, e.g. to PDF), thumbnails in the
  file list, and syntax highlighting.
* Read-only members of a space, sharing with whole groups, password-protected links, and an
  admin-wide overview of public links (the access checks live in `NodeService.permissionOf`).
* Organization structure: CSV/HRIS import, choosing the unit and manager when inviting someone,
  exporting the org chart (PNG/PDF), virtualized rendering for charts of many thousands of
  people, dotted-line (secondary) managers, and using the structure in sharing
  (e.g. "share with my unit"). The service's query helpers are the seam for that.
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

* `server/test`: 165 API tests. `orgStructure.test.ts` covers paged people search (filters, wildcards, totals, team sizes, loop flags, cache invalidation), unit counts and details, bounded org chart slices (depth, limit, focus, reveal, isolation), response compression and Members-tab paging, as well as units (nesting, sibling names, moves, loop and depth limits, deleting without losing anything), positions (loops in reporting lines, all-or-nothing bulk assignment, person details, what happens when a member is removed), read and write access by role, isolation between organizations (in the API and in the database itself), the query helpers, and the upgrade. `tenancy.test.ts` covers organization isolation, spaces, groups,
  invitations, administration and the upgrade migration. `sharing.test.ts` covers viewer and editor
  limits, nested shares, cross-organization sharing, the sharing policy, revocation (including
  mid-upload), hidden parent paths, and public links (scope, search, expiry, policy, ranges). The other tests include the inline-display policy (active content is never
  served inline) and missing/truncated stored content being reported as an explicit error. They also cover sign-up/sign-in/sign-out, validation, duplicate emails,
  throttling, session expiry and revocation, cross-origin rejection, and upload-session privacy, plus uploads (out of order, duplicates, corrupt or short chunks,
  checksum, expiry, lost staging, conflicts), downloads (ranges, If-Range, filename encoding),
  folders, moves (atomicity, cycles), deletion and garbage collection, search and filters, and
  input validation.
* `web/test/preview.test.ts`: 21 unit tests covering preview-type detection, binary detection, truncated
  UTF-8 decoding, the CSV parser and JSON formatting.
* `web/test/diagnose.test.ts`: 19 unit tests covering image format sniffing (PNG, JPEG, GIF, WebP,
  HEIC, AVIF, TIFF, …), header dimensions, and failure classification.
* `web/test/orgTree.test.ts`: 9 unit tests covering the client's unit-tree index (paths, subtrees, flattening for pickers, filtering, resilience to looping data), the shared name collator (including sorting 70,000 names) and initials.
* `web/test/uploadManager.test.ts`: 9 tests that run the upload engine against a real server through a transport that
  injects faults. They cover 30% request failure (before *and* after the server handles the
  request), pause/resume, resume after a "page reload", offline periods, expired sessions,
  folder uploads, cancel, non-retryable errors, and an expired session.
