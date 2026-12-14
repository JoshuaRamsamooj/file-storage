import { randomBytes, randomUUID } from 'node:crypto';
import { transaction, type Db } from '../db/database.js';
import type { NodeQuery, NodeRecord, PathSegment, Principal, ShareRole } from '../domain.js';
import { AppError, badRequest, notFound } from '../errors.js';
import type { Logger } from '../logger.js';
import type { LinkRow } from '../repositories/ShareRepository.js';
import { toDto, type NodeDto, type NodeService } from './NodeService.js';
import type { OrgService } from './OrgService.js';

export interface ShareDto {
  id: string;
  nodeId: string;
  role: ShareRole;
  user: {
    id: string;
    name: string;
    email: string;
    organizationName: string;
    /** In another organization than the item. */
    external: boolean;
  };
  /**
   * False while the organization's policy disallows sharing with other
   * organizations; the share is kept and works again if the policy allows it.
   */
  active: boolean;
  sharedBy: { id: string; name: string } | null;
  createdAt: string;
}

export interface LinkDto {
  id: string;
  /** Secret part of the public URL; the client builds the URL from it. */
  token: string;
  expiresAt: string | null;
  /** False if expired or public links are disabled by the organization. */
  active: boolean;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
}

export interface SharingDto {
  link: LinkDto | null;
  shares: ShareDto[];
  /** The policy of the organization that owns the item. */
  policy: { publicLinks: boolean; externalSharing: boolean };
}

export interface SharedItemDto {
  /** The share; removing it takes the item out of "Shared with me". */
  share: {
    id: string;
    role: ShareRole;
    sharedBy: { name: string; email: string } | null;
    /** Organization that owns the item. */
    organizationName: string;
    external: boolean;
    createdAt: string;
  };
  node: NodeDto;
}

/** What anyone with a public link can see of a node: no space or parent ids above the link. */
export interface PublicNodeDto {
  id: string;
  /** null for the linked item itself. */
  parentId: string | null;
  type: 'folder' | 'file';
  name: string;
  size: number;
  mimeType: string | null;
  category: NodeDto['category'];
  createdAt: string;
  updatedAt: string;
  /** In search results: folders from the linked item down to the parent. */
  path?: PathSegment[];
}

/** A listing or search under a link; the folder defaults to the linked folder. */
export type PublicListQuery = Omit<NodeQuery, 'spaceIds' | 'parentId'> & { parentId?: string };

const iso = (ms: number) => new Date(ms).toISOString();

const linkInvalid = () => new AppError(404, 'LINK_INVALID', 'This link does not exist, has expired or was turned off');

/**
 * Sharing of individual items: with other users (of this or any other
 * organization) as viewers or editors, and through public read-only links.
 *
 * Only members of an item's space may see or change how it is shared; people
 * an item was shared with cannot re-share it. Organization policy
 * (OrgService.updateOrganization) is enforced here when sharing and again by
 * the access checks on every request, so switching an option off takes
 * effect immediately for existing shares and links.
 */
