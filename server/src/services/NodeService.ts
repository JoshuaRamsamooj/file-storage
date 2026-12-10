import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { transaction, type Db } from '../db/database.js';
import type { ConflictStrategy, NodeQuery, NodeRecord, PathSegment } from '../domain.js';
import { AppError, badRequest, conflict, notFound } from '../errors.js';
import { categoryOf, type Category } from '../lib/mime.js';
import { normalizeName, numberedName } from '../lib/names.js';
import type { ByteRange } from '../lib/range.js';
import type { Logger } from '../logger.js';
import { NodeRepository } from '../repositories/NodeRepository.js';
import type { BlobStore } from '../storage/BlobStore.js';

/** Public representation of a node. */
export interface NodeDto {
  id: string;
  parentId: string | null;
  type: 'folder' | 'file';
  name: string;
  size: number;
  mimeType: string | null;
  category: Category | null;
  checksumSha256: string | null;
  createdAt: string;
  updatedAt: string;
  /** Ancestors from root to the parent folder; included for recursive/search listings. */
  path?: PathSegment[];
}

export function toDto(n: NodeRecord, path?: PathSegment[]): NodeDto {
  return {
    id: n.id,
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

export interface NewFileInput {
  parentId: string | null;
  name: string;
  size: number;
  mimeType: string;
  blobKey: string;
  checksumSha256: string;
  onConflict: ConflictStrategy;
}

/**
 * Business rules for the file/folder tree: naming, uniqueness, moves (with
 * cycle prevention), deletion (with deferred blob cleanup) and querying.
 */
export class NodeService {
  readonly repo: NodeRepository;

  constructor(
    private readonly db: Db,
    private readonly blobs: BlobStore,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.repo = new NodeRepository(db);
  }

  getNode(id: string): NodeRecord {
    const node = this.repo.findById(id);
    if (!node) throw notFound('Item');
    return node;
  }

  getWithPath(id: string): { node: NodeDto; path: PathSegment[] } {
    const node = this.getNode(id);
    return { node: toDto(node), path: this.repo.pathTo(id) };
  }

  /** Throws unless `id` is null (root) or an existing folder. */
  requireFolder(id: string | null): void {
    if (id === null) return;
    const node = this.repo.findById(id);
    if (!node) throw notFound('Folder');
    if (node.type !== 'folder') throw badRequest('Target is not a folder');
  }

  list(q: NodeQuery): { items: NodeDto[]; total: number } {
    if (q.parentId !== null) this.requireFolder(q.parentId);
    const { items, total } = this.repo.query(q);
    // Results from a recursive search can come from anywhere in the tree, so
    // include each item's location.
    const withPath = q.recursive;
    return {
      items: items.map((n) => toDto(n, withPath ? this.repo.pathTo(n.id).slice(0, -1) : undefined)),
      total,
    };
  }

  createFolder(parentId: string | null, rawName: string): NodeDto {
    const name = normalizeName(rawName);
    return this.guardUnique(name, () =>
      transaction(this.db, () => {
        this.requireFolder(parentId);
        if (this.repo.findChildByName(parentId, name)) throw nameTaken(name);
        const now = this.now();
        const node: NodeRecord = {
          id: randomUUID(),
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

  /** `mkdir -p`: returns the folder at parent/segments..., creating missing ones. */
  ensureFolderPath(parentId: string | null, segments: string[]): NodeDto {
    const names = segments.map(normalizeName);
    if (names.length === 0) throw badRequest('Path must have at least one segment');
    return transaction(this.db, () => {
      this.requireFolder(parentId);
      let current: NodeRecord | null = null;
      let currentId = parentId;
      for (const name of names) {
        const existing = this.repo.findChildByName(currentId, name);
        if (existing && existing.type !== 'folder') {
          throw conflict('NAME_CONFLICT', `"${existing.name}" exists and is not a folder`, { name: existing.name });
        }
        if (existing) {
          current = existing;
        } else {
          const now = this.now();
          current = {
            id: randomUUID(),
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

  rename(id: string, rawName: string): NodeDto {
    const name = normalizeName(rawName);
    return this.guardUnique(name, () =>
      transaction(this.db, () => {
        const node = this.getNode(id);
        const clash = this.repo.findChildByName(node.parentId, name);
        // A case-only rename ("a.txt" -> "A.txt") matches the node itself.
        if (clash && clash.id !== id) throw nameTaken(name);
        this.repo.rename(id, name, this.now());
        this.logger.info('node.renamed', { id });
        return toDto(this.getNode(id));
      }),
    );
  }

  /** Moves all `ids` into `targetId` atomically: either every item moves or none does. */
  move(ids: string[], targetId: string | null): NodeDto[] {
    const unique = [...new Set(ids)];
    return transaction(this.db, () => {
      this.requireFolder(targetId);
      const targetPath = targetId ? this.repo.pathTo(targetId).map((s) => s.id) : [];
      const moved: NodeDto[] = [];
      for (const id of unique) {
        const node = this.getNode(id);
        if (node.parentId === targetId) {
          moved.push(toDto(node));
          continue;
        }
        if (targetPath.includes(node.id)) {
          throw new AppError(400, 'INVALID_MOVE', `Cannot move "${node.name}" into itself or one of its subfolders`);
        }
        if (this.repo.findChildByName(targetId, node.name)) throw nameTaken(node.name);
        this.repo.setParent(id, targetId, this.now());
        moved.push(toDto(this.getNode(id)));
      }
      this.logger.info('nodes.moved', { ids: unique, targetId });
      return moved;
    });
  }

  /**
   * Deletes items (folders recursively). Metadata is removed immediately and
   * blob deletion is queued in the same transaction; see drainBlobDeletions.
   * Missing ids are ignored so the operation is safely retryable.
   */
  delete(ids: string[]): { deleted: number } {
    const unique = [...new Set(ids)];
    const deleted = transaction(this.db, () => {
      const now = this.now();
      let count = 0;
      for (const id of unique) {
        if (!this.repo.findById(id)) continue; // already gone (or removed with an ancestor above)
        for (const key of this.repo.subtreeBlobKeys(id)) this.repo.enqueueBlobDeletion(key, now);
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
   */
  createFileInTransaction(input: NewFileInput): NodeRecord {
    this.requireFolder(input.parentId);
    const name = normalizeName(input.name);
    const now = this.now();
    const existing = this.repo.findChildByName(input.parentId, name);

    if (existing && input.onConflict === 'replace') {
      if (existing.type !== 'file') {
        throw conflict('NAME_CONFLICT', `A folder named "${existing.name}" already exists`, { name: existing.name });
      }
      this.repo.enqueueBlobDeletion(existing.blobKey!, now);
      this.repo.replaceContent(existing.id, input, now);
      return this.getNode(existing.id);
    }
    if (existing && input.onConflict === 'fail') throw nameTaken(name);

    let finalName = name;
    if (existing) {
      for (let i = 1; ; i++) {
        if (i > MAX_RENAME_ATTEMPTS) throw nameTaken(name);
        finalName = numberedName(name, i);
        if (!this.repo.findChildByName(input.parentId, finalName)) break;
      }
    }
    const node: NodeRecord = {
      id: randomUUID(),
      parentId: input.parentId,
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

  async openContent(id: string, range: ByteRange | null): Promise<{ node: NodeRecord; stream: Readable }> {
    const node = this.getNode(id);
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
