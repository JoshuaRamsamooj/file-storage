import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { transaction, type Db } from '../db/database.js';
import {
  PERMISSION_LEVEL,
  type ConflictStrategy,
  type NodeQuery,
  type NodeRecord,
  type PathSegment,
  type Permission,
  type Principal,
} from '../domain.js';
import { AppError, badRequest, conflict, notFound } from '../errors.js';
import { categoryOf, type Category } from '../lib/mime.js';
import { normalizeName, numberedName } from '../lib/names.js';
import type { ByteRange } from '../lib/range.js';
import type { Logger } from '../logger.js';
import { NodeRepository } from '../repositories/NodeRepository.js';
import { ShareRepository } from '../repositories/ShareRepository.js';
import type { BlobStore } from '../storage/BlobStore.js';
import type { SpaceService } from './SpaceService.js';

/** Public representation of a node. */
export interface NodeDto {
  id: string;
  spaceId: string;
  parentId: string | null;
  type: 'folder' | 'file';
  name: string;
  size: number;
  mimeType: string | null;
  category: Category | null;
  checksumSha256: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Ancestors from the top of the space (or, for items shared with the
   * user, from the shared item) to the parent folder; included for
   * recursive/search listings.
   */
  path?: PathSegment[];
  /** Set in listings for space members: whether the item has user shares or a public link. */
  shared?: boolean;
}

export function toDto(n: NodeRecord, path?: PathSegment[]): NodeDto {
  return {
    id: n.id,
    spaceId: n.spaceId,
    parentId: n.parentId,
    type: n.type,
    name: n.name,
    size: n.size,
    mimeType: n.mimeType,
    category: n.type === 'file' ? categoryOf(n.mimeType) : null,
    checksumSha256: n.checksumSha256,
    createdAt: new Date(n.createdAt).toISOString(),
    updatedAt: new Date(n.updatedAt).toISOString(),
    ...(path ? { path } : {}),
  };
}

const MAX_RENAME_ATTEMPTS = 10_000;

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/.test(err.message);
}

const nameTaken = (name: string) =>
  conflict('NAME_CONFLICT', `An item named "${name}" already exists in this folder`, { name });

/**
 * Where something lives or goes: a folder, or the top level of a space.
 * When `parentId` is set the space is derived from it (and `spaceId`, if also
 * given, must agree); otherwise `spaceId` is required.
 */
export interface LocationInput {
  spaceId?: string | null;
  parentId: string | null;
}

/** A location that has been resolved and access-checked. */
export interface Location {
  spaceId: string;
  parentId: string | null;
}

const forbidden = (message: string) => new AppError(403, 'FORBIDDEN', message);
const READ_ONLY = "You have view-only access to this item";
const atLeast = (p: Permission | null, need: Permission) => p !== null && PERMISSION_LEVEL[p] >= PERMISSION_LEVEL[need];

export type ListInput = Omit<NodeQuery, 'spaceIds'> & { spaceId?: string | null };

export interface NewFileInput {
  location: Location;
  name: string;
  size: number;
  mimeType: string;
  blobKey: string;
  checksumSha256: string;
  onConflict: ConflictStrategy;
}

/**
 * Business rules for the file/folder trees: access control, naming,
 * uniqueness, moves (with cycle prevention, within and across spaces),
 * deletion (with deferred blob cleanup) and querying.
 *
 * Every public operation takes the acting user. Access comes from
 * membership of a node's space ('manage') or from a share of the node or one
 * of its ancestors ('view' or 'edit'); see permissionOf. Nodes the user
 * cannot access at all are reported as not found, so their ids cannot be
 * probed; nodes they can see but not change yield 403.
 *
 * Structural changes need write access to the place being changed: creating
 * or deleting an item, or moving it within a space, needs 'edit' on its
 * folder (shared users can therefore never delete or move the item that was
 * shared with them, only things inside it). Moving between spaces needs
 * membership of both, so shared users can never move data out of the
 * organization that owns it.
 */
export class NodeService {
  readonly repo: NodeRepository;
  readonly shares: ShareRepository;

  constructor(
    private readonly db: Db,
    private readonly spaces: SpaceService,
    private readonly blobs: BlobStore,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.repo = new NodeRepository(db);
    this.shares = new ShareRepository(db);
  }

  /** The user's effective access to a node, or null if they cannot see it. */
  permissionOf(actor: Principal, node: NodeRecord): Permission | null {
    if (this.spaces.canAccess(actor, node.spaceId)) return 'manage';
    const role = this.shares.grantedRole(actor.id, actor.orgId, node.id);
    return role === 'editor' ? 'edit' : role === 'viewer' ? 'view' : null;
  }

