import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** SQL, or a function for migrations that need to generate data (ids) while backfilling. */
type Migration = string | ((db: DatabaseSync) => void);

/**
 * Append-only list of schema migrations. Never edit a migration that has
 * shipped; add a new one instead.
 */
const MIGRATIONS: Migration[] = [
  /* 1: initial schema */ `
  CREATE TABLE nodes (
    id              TEXT PRIMARY KEY,
    parent_id       TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    type            TEXT NOT NULL CHECK (type IN ('folder', 'file')),
    name            TEXT NOT NULL,
    size            INTEGER NOT NULL DEFAULT 0,
    mime_type       TEXT,
    blob_key        TEXT,
    checksum_sha256 TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    CHECK ((type = 'file' AND blob_key IS NOT NULL) OR (type = 'folder' AND blob_key IS NULL))
  );
  -- Names are unique per folder, case-insensitively (like most desktop file systems).
  CREATE UNIQUE INDEX nodes_parent_name ON nodes (COALESCE(parent_id, ''), name COLLATE NOCASE);
  CREATE INDEX nodes_parent ON nodes (parent_id);
  CREATE INDEX nodes_name ON nodes (name COLLATE NOCASE);
  CREATE INDEX nodes_updated ON nodes (updated_at);

  CREATE TABLE upload_sessions (
    id                TEXT PRIMARY KEY,
    parent_id         TEXT REFERENCES nodes(id) ON DELETE CASCADE,
    file_name         TEXT NOT NULL,
    size              INTEGER NOT NULL,
    mime_type         TEXT NOT NULL,
    chunk_size        INTEGER NOT NULL,
    total_chunks      INTEGER NOT NULL,
    checksum_sha256   TEXT,
    on_conflict       TEXT NOT NULL CHECK (on_conflict IN ('rename', 'replace', 'fail')),
    status            TEXT NOT NULL CHECK (status IN ('pending', 'completing', 'completed')),
    result_node_id    TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    expires_at        INTEGER NOT NULL
  );
  CREATE INDEX upload_sessions_expires ON upload_sessions (expires_at);

  CREATE TABLE upload_chunks (
    upload_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
    idx       INTEGER NOT NULL,
    size      INTEGER NOT NULL,
    sha256    TEXT NOT NULL,
    PRIMARY KEY (upload_id, idx)
  );

  -- Blobs whose metadata has been deleted. Enqueued in the same transaction as
  -- the metadata change, and drained by the maintenance job, so a crash can
  -- never leave an orphaned blob or a dangling reference.
  CREATE TABLE blob_gc (
    blob_key    TEXT PRIMARY KEY,
    enqueued_at INTEGER NOT NULL
  );
  `,
  /* 2: users and sign-in sessions; upload sessions become owned by a user */ `
  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX users_email ON users (email COLLATE NOCASE);

  -- Only a SHA-256 of the session token is stored, so a database leak does
  -- not leak usable sessions.
  CREATE TABLE auth_sessions (
    token_hash   TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL
  );
  CREATE INDEX auth_sessions_user ON auth_sessions (user_id);
  CREATE INDEX auth_sessions_expires ON auth_sessions (expires_at);

  -- Pre-existing (anonymous) uploads keep a NULL owner, are unreachable, and expire normally.
  ALTER TABLE upload_sessions ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
  `,
  /* 3: multi-tenancy (organizations, groups, spaces) */ multiTenancy,
  /* 4: sharing with individual users and public links, with per-organization policy */ `
  -- Policy is checked on every access, so turning an option off immediately
  -- disables existing links/shares (and turning it back on restores them).
  ALTER TABLE organizations ADD COLUMN allow_public_links INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE organizations ADD COLUMN allow_external_sharing INTEGER NOT NULL DEFAULT 1;

  -- A grant of access to one node (and, for folders, everything below it) to
  -- one user, who may belong to any organization.
  CREATE TABLE node_shares (
    id         TEXT PRIMARY KEY,
    node_id    TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (node_id, user_id)
  );
  CREATE INDEX node_shares_user ON node_shares (user_id);

  -- Read-only links usable without signing in; at most one per node. The
  -- token is stored as-is (unlike session tokens) so the link can be copied
  -- again later; it is only ever shown to members of the node's space.
  CREATE TABLE share_links (
    id         TEXT PRIMARY KEY,
    node_id    TEXT NOT NULL UNIQUE REFERENCES nodes(id) ON DELETE CASCADE,
    token      TEXT NOT NULL UNIQUE,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );
  `,
  /* 5: organization structure (units, reporting lines, job titles) */ `
  -- A tree of organizational units (divisions, departments, teams) per
  -- organization. The composite self-reference keeps a unit's parent in the
  -- same organization. It has no ON DELETE action on purpose: the service
  -- moves sub-units up before deleting a unit, so nothing is lost silently.
  CREATE TABLE org_units (
    id           TEXT PRIMARY KEY,
    org_id       TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    parent_id    TEXT,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    lead_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    UNIQUE (id, org_id),
    FOREIGN KEY (parent_id, org_id) REFERENCES org_units(id, org_id),
    CHECK (parent_id IS NULL OR parent_id <> id)
  );
  -- Names are unique among siblings, case-insensitively.
  CREATE UNIQUE INDEX org_units_sibling_name ON org_units (org_id, COALESCE(parent_id, ''), name COLLATE NOCASE);
  CREATE INDEX org_units_parent ON org_units (parent_id);
  CREATE INDEX org_units_lead ON org_units (lead_user_id) WHERE lead_user_id IS NOT NULL;

  -- Each member's place in the structure. All optional: existing members start unassigned.
  ALTER TABLE users ADD COLUMN title TEXT;
  ALTER TABLE users ADD COLUMN unit_id TEXT REFERENCES org_units(id) ON DELETE SET NULL;
  ALTER TABLE users ADD COLUMN manager_id TEXT REFERENCES users(id) ON DELETE SET NULL;
  CREATE INDEX users_unit ON users (unit_id) WHERE unit_id IS NOT NULL;
  CREATE INDEX users_manager ON users (manager_id) WHERE manager_id IS NOT NULL;

  -- Tenant isolation for the references above (SQLite cannot add composite
  -- foreign keys to an existing table, and ON DELETE SET NULL on a composite
  -- key would also null org_id). Cycles need recursive queries, which SQLite
  -- does not allow in triggers, so OrgStructureService checks those.
  CREATE TRIGGER users_structure_insert BEFORE INSERT ON users
    WHEN (NEW.unit_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM org_units WHERE id = NEW.unit_id AND org_id = NEW.org_id))
      OR (NEW.manager_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.manager_id AND org_id = NEW.org_id))
  BEGIN
    SELECT RAISE(ABORT, 'org structure: unit and manager must belong to the same organization');
  END;
  CREATE TRIGGER users_structure_update BEFORE UPDATE OF unit_id, manager_id, org_id ON users
    WHEN NEW.manager_id = NEW.id
      OR (NEW.unit_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM org_units WHERE id = NEW.unit_id AND org_id = NEW.org_id))
      OR (NEW.manager_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.manager_id AND org_id = NEW.org_id))
  BEGIN
    SELECT RAISE(ABORT, 'org structure: a member cannot manage themselves, and unit and manager must belong to the same organization');
  END;
  CREATE TRIGGER org_units_lead_insert BEFORE INSERT ON org_units
    WHEN NEW.lead_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.lead_user_id AND org_id = NEW.org_id)
  BEGIN
    SELECT RAISE(ABORT, 'org structure: a unit lead must belong to the same organization');
  END;
  CREATE TRIGGER org_units_lead_update BEFORE UPDATE OF lead_user_id, org_id ON org_units
    WHEN NEW.lead_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.lead_user_id AND org_id = NEW.org_id)
  BEGIN
    SELECT RAISE(ABORT, 'org structure: a unit lead must belong to the same organization');
  END;
  `,
  /* 6: people lists are paged by name; this index serves the sort (and deep pages) without sorting the whole organization */ `
  CREATE INDEX users_org_name ON users (org_id, name COLLATE NOCASE, email, id);
  `,
];

