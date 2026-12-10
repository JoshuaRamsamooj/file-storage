import type { SQLInputValue } from 'node:sqlite';
import type { Db } from '../db/database.js';
import type { NodeQuery, NodeRecord, PathSegment, SortField } from '../domain.js';
import { categorySql } from '../lib/mime.js';

interface NodeRow {
  id: string;
  parent_id: string | null;
  type: 'folder' | 'file';
  name: string;
  size: number;
  mime_type: string | null;
  blob_key: string | null;
  checksum_sha256: string | null;
  created_at: number;
  updated_at: number;
}

const toRecord = (r: NodeRow): NodeRecord => ({
  id: r.id,
  parentId: r.parent_id,
  type: r.type,
  name: r.name,
  size: r.size,
  mimeType: r.mime_type,
  blobKey: r.blob_key,
  checksumSha256: r.checksum_sha256,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const SORT_COLUMNS: Record<SortField, string> = {
  name: 'name COLLATE NOCASE',
  size: 'size',
  updatedAt: 'updated_at',
  createdAt: 'created_at',
  type: 'mime_type',
};

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** All SQL touching the `nodes` table. No business rules live here. */
export class NodeRepository {
  constructor(private readonly db: Db) {}

  findById(id: string): NodeRecord | null {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** Case-insensitive lookup matching the uniqueness index. */
  findChildByName(parentId: string | null, name: string): NodeRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM nodes WHERE COALESCE(parent_id, '') = COALESCE(?, '') AND name = ? COLLATE NOCASE`)
      .get(parentId, name) as NodeRow | undefined;
    return row ? toRecord(row) : null;
  }

  insert(n: NodeRecord): void {
    this.db
      .prepare(
        `INSERT INTO nodes (id, parent_id, type, name, size, mime_type, blob_key, checksum_sha256, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(n.id, n.parentId, n.type, n.name, n.size, n.mimeType, n.blobKey, n.checksumSha256, n.createdAt, n.updatedAt);
  }

  rename(id: string, name: string, now: number): void {
    this.db.prepare('UPDATE nodes SET name = ?, updated_at = ? WHERE id = ?').run(name, now, id);
  }

  setParent(id: string, parentId: string | null, now: number): void {
    this.db.prepare('UPDATE nodes SET parent_id = ?, updated_at = ? WHERE id = ?').run(parentId, now, id);
  }

  replaceContent(
    id: string,
    c: { size: number; mimeType: string; blobKey: string; checksumSha256: string },
    now: number,
  ): void {
    this.db
      .prepare('UPDATE nodes SET size = ?, mime_type = ?, blob_key = ?, checksum_sha256 = ?, updated_at = ? WHERE id = ?')
      .run(c.size, c.mimeType, c.blobKey, c.checksumSha256, now, id);
  }

  /** Deletes the node; descendants are removed by ON DELETE CASCADE. */
  delete(id: string): void {
    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
  }

  /** Path from the root down to and including `id`. */
  pathTo(id: string): PathSegment[] {
    return this.db
      .prepare(
        `WITH RECURSIVE anc(id, parent_id, name, depth) AS (
           SELECT id, parent_id, name, 0 FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.id, n.parent_id, n.name, anc.depth + 1 FROM nodes n JOIN anc ON n.id = anc.parent_id
         )
         SELECT id, name FROM anc ORDER BY depth DESC`,
      )
      .all(id) as unknown as PathSegment[];
  }

  /** Blob keys of `id` (if a file) and every file beneath it (if a folder). */
  subtreeBlobKeys(id: string): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE sub(id) AS (
           SELECT id FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id
         )
         SELECT blob_key FROM nodes WHERE id IN (SELECT id FROM sub) AND blob_key IS NOT NULL`,
      )
      .all(id) as { blob_key: string }[];
    return rows.map((r) => r.blob_key);
  }

  isBlobReferenced(blobKey: string): boolean {
    return this.db.prepare('SELECT 1 FROM nodes WHERE blob_key = ? LIMIT 1').get(blobKey) !== undefined;
  }

  query(q: NodeQuery): { items: NodeRecord[]; total: number } {
    const params: SQLInputValue[] = [];
    const where: string[] = [];
    let cte = '';

    if (q.recursive) {
      if (q.parentId !== null) {
        cte = `WITH RECURSIVE sub(id) AS (
                 SELECT id FROM nodes WHERE parent_id = ?
                 UNION ALL
                 SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id
               ) `;
        params.push(q.parentId);
        where.push('id IN (SELECT id FROM sub)');
      }
      // Recursive from root = whole tree: no constraint needed.
    } else if (q.parentId === null) {
      where.push('parent_id IS NULL');
    } else {
      where.push('parent_id = ?');
      params.push(q.parentId);
    }

    if (q.text) {
      where.push(`name LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(q.text)}%`);
    }
    if (q.type) {
      where.push('type = ?');
      params.push(q.type);
    }
    if (q.category) where.push(`type = 'file' AND ${categorySql(q.category)}`);
    if (q.minSize !== undefined) {
      where.push(`type = 'file' AND size >= ?`);
      params.push(q.minSize);
    }
    if (q.maxSize !== undefined) {
      where.push(`type = 'file' AND size <= ?`);
      params.push(q.maxSize);
    }
    if (q.modifiedAfter !== undefined) {
      where.push('updated_at >= ?');
      params.push(q.modifiedAfter);
    }
    if (q.modifiedBefore !== undefined) {
      where.push('updated_at <= ?');
      params.push(q.modifiedBefore);
    }

    const whereSql = where.length ? `WHERE ${where.map((w) => `(${w})`).join(' AND ')}` : '';
    const dir = q.order === 'desc' ? 'DESC' : 'ASC';
    // Folders always sort before files, like desktop file managers.
    const orderSql = `ORDER BY (type = 'folder') DESC, ${SORT_COLUMNS[q.sort]} ${dir}, name COLLATE NOCASE ASC, id ASC`;

    const total = (this.db.prepare(`${cte}SELECT COUNT(*) AS c FROM nodes ${whereSql}`).get(...params) as { c: number }).c;
    const rows = this.db
      .prepare(`${cte}SELECT * FROM nodes ${whereSql} ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params, q.limit, q.offset) as unknown as NodeRow[];
    return { items: rows.map(toRecord), total };
  }

  enqueueBlobDeletion(blobKey: string, now: number): void {
    this.db.prepare('INSERT OR IGNORE INTO blob_gc (blob_key, enqueued_at) VALUES (?, ?)').run(blobKey, now);
  }

  pendingBlobDeletions(limit: number): string[] {
    const rows = this.db.prepare('SELECT blob_key FROM blob_gc ORDER BY enqueued_at LIMIT ?').all(limit) as {
      blob_key: string;
    }[];
    return rows.map((r) => r.blob_key);
  }

  dequeueBlobDeletion(blobKey: string): void {
    this.db.prepare('DELETE FROM blob_gc WHERE blob_key = ?').run(blobKey);
  }
}
