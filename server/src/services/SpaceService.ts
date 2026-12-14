import { randomUUID } from 'node:crypto';
import type { Db } from '../db/database.js';
import type { Principal, SpaceKind } from '../domain.js';
import { notFound } from '../errors.js';

export interface SpaceDto {
  id: string;
  kind: SpaceKind;
  /** "My files" for the personal space, otherwise the organization or group name. */
  name: string;
  /** Set for group spaces. */
  groupId: string | null;
}

interface SpaceRow {
  id: string;
  kind: SpaceKind;
  name: string;
  group_id: string | null;
}

const toDto = (r: SpaceRow): SpaceDto => ({ id: r.id, kind: r.kind, name: r.name, groupId: r.group_id });

export const PERSONAL_SPACE_NAME = 'My files';

/**
 * Spaces visible to a user: their own personal space, their organization's
 * shared space, and the spaces of the groups they belong to. Always scoped to
 * the user's organization, so other tenants' spaces never match.
 * Parameters: user id, org id, user id.
 */
const ACCESSIBLE = `
  SELECT s.id, s.kind, s.group_id,
         CASE s.kind WHEN 'personal' THEN '${PERSONAL_SPACE_NAME}' WHEN 'organization' THEN o.name ELSE g.name END AS name
    FROM spaces s
    JOIN organizations o ON o.id = s.org_id
    LEFT JOIN user_groups g ON g.id = s.group_id
   WHERE s.org_id = ?
     AND (s.kind = 'organization'
          OR (s.kind = 'personal' AND s.owner_user_id = ?)
          OR (s.kind = 'group' AND EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = s.group_id AND m.user_id = ?)))`;

const KIND_ORDER = `CASE s.kind WHEN 'personal' THEN 0 WHEN 'organization' THEN 1 ELSE 2 END`;

/** Creation of spaces and the single source of truth for who may access which space. */
export class SpaceService {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** Spaces the user can access: personal first, then the organization's, then groups by name. */
  listAccessible(actor: Principal): SpaceDto[] {
    const rows = this.db
      .prepare(`${ACCESSIBLE} ORDER BY ${KIND_ORDER}, name COLLATE NOCASE, s.id`)
      .all(actor.orgId, actor.id, actor.id) as unknown as SpaceRow[];
    return rows.map(toDto);
  }

  accessibleIds(actor: Principal): string[] {
    return this.listAccessible(actor).map((s) => s.id);
  }

  /**
   * Throws 404 unless the user can access the space. Spaces of other users,
   * groups and organizations are indistinguishable from nonexistent ones.
   */
  requireAccess(actor: Principal, spaceId: string): SpaceDto {
    const row = this.db.prepare(`${ACCESSIBLE} AND s.id = ?`).get(actor.orgId, actor.id, actor.id, spaceId) as
      | SpaceRow
      | undefined;
    if (!row) throw notFound('Space');
    return toDto(row);
  }

  canAccess(actor: Principal, spaceId: string): boolean {
    return this.db.prepare(`${ACCESSIBLE} AND s.id = ?`).get(actor.orgId, actor.id, actor.id, spaceId) !== undefined;
  }

  /** Must run inside the caller's transaction (organization creation). */
  createOrganizationSpace(orgId: string): string {
    return this.insert(orgId, 'organization', null, null);
  }

  /** Must run inside the caller's transaction (user creation). */
  createPersonalSpace(orgId: string, userId: string): string {
    return this.insert(orgId, 'personal', userId, null);
  }

  /** Must run inside the caller's transaction (group creation). */
  createGroupSpace(orgId: string, groupId: string): string {
    return this.insert(orgId, 'group', null, groupId);
  }

  groupSpaceId(groupId: string): string {
    const row = this.db.prepare(`SELECT id FROM spaces WHERE kind = 'group' AND group_id = ?`).get(groupId) as
      | { id: string }
      | undefined;
    if (!row) throw notFound('Group space');
    return row.id;
  }

  private insert(orgId: string, kind: SpaceKind, ownerUserId: string | null, groupId: string | null): string {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO spaces (id, org_id, kind, owner_user_id, group_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, orgId, kind, ownerUserId, groupId, this.now());
    return id;
  }
}
