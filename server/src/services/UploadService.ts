import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Config } from '../config.js';
import { transaction, type Db } from '../db/database.js';
import type { ConflictStrategy, Principal } from '../domain.js';
import { AppError, badRequest, conflict, notFound, payloadTooLarge } from '../errors.js';
import { resolveMimeType } from '../lib/mime.js';
import { normalizeName } from '../lib/names.js';
import type { Logger } from '../logger.js';
import type { BlobStore } from '../storage/BlobStore.js';
import type { UploadStaging } from '../storage/UploadStaging.js';
import { toDto, type NodeDto, type NodeService } from './NodeService.js';

type UploadStatus = 'pending' | 'completing' | 'completed';

interface SessionRow {
  id: string;
  space_id: string | null;
  parent_id: string | null;
  file_name: string;
  size: number;
  mime_type: string;
  chunk_size: number;
  total_chunks: number;
  checksum_sha256: string | null;
  on_conflict: ConflictStrategy;
  status: UploadStatus;
  result_node_id: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  user_id: string | null;
}

export interface CreateUploadInput {
  /** Required when `parentId` is null (upload to the top of a space). */
  spaceId?: string | null;
  parentId: string | null;
  fileName: string;
  size: number;
  mimeType?: string;
  /** Requested chunk size; the server may adjust it. */
  chunkSize?: number;
  /** Optional SHA-256 (hex) of the whole file, verified on completion. */
  checksumSha256?: string;
  onConflict?: ConflictStrategy;
}

export interface UploadSessionDto {
  id: string;
  spaceId: string | null;
  parentId: string | null;
  fileName: string;
  size: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  status: UploadStatus;
  onConflict: ConflictStrategy;
  /** Indices of chunks the server has durably stored. */
  receivedChunks: number[];
  bytesReceived: number;
  expiresAt: string;
  /** Set once completed. */
  file?: NodeDto;
}

export interface ChunkResult {
  index: number;
  size: number;
  sha256: string;
  receivedChunks: number;
  totalChunks: number;
}

/**
 * Resumable, chunked uploads.
 *
 * Protocol:
 *   1. create()     -> session with server-chosen chunkSize/totalChunks
 *   2. putChunk(i)  -> idempotent; chunks may arrive in any order, in parallel,
 *                      and be retried any number of times
 *   3. get()        -> which chunks are stored (used to resume after a failure)
 *   4. complete()   -> assembles chunks into a blob and creates the file;
 *                      idempotent, so a lost response can be safely retried
 *
 * Sessions expire after `uploadSessionTtlMs` of inactivity.
 */
export class UploadService {
  /** Uploads currently being assembled by this process. */
  private readonly completing = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly nodes: NodeService,
    private readonly staging: UploadStaging,
    private readonly blobs: BlobStore,
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  create(actor: Principal, input: CreateUploadInput): UploadSessionDto {
    const userId = actor.id;
    const fileName = normalizeName(input.fileName);
    if (input.size > this.config.maxFileSize) {
      throw payloadTooLarge(`File exceeds the maximum size of ${this.config.maxFileSize} bytes`);
    }
    const chunkSize = this.chooseChunkSize(input.size, input.chunkSize);
    const totalChunks = Math.ceil(input.size / chunkSize);
    const onConflict = input.onConflict ?? 'rename';

    const target = this.nodes.resolveLocation(actor, { spaceId: input.spaceId, parentId: input.parentId });
    // Fail fast rather than after transferring the whole file.
    if (onConflict === 'fail' && this.nodes.repo.findChildByName(target.spaceId, target.parentId, fileName)) {
      throw conflict('NAME_CONFLICT', `An item named "${fileName}" already exists in this folder`, { name: fileName });
    }

    const now = this.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO upload_sessions
           (id, space_id, parent_id, file_name, size, mime_type, chunk_size, total_chunks, checksum_sha256, on_conflict,
            status, created_at, updated_at, expires_at, user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        id,
        target.spaceId,
        target.parentId,
        fileName,
        input.size,
        resolveMimeType(fileName, input.mimeType),
        chunkSize,
        totalChunks,
        input.checksumSha256?.toLowerCase() ?? null,
        onConflict,
        now,
        now,
        now + this.config.uploadSessionTtlMs,
        userId,
      );
    this.logger.info('upload.created', { uploadId: id, userId, spaceId: target.spaceId, size: input.size, chunkSize, totalChunks });
    return this.get(id, actor);
  }