  /** The node and the user's access to it: 404 if they cannot see it, 403 if their access is below `need`. */
  access(actor: Principal, id: string, what = 'Item', need: Permission = 'view'): { node: NodeRecord; permission: Permission } {
    const node = this.repo.findById(id);
    const permission = node ? this.permissionOf(actor, node) : null;
    if (!node || !permission) throw notFound(what);
    if (!atLeast(permission, need)) {
      throw forbidden(need === 'manage' ? 'Only members of the space this item is in can do this' : READ_ONLY);
    }
    return { node, permission };
  }

  /** The node, if the user has at least `need` access; see access(). */
  getNode(actor: Principal, id: string, what = 'Item', need: Permission = 'view'): NodeRecord {
    return this.access(actor, id, what, need).node;
  }

  findAccessible(actor: Principal, id: string): NodeRecord | null {
    const node = this.repo.findById(id);
    return node && this.permissionOf(actor, node) ? node : null;
  }

  /**
   * The node, its path and the user's access. For items reached through a
   * share the path starts at the shared item: folders above it are not
   * revealed.
   */
  getWithPath(actor: Principal, id: string): { node: NodeDto; path: PathSegment[]; permission: Permission } {
    const { node, permission } = this.access(actor, id);
    const path = this.repo.pathTo(id);
    return { node: toDto(node), path: path.slice(this.hiddenDepth(actor, permission, path)), permission };
  }

  /**
   * Resolves and access-checks a folder or space top level. The top level of
   * a space is only available to its members.
   */
  resolveLocation(
    actor: Principal,
    loc: LocationInput,
    need: 'view' | 'edit' = 'edit',
  ): Location & { permission: Permission } {
    if (loc.parentId !== null) {
      const { node: folder, permission } = this.access(actor, loc.parentId, 'Folder', need);
      if (folder.type !== 'folder') throw badRequest('Target is not a folder');
      if (loc.spaceId && loc.spaceId !== folder.spaceId) throw badRequest('Folder is not in the given space');
      return { spaceId: folder.spaceId, parentId: folder.id, permission };
    }
    if (!loc.spaceId) throw badRequest('A spaceId is required when no parent folder is given');
    this.spaces.requireAccess(actor, loc.spaceId);
    return { spaceId: loc.spaceId, parentId: null, permission: 'manage' };
  }

  /**
   * How many leading segments of `path` (root first) the user may not see:
   * everything above the topmost item shared with them.
   */
  private hiddenDepth(actor: Principal, permission: Permission, path: PathSegment[]): number {
    if (permission === 'manage') return 0;
    const shared = this.shares.sharedWithUserAmong(actor.id, path.map((p) => p.id));
    const top = path.findIndex((p) => shared.has(p.id));
    return top >= 0 ? top : Math.max(0, path.length - 1);
  }

  /** Whether the user may delete the node or move it out of its folder. */
  private canRemove(actor: Principal, node: NodeRecord, permission: Permission): boolean {
    if (permission === 'manage') return true;
    if (node.parentId === null) return false;
    const parent = this.repo.findById(node.parentId);
    return !!parent && atLeast(this.permissionOf(actor, parent), 'edit');
  }

  /**
   * Lists a folder (or the top of a space), or searches (recursive=true).
   * A recursive search with neither a folder nor a space covers every space
   * the user can access.
   */
  list(actor: Principal, q: ListInput): { items: NodeDto[]; total: number; permission: Permission } {
    let spaceIds: string[];
    let permission: Permission = 'manage';
    let hidden = 0;
    if (q.parentId !== null || q.spaceId) {
      const loc = this.resolveLocation(actor, q, 'view');
      spaceIds = [loc.spaceId];
      permission = loc.permission;
      if (loc.parentId && permission !== 'manage') hidden = this.hiddenDepth(actor, permission, this.repo.pathTo(loc.parentId));
    } else if (q.recursive) {
      spaceIds = this.spaces.accessibleIds(actor);
    } else {
      throw badRequest('A spaceId or parentId is required');
    }
    const { items, total } = this.repo.query({ ...q, spaceIds });
    // Only members see (and manage) who else an item is shared with.
    const shared = permission === 'manage' ? this.shares.sharedAmong(items.map((n) => n.id)) : null;
    // Results from a recursive search can come from anywhere in the tree(s),
    // so include each item's location.
    const withPath = q.recursive;
    return {
      items: items.map((n) => {
        const dto = toDto(n, withPath ? this.repo.pathTo(n.id).slice(hidden, -1) : undefined);
        return shared ? { ...dto, shared: shared.has(n.id) } : dto;
      }),
      total,
      permission,
    };
  }

