import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import { transaction, type Db } from '../db/database.js';
import type { OrgRole, Principal } from '../domain.js';
import { AppError, badRequest, conflict, notFound } from '../errors.js';
import type { Logger } from '../logger.js';
import { isUniqueViolation, normalizeLabel } from '../lib/names.js';
import { containsPattern, likeAny } from '../lib/sql.js';
import type { OrgStructureService } from './OrgStructureService.js';
import type { SpaceService } from './SpaceService.js';

/** What members may share beyond the organization. Checked on every access, not only when sharing. */
export interface SharingPolicy {
  /** Public links (anyone with the link can view). */
  publicLinks: boolean;
  /** Sharing with users of other organizations. */
  externalSharing: boolean;
}

export interface OrganizationDto {
  id: string;
  name: string;
  sharing: SharingPolicy;
  createdAt: string;
}

export interface MemberDto {
  id: string;
  email: string;
  name: string;
  role: OrgRole;
  createdAt: string;
}

/** A member as listed on the Members tab, with the groups they belong to. */
export interface MemberListItemDto extends MemberDto {
  groups: { id: string; name: string }[];
}

export interface InvitationDto {
  id: string;
  email: string;
  role: OrgRole;
  invitedBy: { id: string; name: string } | null;
  createdAt: string;
  expiresAt: string;
}

export interface GroupDto {
  id: string;
  name: string;
  /** The group's shared space. */
  spaceId: string;
  memberCount: number;
  /** The first few members (by when they were added); page through the rest with listGroupMembers. */
  preview: { id: string; name: string }[];
  createdAt: string;
}

/** Members shown on a group card; the full list is paged. */
const GROUP_PREVIEW = 8;

