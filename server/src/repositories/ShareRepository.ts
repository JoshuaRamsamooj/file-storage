import type { Db } from '../db/database.js';
import type { ShareRole } from '../domain.js';

/** Ancestors of a node, including the node itself. Parameter: node id. */
const ANCESTORS = `
  WITH RECURSIVE anc(id, parent_id) AS (
    SELECT id, parent_id FROM nodes WHERE id = ?
    UNION ALL
    SELECT n.id, n.parent_id FROM nodes n JOIN anc ON n.id = anc.parent_id
  )`;

/**
 * Whether a share from the node's organization to a user of `org_id` is
 * currently allowed. Parameters: node id, recipient's org id.
 */
const SHARE_ALLOWED = `
  EXISTS (SELECT 1 FROM nodes n JOIN spaces sp ON sp.id = n.space_id JOIN organizations o ON o.id = sp.org_id
           WHERE n.id = ? AND (o.id = ? OR o.allow_external_sharing = 1))`;

export interface ShareRow {
  id: string;
  node_id: string;
  user_id: string;
  role: ShareRole;
  created_by: string | null;
  created_at: number;
}

export interface LinkRow {
  id: string;
  node_id: string;
  token: string;
  created_by: string | null;
  created_at: number;
  expires_at: number | null;
}

/** SQL for user shares and public links. Access rules live in the services. */
export class ShareRepository {
  constructor(private readonly db: Db) {}

  /**
   * The strongest role granted to the user on the node or any of its
   * ancestors (shares on a folder cover everything below it), ignoring shares
   * that the node's organization policy currently disallows.
   */
  grantedRole(userId: string, userOrgId: string, nodeId: string): ShareRole | null {
    const row = this.db
      .prepare(
        `${ANCESTORS}
         SELECT MAX(CASE s.role WHEN 'editor' THEN 2 ELSE 1 END) AS level
           FROM node_shares s JOIN anc ON anc.id = s.node_id
          WHERE s.user_id = ? AND ${SHARE_ALLOWED}`,
      )
      .get(nodeId, userId, nodeId, userOrgId) as { level: number | null };
    return row.level === 2 ? 'editor' : row.level === 1 ? 'viewer' : null;
  }

  /** Which of `nodeIds` are shared directly with the user. */
  sharedWithUserAmong(userId: string, nodeIds: string[]): Set<string> {
    if (nodeIds.length === 0) return new Set();
    const rows = this.db
      .prepare(`SELECT node_id FROM node_shares WHERE user_id = ? AND node_id IN (${nodeIds.map(() => '?').join(', ')})`)
      .all(userId, ...nodeIds) as { node_id: string }[];
    return new Set(rows.map((r) => r.node_id));
  }

  /** Which of `nodeIds` have a user share or a public link. */
  sharedAmong(nodeIds: string[]): Set<string> {
    if (nodeIds.length === 0) return new Set();
    const marks = nodeIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT node_id FROM node_shares WHERE node_id IN (${marks})
         UNION SELECT node_id FROM share_links WHERE node_id IN (${marks})`,
      )
      .all(...nodeIds, ...nodeIds) as { node_id: string }[];
    return new Set(rows.map((r) => r.node_id));
  }

  // ------------------------------------------------------------ user shares

  findShare(id: string): ShareRow | null {
    return (this.db.prepare('SELECT * FROM node_shares WHERE id = ?').get(id) as ShareRow | undefined) ?? null;
  }

  findShareFor(nodeId: string, userId: string): ShareRow | null {
    return (
      (this.db.prepare('SELECT * FROM node_shares WHERE node_id = ? AND user_id = ?').get(nodeId, userId) as
        | ShareRow
        | undefined) ?? null
    );
  }

  insertShare(s: { id: string; nodeId: string; userId: string; role: ShareRole; createdBy: string; now: number }): void {
    this.db
      .prepare(
        `INSERT INTO node_shares (id, node_id, user_id, role, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.id, s.nodeId, s.userId, s.role, s.createdBy, s.now, s.now);
  }