  createFolder(actor: Principal, target: LocationInput, rawName: string): NodeDto {
    const name = normalizeName(rawName);
    return this.guardUnique(name, () =>
      transaction(this.db, () => {
        const { spaceId, parentId } = this.resolveLocation(actor, target);
        if (this.repo.findChildByName(spaceId, parentId, name)) throw nameTaken(name);
        const now = this.now();
        const node: NodeRecord = {
          id: randomUUID(),
          spaceId,
          parentId,
          type: 'folder',
          name,
          size: 0,
          mimeType: null,
          blobKey: null,
          checksumSha256: null,
          createdAt: now,
          updatedAt: now,
        };
        this.repo.insert(node);
        this.logger.info('folder.created', { id: node.id, parentId });
        return toDto(node);
      }),
    );
  }

  /** `mkdir -p`: returns the folder at target/segments..., creating missing ones. */
  ensureFolderPath(actor: Principal, target: LocationInput, segments: string[]): NodeDto {
    const names = segments.map(normalizeName);
    if (names.length === 0) throw badRequest('Path must have at least one segment');
    return transaction(this.db, () => {
      const { spaceId, parentId } = this.resolveLocation(actor, target);
      let current: NodeRecord | null = null;
      let currentId = parentId;
      for (const name of names) {
        const existing = this.repo.findChildByName(spaceId, currentId, name);
        if (existing && existing.type !== 'folder') {
          throw conflict('NAME_CONFLICT', `"${existing.name}" exists and is not a folder`, { name: existing.name });
        }
        if (existing) {
          current = existing;
        } else {
          const now = this.now();
          current = {
            id: randomUUID(),
            spaceId,
            parentId: currentId,
            type: 'folder',
            name,
            size: 0,
            mimeType: null,
            blobKey: null,
            checksumSha256: null,
            createdAt: now,
            updatedAt: now,
          };
          this.repo.insert(current);
        }
        currentId = current.id;
      }
      return toDto(current!);
    });
  }

  rename(actor: Principal, id: string, rawName: string): NodeDto {
    const name = normalizeName(rawName);
    return this.guardUnique(name, () =>
      transaction(this.db, () => {
        const node = this.getNode(actor, id, 'Item', 'edit');
        const clash = this.repo.findChildByName(node.spaceId, node.parentId, name);
        // A case-only rename ("a.txt" -> "A.txt") matches the node itself.
        if (clash && clash.id !== id) throw nameTaken(name);
        this.repo.rename(id, name, this.now());
        this.logger.info('node.renamed', { id });
        return toDto(this.repo.findById(id)!);
      }),
    );
  }

  /**
   * Moves all `ids` into the target atomically: either every item moves or
   * none does. The target may be in another space the user is a member of
   * (for example, from "My files" into a group's space); folders take their
   * whole subtree, including its shares and links, with them.
   */
  move(actor: Principal, ids: string[], target: LocationInput): NodeDto[] {
    const unique = [...new Set(ids)];
    return transaction(this.db, () => {
      const { spaceId, parentId, permission: targetPermission } = this.resolveLocation(actor, target);
      const targetPath = parentId ? this.repo.pathTo(parentId).map((s) => s.id) : [];
      const moved: NodeDto[] = [];
      for (const id of unique) {
        const { node, permission } = this.access(actor, id);
        if (node.spaceId === spaceId && node.parentId === parentId) {
          moved.push(toDto(node));
          continue;
        }
        if (node.spaceId !== spaceId) {
          if (permission !== 'manage' || targetPermission !== 'manage') {
            throw forbidden('Items can only be moved to another space by members of both spaces');
          }
        } else if (!this.canRemove(actor, node, permission)) {
          throw forbidden(`You cannot move "${node.name}" out of its folder`);
        }
        if (targetPath.includes(node.id)) {
          throw new AppError(400, 'INVALID_MOVE', `Cannot move "${node.name}" into itself or one of its subfolders`);
        }
        if (this.repo.findChildByName(spaceId, parentId, node.name)) throw nameTaken(node.name);
        this.repo.moveSubtree(id, spaceId, parentId, this.now());
        moved.push(toDto(this.repo.findById(id)!));
      }
      this.logger.info('nodes.moved', { ids: unique, spaceId, parentId });
      return moved;
    });
  }