/** A valid (unexpired) invitation, resolved from its token. */
export interface PendingInvitation {
  id: string;
  orgId: string;
  organizationName: string;
  email: string;
  role: OrgRole;
  expiresAt: number;
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const iso = (ms: number) => new Date(ms).toISOString();

const MAX_ORG_NAME = 100;
const MAX_GROUP_NAME = 100;


const forbidden = () => new AppError(403, 'FORBIDDEN', 'Only organization admins can do this');

/**
 * Tenant administration: the organization itself, its members and their
 * roles, invitations, and user groups. Every query is constrained to the
 * caller's organization, so ids belonging to another tenant behave exactly
 * like ids that do not exist.
 */
export class OrgService {
  constructor(
    private readonly db: Db,
    private readonly spaces: SpaceService,
    private readonly structure: OrgStructureService,
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  // ------------------------------------------------------------ organization

  /** Creates an organization and its shared space. Must run inside the caller's transaction. */
  createOrganizationInTransaction(rawName: string): string {
    const name = normalizeLabel(rawName, 'Organization name', MAX_ORG_NAME);
    const id = randomUUID();
    const now = this.now();
    this.db.prepare('INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, name, now, now);
    this.spaces.createOrganizationSpace(id);
    return id;
  }

  getOrganization(orgId: string): OrganizationDto {
    const row = this.db
      .prepare('SELECT id, name, allow_public_links, allow_external_sharing, created_at FROM organizations WHERE id = ?')
      .get(orgId) as
      | { id: string; name: string; allow_public_links: number; allow_external_sharing: number; created_at: number }
      | undefined;
    if (!row) throw notFound('Organization');
    return {
      id: row.id,
      name: row.name,
      sharing: { publicLinks: row.allow_public_links === 1, externalSharing: row.allow_external_sharing === 1 },
      createdAt: iso(row.created_at),
    };
  }

  /** Renames the organization and/or changes its sharing policy. */
  updateOrganization(actor: Principal, input: { name?: string; sharing?: Partial<SharingPolicy> }): OrganizationDto {
    this.requireAdmin(actor);
    const name = input.name === undefined ? undefined : normalizeLabel(input.name, 'Organization name', MAX_ORG_NAME);
    const { publicLinks, externalSharing } = input.sharing ?? {};
    const flag = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
    this.db
      .prepare(
        `UPDATE organizations
            SET name = COALESCE(?, name),
                allow_public_links = COALESCE(?, allow_public_links),
                allow_external_sharing = COALESCE(?, allow_external_sharing),
                updated_at = ?
          WHERE id = ?`,
      )
      .run(name ?? null, flag(publicLinks), flag(externalSharing), this.now(), actor.orgId);
    this.logger.info('org.updated', { orgId: actor.orgId, by: actor.id, renamed: name !== undefined, sharing: input.sharing });
    return this.getOrganization(actor.orgId);
  }

  // ------------------------------------------------------------ members

  /** Members by name, one page at a time, optionally filtered by name or email. */
  listMembers(
    actor: Principal,
    query: { q?: string; limit: number; offset: number } = { limit: 100, offset: 0 },
  ): { items: MemberListItemDto[]; total: number } {
    this.requireAdmin(actor);
    const where = ['org_id = ?'];
    const params: (string | number)[] = [actor.orgId];
    if (query.q) {
      const like = containsPattern(query.q);
      where.push(likeAny(['name', 'email']));
      params.push(like, like);
    }
    const clause = where.join(' AND ');
    return transaction(this.db, () => {
      const { c: total } = this.db.prepare(`SELECT COUNT(*) AS c FROM users WHERE ${clause}`).get(...params) as { c: number };
      const rows = this.db
        .prepare(`SELECT id, email, name, role, created_at FROM users WHERE ${clause} ORDER BY name COLLATE NOCASE, email, id LIMIT ? OFFSET ?`)
        .all(...params, query.limit, query.offset) as { id: string; email: string; name: string; role: OrgRole; created_at: number }[];
      const groups = new Map<string, { id: string; name: string }[]>();
      if (rows.length) {
        for (const g of this.db
          .prepare(
            `SELECT m.user_id, g.id, g.name FROM group_members m JOIN user_groups g ON g.id = m.group_id
              WHERE m.org_id = ? AND m.user_id IN (${rows.map(() => '?').join(',')}) ORDER BY g.name COLLATE NOCASE`,
          )
          .all(actor.orgId, ...rows.map((r) => r.id)) as { user_id: string; id: string; name: string }[]) {
          groups.set(g.user_id, [...(groups.get(g.user_id) ?? []), { id: g.id, name: g.name }]);
        }
      }
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          email: r.email,
          name: r.name,
          role: r.role,
          createdAt: iso(r.created_at),
          groups: groups.get(r.id) ?? [],
        })),
      };
    });
  }

  setMemberRole(actor: Principal, userId: string, role: OrgRole): MemberDto {
    this.requireAdmin(actor);
    return transaction(this.db, () => {
      const member = this.requireMember(actor.orgId, userId);
      if (member.role === 'admin' && role !== 'admin') this.assertNotLastAdmin(actor.orgId);
      this.db.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').run(role, this.now(), userId);
      this.logger.info('org.member_role_changed', { orgId: actor.orgId, userId, role, by: actor.id });
      return { ...member, role };
    });
  }

  /**
   * Removes a user from the organization. Their account, sessions, pending
   * uploads and personal space are deleted; files they put in shared spaces
   * stay. Blobs of deleted files are queued for deletion by a database trigger.
   * Their direct reports move to their own manager, and units they lead are
   * left without a lead.
   */
  removeMember(actor: Principal, userId: string): void {
    this.requireAdmin(actor);
    if (userId === actor.id) throw badRequest('You cannot remove yourself from the organization');
    transaction(this.db, () => {
      const member = this.requireMember(actor.orgId, userId);
      if (member.role === 'admin') this.assertNotLastAdmin(actor.orgId);
      this.structure.detachMemberInTransaction(actor.orgId, userId);
      this.db.prepare('DELETE FROM users WHERE id = ? AND org_id = ?').run(userId, actor.orgId);
    });
    this.logger.info('org.member_removed', { orgId: actor.orgId, userId, by: actor.id });
  }

  // ------------------------------------------------------------ invitations

  listInvitations(actor: Principal): InvitationDto[] {
    this.requireAdmin(actor);
    const rows = this.db
      .prepare(
        `SELECT i.id, i.email, i.role, i.created_at, i.expires_at, u.id AS by_id, u.name AS by_name
           FROM invitations i LEFT JOIN users u ON u.id = i.invited_by
          WHERE i.org_id = ? AND i.expires_at > ?
          ORDER BY i.created_at DESC`,
      )
      .all(actor.orgId, this.now()) as {
      id: string;
      email: string;
      role: OrgRole;
      created_at: number;
      expires_at: number;
      by_id: string | null;
      by_name: string | null;
    }[];
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      role: r.role,
      invitedBy: r.by_id ? { id: r.by_id, name: r.by_name! } : null,
      createdAt: iso(r.created_at),
      expiresAt: iso(r.expires_at),
    }));
  }

  /**
   * Invites someone by email. The returned token is shown once (the invite
   * link); only its hash is stored. Re-inviting an email replaces the earlier
   * invitation, invalidating its link.
   */
  createInvitation(actor: Principal, input: { email: string; role: OrgRole }): { invitation: InvitationDto; token: string } {
    this.requireAdmin(actor);
    const email = input.email.trim().toLowerCase();
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    const now = this.now();
    const expiresAt = now + this.config.invitationTtlMs;
    transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM users WHERE email = ? COLLATE NOCASE').get(email)) {
        throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      }
      this.db.prepare('DELETE FROM invitations WHERE org_id = ? AND email = ? COLLATE NOCASE').run(actor.orgId, email);
      this.db
        .prepare(
          `INSERT INTO invitations (id, org_id, email, role, token_hash, invited_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, actor.orgId, email, input.role, hashToken(token), actor.id, now, expiresAt);
    });
    this.logger.info('org.invitation_created', { orgId: actor.orgId, invitationId: id, role: input.role, by: actor.id });
    return {
      token,
      invitation: {
        id,
        email,
        role: input.role,
        invitedBy: { id: actor.id, name: actor.name },
        createdAt: iso(now),
        expiresAt: iso(expiresAt),
      },
    };
  }

  /** Idempotent. */
  revokeInvitation(actor: Principal, invitationId: string): void {
    this.requireAdmin(actor);
    this.db.prepare('DELETE FROM invitations WHERE id = ? AND org_id = ?').run(invitationId, actor.orgId);
  }

  /** Resolves an invitation token; null if unknown, revoked, used or expired. */
  findInvitation(token: string): PendingInvitation | null {
    if (!token || token.length > 256) return null;
    const row = this.db
      .prepare(
        `SELECT i.id, i.org_id, o.name AS org_name, i.email, i.role, i.expires_at
           FROM invitations i JOIN organizations o ON o.id = i.org_id
          WHERE i.token_hash = ?`,
      )
      .get(hashToken(token)) as
      | { id: string; org_id: string; org_name: string; email: string; role: OrgRole; expires_at: number }
      | undefined;
    if (!row || row.expires_at <= this.now()) return null;
    return {
      id: row.id,
      orgId: row.org_id,
      organizationName: row.org_name,
      email: row.email,
      role: row.role,
      expiresAt: row.expires_at,
    };
  }

  /** Must run inside the caller's transaction (account creation); single use. */
  consumeInvitationInTransaction(invitationId: string): void {
    const res = this.db.prepare('DELETE FROM invitations WHERE id = ?').run(invitationId);
    if (res.changes !== 1) throw invalidInvitation();
  }

  purgeExpiredInvitations(): number {
    return Number(this.db.prepare('DELETE FROM invitations WHERE expires_at <= ?').run(this.now()).changes);
  }

  // ------------------------------------------------------------ groups

  listGroups(actor: Principal): GroupDto[] {
    this.requireAdmin(actor);
    const groups = this.db
      .prepare(
        `SELECT g.id, g.name, g.created_at, s.id AS space_id
           FROM user_groups g JOIN spaces s ON s.group_id = g.id AND s.kind = 'group'
          WHERE g.org_id = ?
          ORDER BY g.name COLLATE NOCASE`,
      )
      .all(actor.orgId) as { id: string; name: string; created_at: number; space_id: string }[];
    const counts = new Map(
      (
        this.db.prepare('SELECT group_id, COUNT(*) AS c FROM group_members WHERE org_id = ? GROUP BY group_id').all(actor.orgId) as {
          group_id: string;
          c: number;
        }[]
      ).map((r) => [r.group_id, r.c]),
    );
    const previewOf = this.db.prepare(
      `SELECT u.id, u.name FROM group_members m JOIN users u ON u.id = m.user_id
        WHERE m.group_id = ? ORDER BY m.added_at, u.id LIMIT ${GROUP_PREVIEW}`,
    );
    return groups.map((g) => ({
      id: g.id,
      name: g.name,
      spaceId: g.space_id,
      memberCount: counts.get(g.id) ?? 0,
      preview: previewOf.all(g.id) as { id: string; name: string }[],
      createdAt: iso(g.created_at),
    }));
  }

  /** Creates a group with its own shared space. The creator is not added automatically. */
  createGroup(actor: Principal, rawName: string, memberIds: string[] = []): GroupDto {
    this.requireAdmin(actor);
    const name = normalizeLabel(rawName, 'Group name', MAX_GROUP_NAME);
    const id = randomUUID();
    this.guardGroupName(name, () =>
      transaction(this.db, () => {
        const now = this.now();
        this.db
          .prepare('INSERT INTO user_groups (id, org_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, actor.orgId, name, now, now);
        this.spaces.createGroupSpace(actor.orgId, id);
        for (const userId of new Set(memberIds)) this.insertGroupMember(actor.orgId, id, userId);
      }),
    );
    this.logger.info('org.group_created', { orgId: actor.orgId, groupId: id, by: actor.id });
    return this.getGroup(actor, id);
  }

  renameGroup(actor: Principal, groupId: string, rawName: string): GroupDto {
    this.requireAdmin(actor);
    const name = normalizeLabel(rawName, 'Group name', MAX_GROUP_NAME);
    this.requireGroup(actor.orgId, groupId);
    this.guardGroupName(name, () =>
      this.db.prepare('UPDATE user_groups SET name = ?, updated_at = ? WHERE id = ?').run(name, this.now(), groupId),
    );
    return this.getGroup(actor, groupId);
  }

  /** Deletes the group, its space and everything in it. Idempotent. */
  deleteGroup(actor: Principal, groupId: string): void {
    this.requireAdmin(actor);
    const res = this.db.prepare('DELETE FROM user_groups WHERE id = ? AND org_id = ?').run(groupId, actor.orgId);
    if (res.changes) this.logger.info('org.group_deleted', { orgId: actor.orgId, groupId, by: actor.id });
  }

  /** Idempotent. */
  addGroupMember(actor: Principal, groupId: string, userId: string): GroupDto {
    this.requireAdmin(actor);
    transaction(this.db, () => {
      this.requireGroup(actor.orgId, groupId);
      this.insertGroupMember(actor.orgId, groupId, userId);
    });
    return this.getGroup(actor, groupId);
  }

  /** Idempotent. */
  removeGroupMember(actor: Principal, groupId: string, userId: string): GroupDto {
    this.requireAdmin(actor);
    this.requireGroup(actor.orgId, groupId);
    this.db
      .prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ? AND org_id = ?')
      .run(groupId, userId, actor.orgId);
    return this.getGroup(actor, groupId);
  }

  /** A group's members by name, one page at a time, optionally filtered by name or email. */
  listGroupMembers(
    actor: Principal,
    groupId: string,
    query: { q?: string; limit: number; offset: number },
  ): { items: { id: string; name: string; email: string }[]; total: number } {
    this.requireAdmin(actor);
    this.requireGroup(actor.orgId, groupId);
    const where = ['m.group_id = ?', 'm.org_id = ?'];
    const params: (string | number)[] = [groupId, actor.orgId];
    if (query.q) {
      const like = containsPattern(query.q);
      where.push(likeAny(['u.name', 'u.email']));
      params.push(like, like);
    }
    const from = `FROM group_members m JOIN users u ON u.id = m.user_id WHERE ${where.join(' AND ')}`;
    const { c: total } = this.db.prepare(`SELECT COUNT(*) AS c ${from}`).get(...params) as { c: number };
    const items = this.db
      .prepare(`SELECT u.id, u.name, u.email ${from} ORDER BY u.name COLLATE NOCASE, u.email LIMIT ? OFFSET ?`)
      .all(...params, query.limit, query.offset) as { id: string; name: string; email: string }[];
    return { items, total };
  }

  // ------------------------------------------------------------ helpers

  private getGroup(actor: Principal, groupId: string): GroupDto {
    const group = this.listGroups(actor).find((g) => g.id === groupId);
    if (!group) throw notFound('Group');
    return group;
  }

  private insertGroupMember(orgId: string, groupId: string, userId: string): void {
    this.requireMember(orgId, userId);
    this.db
      .prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, org_id, added_at) VALUES (?, ?, ?, ?)')
      .run(groupId, userId, orgId, this.now());
  }

  private requireAdmin(actor: Principal): void {
    if (actor.role !== 'admin') throw forbidden();
  }

  private requireMember(orgId: string, userId: string): MemberDto {
    const row = this.db
      .prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ? AND org_id = ?')
      .get(userId, orgId) as { id: string; email: string; name: string; role: OrgRole; created_at: number } | undefined;
    if (!row) throw notFound('Member');
    return { id: row.id, email: row.email, name: row.name, role: row.role, createdAt: iso(row.created_at) };
  }

  private requireGroup(orgId: string, groupId: string): void {
    if (!this.db.prepare('SELECT 1 FROM user_groups WHERE id = ? AND org_id = ?').get(groupId, orgId)) {
      throw notFound('Group');
    }
  }

  private assertNotLastAdmin(orgId: string): void {
    const { c } = this.db.prepare(`SELECT COUNT(*) AS c FROM users WHERE org_id = ? AND role = 'admin'`).get(orgId) as {
      c: number;
    };
    if (c <= 1) throw conflict('LAST_ADMIN', 'An organization must keep at least one admin');
  }

  private guardGroupName<T>(name: string, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('NAME_CONFLICT', `A group named "${name}" already exists`, { name });
      throw err;
    }
  }
}

export const invalidInvitation = () =>
  new AppError(404, 'INVITATION_INVALID', 'This invitation link is invalid or has expired');