  get(id: string, actor: Principal): UploadSessionDto {
    const s = this.requireSession(id, actor.id);
    const chunks = this.db.prepare('SELECT idx, size FROM upload_chunks WHERE upload_id = ? ORDER BY idx').all(id) as {
      idx: number;
      size: number;
    }[];
    let file: NodeDto | undefined;
    if (s.status === 'completed' && s.result_node_id) {
      const node = this.nodes.findAccessible(actor, s.result_node_id);
      if (node) file = toDto(node);
    }
    return {
      id: s.id,
      spaceId: s.space_id,
      parentId: s.parent_id,
      fileName: s.file_name,
      size: s.size,
      mimeType: s.mime_type,
      chunkSize: s.chunk_size,
      totalChunks: s.total_chunks,
      status: s.status,
      onConflict: s.on_conflict,
      receivedChunks: s.status === 'completed' ? range(s.total_chunks) : chunks.map((c) => c.idx),
      bytesReceived: s.status === 'completed' ? s.size : chunks.reduce((sum, c) => sum + c.size, 0),
      expiresAt: new Date(s.expires_at).toISOString(),
      ...(file ? { file } : {}),
    };
  }

  async putChunk(
    id: string,
    actor: Principal,
    index: number,
    body: Readable,
    opts: { contentLength?: number; sha256?: string } = {},
  ): Promise<ChunkResult> {
    const userId = actor.id;
    const s = this.requirePending(id, userId);
    if (!Number.isInteger(index) || index < 0 || index >= s.total_chunks) {
      throw badRequest(`Chunk index must be between 0 and ${s.total_chunks - 1}`);
    }
    const expectedSize = index === s.total_chunks - 1 ? s.size - index * s.chunk_size : s.chunk_size;
    if (opts.contentLength !== undefined && opts.contentLength !== expectedSize) {
      throw new AppError(400, 'CHUNK_SIZE_MISMATCH', `Chunk ${index} must be exactly ${expectedSize} bytes`, {
        expected: expectedSize,
        received: opts.contentLength,
      });
    }

    const expectedSha = opts.sha256?.toLowerCase();
    let written: { size: number; sha256: string };
    try {
      written = await this.staging.writeChunk(id, index, body, expectedSize, (actual) => {
        // Validated before the chunk is committed, so a bad retry can never
        // overwrite a good chunk that is already stored.
        if (actual.size !== expectedSize) {
          return new AppError(400, 'CHUNK_SIZE_MISMATCH', `Chunk ${index} must be exactly ${expectedSize} bytes`, {
            expected: expectedSize,
            received: actual.size,
          });
        }
        if (expectedSha && actual.sha256 !== expectedSha) {
          return new AppError(400, 'CHECKSUM_MISMATCH', `Chunk ${index} failed checksum verification`);
        }
        return null;
      });
    } catch (err) {
      // The session may have been aborted/expired while the body streamed in.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.requirePending(id, userId);
      throw err;
    }

    const now = this.now();
    const count = transaction(this.db, () => {
      this.requirePending(id, userId);
      this.db
        .prepare(
          `INSERT INTO upload_chunks (upload_id, idx, size, sha256) VALUES (?, ?, ?, ?)
           ON CONFLICT (upload_id, idx) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256`,
        )
        .run(id, index, written.size, written.sha256);
      this.db
        .prepare('UPDATE upload_sessions SET updated_at = ?, expires_at = ? WHERE id = ?')
        .run(now, now + this.config.uploadSessionTtlMs, id);
      return (this.db.prepare('SELECT COUNT(*) AS c FROM upload_chunks WHERE upload_id = ?').get(id) as { c: number }).c;
    });
    return { index, size: written.size, sha256: written.sha256, receivedChunks: count, totalChunks: s.total_chunks };
  }

