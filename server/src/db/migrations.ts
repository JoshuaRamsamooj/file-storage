import type { DatabaseSync } from 'node:sqlite';

/**
 * Append-only list of schema migrations. Never edit a migration that has
 * shipped; add a new one instead.
 */
const MIGRATIONS: string[] = [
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
];

export function migrate(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
  const current = row.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[i]!);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(i + 1, Date.now());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