/**
 * Introduces organizations (tenants), user groups and spaces, and scopes every
 * node to a space. Existing data is preserved: if there are users or files, a
 * "Default organization" is created, every existing user joins it (the
 * earliest becomes its admin), and the previously shared tree becomes the
 * organization's shared space, so nobody loses access to anything.
 *
 * Isolation is enforced by the schema as well as by the services: composite
 * foreign keys make it impossible for a node's parent to live in another
 * space, or for a group member or personal space to belong to another org.
 */
function multiTenancy(db: DatabaseSync): void {
  const now = Date.now();
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
  const hasData = count('users') > 0 || count('nodes') > 0;
  const defaultOrgId = hasData ? randomUUID() : null;
  const orgSpaceId = hasData ? randomUUID() : null;

  db.exec(`
  CREATE TABLE organizations (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );`);
  if (defaultOrgId) {
    db.prepare('INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
      defaultOrgId,
      'Default organization',
      now,
      now,
    );
  }

  // Rebuild users with a mandatory organization and role.
  const firstUser = db.prepare('SELECT id FROM users ORDER BY created_at, id LIMIT 1').get() as { id: string } | undefined;
  db.exec(`
  CREATE TABLE users_new (
    id            TEXT PRIMARY KEY,
    org_id        TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    role          TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    email         TEXT NOT NULL,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    UNIQUE (id, org_id)
  );`);
  db.prepare(
    `INSERT INTO users_new (id, org_id, role, email, name, password_hash, created_at, updated_at)
     SELECT id, ?, CASE WHEN id = ? THEN 'admin' ELSE 'member' END, email, name, password_hash, created_at, updated_at FROM users`,
  ).run(defaultOrgId, firstUser?.id ?? null);
  db.exec(`
  DROP TABLE users;
  ALTER TABLE users_new RENAME TO users;
  CREATE UNIQUE INDEX users_email ON users (email COLLATE NOCASE);
  CREATE INDEX users_org ON users (org_id);

  CREATE TABLE user_groups (
    id         TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (id, org_id)
  );
  CREATE UNIQUE INDEX user_groups_org_name ON user_groups (org_id, name COLLATE NOCASE);

  -- org_id is repeated so the composite keys guarantee group and user share an org.
  CREATE TABLE group_members (
    group_id TEXT NOT NULL,
    user_id  TEXT NOT NULL,
    org_id   TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (group_id, org_id) REFERENCES user_groups(id, org_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, org_id) REFERENCES users(id, org_id) ON DELETE CASCADE
  );
  CREATE INDEX group_members_user ON group_members (user_id);

  -- A space is an independent file tree: one per user (private), one per
  -- organization (shared by all members) and one per group (shared by its members).
  CREATE TABLE spaces (
    id            TEXT PRIMARY KEY,
    org_id        TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('personal', 'organization', 'group')),
    owner_user_id TEXT,
    group_id      TEXT,
    created_at    INTEGER NOT NULL,
    FOREIGN KEY (owner_user_id, org_id) REFERENCES users(id, org_id) ON DELETE CASCADE,
    FOREIGN KEY (group_id, org_id) REFERENCES user_groups(id, org_id) ON DELETE CASCADE,
    CHECK (
      (kind = 'personal' AND owner_user_id IS NOT NULL AND group_id IS NULL) OR
      (kind = 'group' AND group_id IS NOT NULL AND owner_user_id IS NULL) OR
      (kind = 'organization' AND owner_user_id IS NULL AND group_id IS NULL)
    )
  );
  CREATE UNIQUE INDEX spaces_personal ON spaces (owner_user_id) WHERE kind = 'personal';
  CREATE UNIQUE INDEX spaces_group ON spaces (group_id) WHERE kind = 'group';
  CREATE UNIQUE INDEX spaces_organization ON spaces (org_id) WHERE kind = 'organization';

  -- Only a SHA-256 of the invitation token is stored. One pending invitation per email per org.
  CREATE TABLE invitations (
    id         TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    email      TEXT NOT NULL,
    role       TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    token_hash TEXT NOT NULL UNIQUE,
    invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX invitations_org_email ON invitations (org_id, email COLLATE NOCASE);
  `);

  if (defaultOrgId) {
    db.prepare(`INSERT INTO spaces (id, org_id, kind, created_at) VALUES (?, ?, 'organization', ?)`).run(
      orgSpaceId,
      defaultOrgId,
      now,
    );
    const insertPersonal = db.prepare(
      `INSERT INTO spaces (id, org_id, kind, owner_user_id, created_at) VALUES (?, ?, 'personal', ?, ?)`,
    );
    for (const u of db.prepare('SELECT id FROM users').all() as { id: string }[]) {
      insertPersonal.run(randomUUID(), defaultOrgId, u.id, now);
    }
  }

  // Rebuild nodes with a mandatory space. The composite self-reference means
  // a parent is always in the same space as its children.
  db.exec(`
  CREATE TABLE nodes_new (
    id              TEXT PRIMARY KEY,
    space_id        TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id       TEXT,
    type            TEXT NOT NULL CHECK (type IN ('folder', 'file')),
    name            TEXT NOT NULL,
    size            INTEGER NOT NULL DEFAULT 0,
    mime_type       TEXT,
    blob_key        TEXT,
    checksum_sha256 TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    UNIQUE (id, space_id),
    FOREIGN KEY (parent_id, space_id) REFERENCES nodes(id, space_id) ON DELETE CASCADE,
    CHECK ((type = 'file' AND blob_key IS NOT NULL) OR (type = 'folder' AND blob_key IS NULL))
  );`);
  db.prepare(
    `INSERT INTO nodes_new (id, space_id, parent_id, type, name, size, mime_type, blob_key, checksum_sha256, created_at, updated_at)
     SELECT id, ?, parent_id, type, name, size, mime_type, blob_key, checksum_sha256, created_at, updated_at FROM nodes`,
  ).run(orgSpaceId);
  db.exec(`
  DROP TABLE nodes;
  ALTER TABLE nodes_new RENAME TO nodes;
  -- Names are unique per folder within a space, case-insensitively.
  CREATE UNIQUE INDEX nodes_parent_name ON nodes (space_id, COALESCE(parent_id, ''), name COLLATE NOCASE);
  CREATE INDEX nodes_parent ON nodes (parent_id);
  CREATE INDEX nodes_space_name ON nodes (space_id, name COLLATE NOCASE);
  CREATE INDEX nodes_updated ON nodes (updated_at);
  CREATE INDEX nodes_blob ON nodes (blob_key) WHERE blob_key IS NOT NULL;

  -- Every way a file can disappear (direct delete, folder delete, or a
  -- cascade from a deleted space, group, user or organization) queues its
  -- blob for deletion in the same transaction, so content is never orphaned.
  CREATE TRIGGER nodes_blob_gc_delete AFTER DELETE ON nodes WHEN OLD.blob_key IS NOT NULL
  BEGIN
    INSERT OR IGNORE INTO blob_gc (blob_key, enqueued_at) VALUES (OLD.blob_key, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  END;
  CREATE TRIGGER nodes_blob_gc_replace AFTER UPDATE OF blob_key ON nodes
    WHEN OLD.blob_key IS NOT NULL AND OLD.blob_key IS NOT NEW.blob_key
  BEGIN
    INSERT OR IGNORE INTO blob_gc (blob_key, enqueued_at) VALUES (OLD.blob_key, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
  END;

  ALTER TABLE upload_sessions ADD COLUMN space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE;
  `);
  db.prepare('UPDATE upload_sessions SET space_id = ?').run(orgSpaceId);
}

/**
 * Applies pending migrations, each in its own transaction. Foreign keys are
 * switched off while migrating (SQLite's recommended procedure for rebuilding
 * tables, which would otherwise cascade-delete referencing rows) and the
 * result is verified with foreign_key_check before committing.
 */
export function migrate(db: DatabaseSync, upTo = MIGRATIONS.length): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
  const current = row.v ?? 0;
  if (current >= upTo) return;
  const fkWasOn = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (let i = current; i < upTo; i++) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const migration = MIGRATIONS[i]!;
        if (typeof migration === 'string') db.exec(migration);
        else migration(db);
        const violations = db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length) {
          throw new Error(`Migration ${i + 1} left ${violations.length} foreign key violation(s)`);
        }
        db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(i + 1, Date.now());
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  } finally {
    if (fkWasOn) db.exec('PRAGMA foreign_keys = ON');
  }
}