  /**
   * Deletes items (folders recursively). Metadata is removed immediately and
   * blob deletion is queued in the same transaction (by a trigger); see
   * drainBlobDeletions. Missing and invisible ids are ignored so the
   * operation is safely retryable and reveals nothing about other spaces;
   * an item the user can see but not delete fails the whole request (403).
   */
  delete(actor: Principal, ids: string[]): { deleted: number } {
    const unique = [...new Set(ids)];
    const deleted = transaction(this.db, () => {
      let count = 0;
      for (const id of unique) {
        const node = this.repo.findById(id);
        const permission = node ? this.permissionOf(actor, node) : null;
        // Already gone (or removed with an ancestor above), or not visible to the user.
        if (!node || !permission) continue;
        if (!this.canRemove(actor, node, permission)) {
          throw forbidden(permission === 'view' ? READ_ONLY : `You cannot delete "${node.name}", only items inside it`);
        }
        this.repo.delete(id);
        count++;
      }
      return count;
    });
    this.logger.info('nodes.deleted', { ids: unique, deleted });
    return { deleted };
  }

  /**
   * Registers an uploaded blob as a file. Must be called inside the caller's
   * transaction so that the upload session is finalized atomically with it.
   * `input.location` must already be resolved and access-checked.
   */
  createFileInTransaction(input: NewFileInput): NodeRecord {
    const { spaceId, parentId } = input.location;
    const name = normalizeName(input.name);
    const now = this.now();
    const existing = this.repo.findChildByName(spaceId, parentId, name);

    if (existing && input.onConflict === 'replace') {
      if (existing.type !== 'file') {
        throw conflict('NAME_CONFLICT', `A folder named "${existing.name}" already exists`, { name: existing.name });
      }
      // The previous blob is queued for deletion by a trigger.
      this.repo.replaceContent(existing.id, input, now);
      return this.repo.findById(existing.id)!;
    }
    if (existing && input.onConflict === 'fail') throw nameTaken(name);

    let finalName = name;
    if (existing) {
      for (let i = 1; ; i++) {
        if (i > MAX_RENAME_ATTEMPTS) throw nameTaken(name);
        finalName = numberedName(name, i);
        if (!this.repo.findChildByName(spaceId, parentId, finalName)) break;
      }
    }
    const node: NodeRecord = {
      id: randomUUID(),
      spaceId,
      parentId,
      type: 'file',
      name: finalName,
      size: input.size,
      mimeType: input.mimeType,
      blobKey: input.blobKey,
      checksumSha256: input.checksumSha256,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.insert(node);
    return node;
  }

  /** Opens the content of a file obtained (and so access-checked) via getNode. */
  async openContent(node: NodeRecord, range: ByteRange | null): Promise<{ node: NodeRecord; stream: Readable }> {
    const id = node.id;
    if (node.type !== 'file') throw badRequest('Folders cannot be downloaded');
    // A missing or truncated blob would otherwise surface as a response that
    // ends early (indistinguishable from a network drop on the client).
    const stat = await this.blobs.stat(node.blobKey!);
    if (!stat || stat.size !== node.size) {
      this.logger.error(stat ? 'blob.size_mismatch' : 'blob.missing', {
        id,
        blobKey: node.blobKey,
        expected: node.size,
        actual: stat?.size,
      });
      throw new AppError(500, 'CONTENT_UNAVAILABLE', 'File content is unavailable');
    }
    try {
      const stream = await this.blobs.read(node.blobKey!, range ?? undefined);
      return { node, stream };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.error('blob.missing', { id, blobKey: node.blobKey });
        throw new AppError(500, 'CONTENT_UNAVAILABLE', 'File content is unavailable');
      }
      throw err;
    }
  }

  /** Physically deletes queued blobs. Safe to run concurrently with requests. */
  async drainBlobDeletions(batchSize = 500): Promise<number> {
    let removed = 0;
    for (const key of this.repo.pendingBlobDeletions(batchSize)) {
      try {
        // Defensive: never delete content that is still referenced.
        if (!this.repo.isBlobReferenced(key)) await this.blobs.delete(key);
        this.repo.dequeueBlobDeletion(key);
        removed++;
      } catch (err) {
        this.logger.warn('blob.gc_failed', { blobKey: key, err });
      }
    }
    return removed;
  }

  /** Maps races on the unique index (between our check and insert) to 409. */
  private guardUnique<T>(name: string, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (isUniqueViolation(err)) throw nameTaken(name);
      throw err;
    }
  }
}