  setShareRole(id: string, role: ShareRole, now: number): void {
    this.db.prepare('UPDATE node_shares SET role = ?, updated_at = ? WHERE id = ?').run(role, now, id);
  }

  deleteShare(id: string): void {
    this.db.prepare('DELETE FROM node_shares WHERE id = ?').run(id);
  }

  /** Shares of one node with the recipient's details, oldest first. */
  sharesOfNode(nodeId: string) {
    return this.db
      .prepare(
        `SELECT s.id, s.role, s.created_at,
                u.id AS user_id, u.name AS user_name, u.email AS user_email, u.org_id AS user_org_id,
                o.name AS user_org_name, c.id AS by_id, c.name AS by_name
           FROM node_shares s
           JOIN users u ON u.id = s.user_id
           JOIN organizations o ON o.id = u.org_id
           LEFT JOIN users c ON c.id = s.created_by
          WHERE s.node_id = ?
          ORDER BY s.created_at, s.id`,
      )
      .all(nodeId) as unknown as {
      id: string;
      role: ShareRole;
      created_at: number;
      user_id: string;
      user_name: string;
      user_email: string;
      user_org_id: string;
      user_org_name: string;
      by_id: string | null;
      by_name: string | null;
    }[];
  }

  /** Shares received by the user that the owning organization's policy currently allows, newest first. */
  sharesWithUser(userId: string, userOrgId: string) {
    return this.db
      .prepare(
        `SELECT s.id, s.node_id, s.role, s.created_at, o.id AS org_id, o.name AS org_name,
                c.name AS by_name, c.email AS by_email
           FROM node_shares s
           JOIN nodes n ON n.id = s.node_id
           JOIN spaces sp ON sp.id = n.space_id
           JOIN organizations o ON o.id = sp.org_id
           LEFT JOIN users c ON c.id = s.created_by
          WHERE s.user_id = ? AND (o.id = ? OR o.allow_external_sharing = 1)
          ORDER BY s.created_at DESC, s.id`,
      )
      .all(userId, userOrgId) as unknown as {
      id: string;
      node_id: string;
      role: ShareRole;
      created_at: number;
      org_id: string;
      org_name: string;
      by_name: string | null;
      by_email: string | null;
    }[];
  }

  // ------------------------------------------------------------ public links

  findLinkByNode(nodeId: string): LinkRow | null {
    return (this.db.prepare('SELECT * FROM share_links WHERE node_id = ?').get(nodeId) as LinkRow | undefined) ?? null;
  }

  /** The link with its node's organization policy. */
  findLinkByToken(token: string): (LinkRow & { org_id: string; org_name: string; allow_public_links: number }) | null {
    return (
      (this.db
        .prepare(
          `SELECT l.*, o.id AS org_id, o.name AS org_name, o.allow_public_links
             FROM share_links l
             JOIN nodes n ON n.id = l.node_id
             JOIN spaces sp ON sp.id = n.space_id
             JOIN organizations o ON o.id = sp.org_id
            WHERE l.token = ?`,
        )
        .get(token) as (LinkRow & { org_id: string; org_name: string; allow_public_links: number }) | undefined) ?? null
    );
  }

  insertLink(l: { id: string; nodeId: string; token: string; createdBy: string; now: number; expiresAt: number | null }): void {
    this.db
      .prepare('INSERT INTO share_links (id, node_id, token, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(l.id, l.nodeId, l.token, l.createdBy, l.now, l.expiresAt);
  }

  setLinkExpiry(id: string, expiresAt: number | null): void {
    this.db.prepare('UPDATE share_links SET expires_at = ? WHERE id = ?').run(expiresAt, id);
  }

  deleteLinkOfNode(nodeId: string): boolean {
    return Number(this.db.prepare('DELETE FROM share_links WHERE node_id = ?').run(nodeId).changes) > 0;
  }

  linkCreator(id: string | null): { id: string; name: string } | null {
    if (!id) return null;
    return (this.db.prepare('SELECT id, name FROM users WHERE id = ?').get(id) as { id: string; name: string } | undefined) ?? null;
  }
}