export class ShareService {
  constructor(
    private readonly db: Db,
    private readonly nodes: NodeService,
    private readonly orgs: OrgService,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  private get repo() {
    return this.nodes.shares;
  }

  // ------------------------------------------------------------ managing

  getSharing(actor: Principal, nodeId: string): SharingDto {
    const node = this.nodes.getNode(actor, nodeId, 'Item', 'manage');
    const policy = this.orgs.getOrganization(actor.orgId).sharing;
    const link = this.repo.findLinkByNode(node.id);
    return {
      link: link && this.linkDto(link, policy.publicLinks),
      shares: this.repo.sharesOfNode(node.id).map((r) => {
        const external = r.user_org_id !== actor.orgId;
        return {
          id: r.id,
          nodeId: node.id,
          role: r.role,
          user: { id: r.user_id, name: r.user_name, email: r.user_email, organizationName: r.user_org_name, external },
          active: !external || policy.externalSharing,
          sharedBy: r.by_id ? { id: r.by_id, name: r.by_name! } : null,
          createdAt: iso(r.created_at),
        };
      }),
      policy,
    };
  }

  /**
   * Shares the item with the user who has `email` (any organization), or
   * changes their role if it is already shared with them. The recipient must
   * already have an account: shares are never handed to whoever registers an
   * email address later.
   */
  shareWithUser(actor: Principal, nodeId: string, email: string, role: ShareRole): { share: ShareDto; created: boolean } {
    const result = transaction(this.db, () => {
      const node = this.nodes.getNode(actor, nodeId, 'Item', 'manage');
      const recipient = this.db
        .prepare('SELECT id, org_id FROM users WHERE email = ? COLLATE NOCASE')
        .get(email.trim()) as { id: string; org_id: string } | undefined;
      if (!recipient) {
        throw new AppError(404, 'USER_NOT_FOUND', 'There is no user with this email address. They need an account first.');
      }
      if (recipient.id === actor.id) throw badRequest('You cannot share an item with yourself');
      if (recipient.org_id !== actor.orgId && !this.orgs.getOrganization(actor.orgId).sharing.externalSharing) {
        throw new AppError(403, 'EXTERNAL_SHARING_DISABLED', 'Your organization does not allow sharing with people outside it');
      }
      const now = this.now();
      const existing = this.repo.findShareFor(node.id, recipient.id);
      if (existing) {
        this.repo.setShareRole(existing.id, role, now);
        return { id: existing.id, created: false };
      }
      const id = randomUUID();
      this.repo.insertShare({ id, nodeId: node.id, userId: recipient.id, role, createdBy: actor.id, now });
      return { id, created: true };
    });
    this.logger.info('share.granted', { nodeId, shareId: result.id, role, by: actor.id });
    return { share: this.shareDto(actor, nodeId, result.id), created: result.created };
  }

  updateShare(actor: Principal, shareId: string, role: ShareRole): ShareDto {
    const share = this.requireManagedShare(actor, shareId);
    this.repo.setShareRole(share.id, role, this.now());
    this.logger.info('share.updated', { shareId, role, by: actor.id });
    return this.shareDto(actor, share.node_id, share.id);
  }

  /** Revokes a share. Members of the item's space can revoke any share; recipients can remove their own. */
  removeShare(actor: Principal, shareId: string): void {
    const share = this.repo.findShare(shareId);
    if (!share) throw notFound('Share');
    if (share.user_id !== actor.id) this.requireManagedShare(actor, shareId);
    this.repo.deleteShare(share.id);
    this.logger.info('share.revoked', { shareId, by: actor.id, self: share.user_id === actor.id });
  }

  /**
   * Creates the item's public link, or changes its expiry if it already has
   * one (the URL stays the same).
   */
  setLink(actor: Principal, nodeId: string, expiresAt: number | null): { link: LinkDto; created: boolean } {
    const now = this.now();
    if (expiresAt !== null && expiresAt <= now) throw badRequest('The expiry date must be in the future');
    const result = transaction(this.db, () => {
      const node = this.nodes.getNode(actor, nodeId, 'Item', 'manage');
      if (!this.orgs.getOrganization(actor.orgId).sharing.publicLinks) {
        throw new AppError(403, 'PUBLIC_LINKS_DISABLED', 'Your organization does not allow public links');
      }
      const existing = this.repo.findLinkByNode(node.id);
      if (existing) {
        this.repo.setLinkExpiry(existing.id, expiresAt);
        return { created: false };
      }
      this.repo.insertLink({
        id: randomUUID(),
        nodeId: node.id,
        token: randomBytes(32).toString('base64url'),
        createdBy: actor.id,
        now,
        expiresAt,
      });
      return { created: true };
    });
    this.logger.info(result.created ? 'link.created' : 'link.updated', { nodeId, by: actor.id });
    return { link: this.linkDto(this.repo.findLinkByNode(nodeId)!, true), created: result.created };
  }

  /** Turns the public link off. A new link (with a new URL) can be created afterwards. */
  removeLink(actor: Principal, nodeId: string): void {
    const node = this.nodes.getNode(actor, nodeId, 'Item', 'manage');
    if (!this.repo.deleteLinkOfNode(node.id)) throw notFound('Link');
    this.logger.info('link.removed', { nodeId, by: actor.id });
  }

  /** Items shared directly with the user, newest first. */
  sharedWithMe(actor: Principal): SharedItemDto[] {
    const out: SharedItemDto[] = [];
    for (const r of this.repo.sharesWithUser(actor.id, actor.orgId)) {
      const node = this.nodes.repo.findById(r.node_id);
      if (!node) continue;
      out.push({
        share: {
          id: r.id,
          role: r.role,
          sharedBy: r.by_name ? { name: r.by_name, email: r.by_email! } : null,
          organizationName: r.org_name,
          external: r.org_id !== actor.orgId,
          createdAt: iso(r.created_at),
        },
        node: toDto(node),
      });
    }
    return out;
  }

  // ------------------------------------------------------------ public access (no sign-in)

  /** The linked item, if the link is valid right now. */
  publicLink(token: string): { root: PublicNodeDto; organizationName: string; expiresAt: string | null } {
    const { link, root } = this.resolveLink(token);
    return { root: this.publicDto(root, root.id), organizationName: link.org_name, expiresAt: link.expires_at ? iso(link.expires_at) : null };
  }

  /** A node under the link and its path from the linked item. */
  publicNode(token: string, id: string): { node: PublicNodeDto; path: PathSegment[] } {
    const { root } = this.resolveLink(token);
    const { node, path } = this.within(root, id);
    return { node: this.publicDto(node, root.id), path };
  }

  /**
   * Lists or searches (recursive=true) a folder under a folder link, with
   * the same filters as signed-in listings. Search results carry their path
   * from the linked folder.
   */
  publicList(token: string, q: PublicListQuery): { items: PublicNodeDto[]; total: number } {
    const { root } = this.resolveLink(token);
    const { node: folder } = this.within(root, q.parentId ?? root.id);
    if (folder.type !== 'folder') throw badRequest('Not a folder');
    const { items, total } = this.nodes.repo.query({ ...q, spaceIds: [folder.spaceId], parentId: folder.id });
    return {
      items: items.map((n) => {
        const dto = this.publicDto(n, root.id);
        return q.recursive ? { ...dto, path: this.within(root, n.id).path.slice(0, -1) } : dto;
      }),
      total,
    };
  }

  /** A file under the link, for streaming its content. */
  publicFile(token: string, id: string): NodeRecord {
    const { root } = this.resolveLink(token);
    const { node } = this.within(root, id);
    if (node.type !== 'file') throw badRequest('Folders cannot be downloaded');
    return node;
  }

  private resolveLink(token: string) {
    const link = this.repo.findLinkByToken(token);
    if (!link || link.allow_public_links !== 1 || (link.expires_at !== null && link.expires_at <= this.now())) {
      throw linkInvalid();
    }
    const root = this.nodes.repo.findById(link.node_id);
    if (!root) throw linkInvalid();
    return { link, root };
  }

  /** The node, if it is the linked item or below it; its path starts at the linked item. */
  private within(root: NodeRecord, id: string): { node: NodeRecord; path: PathSegment[] } {
    const node = id === root.id ? root : this.nodes.repo.findById(id);
    const path = node ? this.nodes.repo.pathTo(node.id) : [];
    const top = path.findIndex((p) => p.id === root.id);
    if (!node || top < 0) throw notFound('Item');
    return { node, path: path.slice(top) };
  }

  private publicDto(n: NodeRecord, rootId: string): PublicNodeDto {
    const dto = toDto(n);
    return {
      id: dto.id,
      parentId: n.id === rootId ? null : dto.parentId,
      type: dto.type,
      name: dto.name,
      size: dto.size,
      mimeType: dto.mimeType,
      category: dto.category,
      createdAt: dto.createdAt,
      updatedAt: dto.updatedAt,
    };
  }

  // ------------------------------------------------------------ helpers

  /** The share, if the user manages its item; 404 otherwise (shares are invisible to non-members). */
  private requireManagedShare(actor: Principal, shareId: string) {
    const share = this.repo.findShare(shareId);
    const node = share && this.nodes.repo.findById(share.node_id);
    if (!share || !node || this.nodes.permissionOf(actor, node) !== 'manage') throw notFound('Share');
    return share;
  }

  private shareDto(actor: Principal, nodeId: string, shareId: string): ShareDto {
    return this.getSharing(actor, nodeId).shares.find((s) => s.id === shareId)!;
  }

  private linkDto(l: LinkRow, allowed: boolean): LinkDto {
    return {
      id: l.id,
      token: l.token,
      expiresAt: l.expires_at ? iso(l.expires_at) : null,
      active: allowed && (l.expires_at === null || l.expires_at > this.now()),
      createdBy: this.repo.linkCreator(l.created_by),
      createdAt: iso(l.created_at),
    };
  }
}