  async complete(id: string, actor: Principal, opts: { onConflict?: ConflictStrategy } = {}): Promise<NodeDto> {
    const userId = actor.id;
    const s = this.requireSession(id, userId);
    if (s.status === 'completed') return this.completedFile(actor, s);
    if (s.status === 'completing' || this.completing.has(id)) {
      throw conflict('UPLOAD_COMPLETING', 'Upload is already being finalized; retry shortly');
    }

    const chunks = this.db.prepare('SELECT idx, size FROM upload_chunks WHERE upload_id = ? ORDER BY idx').all(id) as {
      idx: number;
      size: number;
    }[];
    if (chunks.length !== s.total_chunks) {
      const have = new Set(chunks.map((c) => c.idx));
      const missing = range(s.total_chunks).filter((i) => !have.has(i));
      throw conflict('UPLOAD_INCOMPLETE', `${missing.length} chunk(s) have not been uploaded`, {
        missing: missing.slice(0, 1000),
        missingCount: missing.length,
      });
    }

    const claimed = this.db
      .prepare(`UPDATE upload_sessions SET status = 'completing', updated_at = ? WHERE id = ? AND status = 'pending'`)
      .run(this.now(), id);
    if (claimed.changes !== 1) throw conflict('UPLOAD_COMPLETING', 'Upload is already being finalized; retry shortly');
    this.completing.add(id);

    const blobKey = randomUUID().replace(/-/g, '');
    let blobWritten = false;
    try {
      const hash = createHash('sha256');
      const staging = this.staging;
      const assembled = Readable.from(
        (async function* () {
          for (let i = 0; i < s.total_chunks; i++) {
            for await (const buf of staging.readChunk(id, i)) {
              hash.update(buf as Buffer);
              yield buf as Buffer;
            }
          }
        })(),
      );
      const { size } = await this.blobs.write(blobKey, assembled);
      blobWritten = true;
      const checksum = hash.digest('hex');

      if (size !== s.size) {
        throw new AppError(500, 'ASSEMBLY_FAILED', `Assembled size ${size} does not match declared size ${s.size}`);
      }
      if (s.checksum_sha256 && s.checksum_sha256 !== checksum) {
        // The stored chunks are bad as a whole; discard them so the client
        // re-sends everything instead of retrying a doomed completion.
        this.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(id);
        throw new AppError(422, 'CHECKSUM_MISMATCH', 'Assembled file does not match the declared SHA-256', {
          expected: s.checksum_sha256,
          actual: checksum,
        });
      }

      const node = transaction(this.db, () => {
        const current = this.requireSession(id, userId);
        if (current.status !== 'completing') throw conflict('UPLOAD_ABORTED', 'Upload was aborted');
        // Resolved (and access-checked) again: the user may have lost access
        // (to the space, or a share was revoked) since the upload started, and a destination folder
        // that was moved to another space takes its uploads with it.
        const location = this.nodes.resolveLocation(actor, {
          parentId: s.parent_id,
          spaceId: s.parent_id ? null : s.space_id,
        });
        const created = this.nodes.createFileInTransaction({
          location,
          name: s.file_name,
          size,
          mimeType: s.mime_type,
          blobKey,
          checksumSha256: checksum,
          onConflict: opts.onConflict ?? s.on_conflict,
        });
        const now = this.now();
        this.db
          .prepare(
            `UPDATE upload_sessions SET status = 'completed', result_node_id = ?, updated_at = ?, expires_at = ? WHERE id = ?`,
          )
          .run(created.id, now, now + this.config.uploadSessionTtlMs, id);
        this.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(id);
        return created;
      });

      this.logger.info('upload.completed', { uploadId: id, fileId: node.id, size });
      await this.staging.remove(id).catch((err) => this.logger.warn('staging.cleanup_failed', { uploadId: id, err }));
      return toDto(node);
    } catch (err) {
      if (blobWritten) await this.blobs.delete(blobKey).catch(() => {});
      this.db
        .prepare(`UPDATE upload_sessions SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'completing'`)
        .run(this.now(), id);
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Staged chunk files are gone (e.g. disk cleanup). Forget them so the
        // client's resume logic re-sends the data instead of failing forever.
        this.logger.error('upload.staging_lost', { uploadId: id });
        this.db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(id);
        throw conflict('UPLOAD_INCOMPLETE', 'Stored chunks were lost; they must be uploaded again', {
          missing: range(Math.min(s.total_chunks, 1000)),
          missingCount: s.total_chunks,
        });
      }
      throw err;
    } finally {
      this.completing.delete(id);
    }
  }

  /** Idempotent. Only the owner can abort; other users' sessions are left untouched. */
  async abort(id: string, actor: Principal): Promise<void> {
    const userId = actor.id;
    const row = this.db.prepare('SELECT status FROM upload_sessions WHERE id = ? AND user_id = ?').get(id, userId) as
      | { status: UploadStatus }
      | undefined;
    if (!row) return;
    if (this.completing.has(id)) throw conflict('UPLOAD_COMPLETING', 'Upload is being finalized and cannot be aborted');
    if (row.status !== 'completed') this.db.prepare('DELETE FROM upload_sessions WHERE id = ?').run(id);
    await this.staging.remove(id);
    this.logger.info('upload.aborted', { uploadId: id, userId });
  }

  /** Called at startup: a 'completing' session can only be left over from a crash. */
  recoverInterrupted(): number {
    return Number(
      this.db.prepare(`UPDATE upload_sessions SET status = 'pending' WHERE status = 'completing'`).run().changes,
    );
  }

  /** Removes expired sessions and staging directories with no session. */
  async expireStale(): Promise<number> {
    const expired = this.db
      .prepare(`SELECT id FROM upload_sessions WHERE expires_at < ? AND status != 'completing'`)
      .all(this.now()) as { id: string }[];
    for (const { id } of expired) {
      if (this.completing.has(id)) continue;
      this.db.prepare('DELETE FROM upload_sessions WHERE id = ?').run(id);
      await this.staging.remove(id);
    }
    const known = new Set(
      (this.db.prepare('SELECT id FROM upload_sessions').all() as { id: string }[]).map((r) => r.id),
    );
    for (const dir of await this.staging.list()) {
      if (!known.has(dir)) await this.staging.remove(dir);
    }
    if (expired.length) this.logger.info('upload.expired', { count: expired.length });
    return expired.length;
  }

  private chooseChunkSize(fileSize: number, requested?: number): number {
    const { minChunkSize, maxChunkSize, maxChunks, defaultChunkSize } = this.config;
    let size = Math.min(Math.max(requested ?? defaultChunkSize, minChunkSize), maxChunkSize);
    const floor = Math.ceil(fileSize / maxChunks);
    if (size < floor) size = floor;
    if (size > maxChunkSize) {
      throw payloadTooLarge(`File is too large to upload in at most ${maxChunks} chunks of ${maxChunkSize} bytes`);
    }
    return size;
  }

  private completedFile(actor: Principal, s: SessionRow): NodeDto {
    const node = s.result_node_id ? this.nodes.findAccessible(actor, s.result_node_id) : null;
    if (!node) throw notFound('Uploaded file');
    return toDto(node);
  }

  /** Another user's session is reported as not found, so ids can't be probed. */
  private requireSession(id: string, userId: string): SessionRow {
    const row = this.db.prepare('SELECT * FROM upload_sessions WHERE id = ? AND user_id = ?').get(id, userId) as
      | SessionRow
      | undefined;
    if (!row || (row.expires_at < this.now() && row.status !== 'completing')) throw notFound('Upload session');
    return row;
  }

  private requirePending(id: string, userId: string): SessionRow {
    const s = this.requireSession(id, userId);
    if (s.status !== 'pending') {
      throw conflict(s.status === 'completed' ? 'UPLOAD_COMPLETED' : 'UPLOAD_COMPLETING', `Upload is ${s.status}`);
    }
    return s;
  }
}

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}
