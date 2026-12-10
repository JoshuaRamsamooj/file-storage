import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '../errors.js';

const ID_PATTERN = /^[0-9a-f-]{36}$/;

/** Thrown when a chunk body is larger than declared/expected. */
export class ChunkTooLargeError extends AppError {
  constructor(expected: number) {
    super(413, 'CHUNK_TOO_LARGE', `Chunk exceeds expected size of ${expected} bytes`);
  }
}

/** Passes bytes through while computing SHA-256 and enforcing a size cap. */
class HashingLimiter extends Transform {
  readonly hash = createHash('sha256');
  bytes = 0;
  constructor(private readonly limit: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      cb(new ChunkTooLargeError(this.limit));
      return;
    }
    this.hash.update(chunk);
    cb(null, chunk);
  }
}

/**
 * Temporary on-disk area holding the chunks of in-progress uploads.
 * Layout: <root>/<uploadId>/<index>. Each chunk is written to a unique temp
 * file and renamed into place, so a retried or concurrent duplicate chunk can
 * never leave a torn file behind.
 */
export class UploadStaging {
  constructor(private readonly root: string) {}

  async init(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
  }

  private dirFor(uploadId: string): string {
    if (!ID_PATTERN.test(uploadId)) throw new Error(`Invalid upload id: ${uploadId}`);
    return path.join(this.root, uploadId);
  }

  chunkPath(uploadId: string, index: number): string {
    return path.join(this.dirFor(uploadId), String(index));
  }

  async writeChunk(
    uploadId: string,
    index: number,
    data: Readable,
    maxBytes: number,
    /** Inspects the received chunk before it is committed; return an error to reject it. */
    verify: (actual: { size: number; sha256: string }) => Error | null = () => null,
  ): Promise<{ size: number; sha256: string }> {
    const dir = this.dirFor(uploadId);
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `${index}.${randomUUID()}.part`);
    const limiter = new HashingLimiter(maxBytes);
    let result: { size: number; sha256: string };
    try {
      await pipeline(data, limiter, createWriteStream(tmp, { flags: 'wx' }));
      result = { size: limiter.bytes, sha256: limiter.hash.digest('hex') };
      const rejection = verify(result);
      if (rejection) throw rejection;
      await fs.rename(tmp, this.chunkPath(uploadId, index));
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
    return result;
  }

  readChunk(uploadId: string, index: number): Readable {
    return createReadStream(this.chunkPath(uploadId, index));
  }

  async remove(uploadId: string): Promise<void> {
    await fs.rm(this.dirFor(uploadId), { recursive: true, force: true });
  }

  /** Upload ids that have a staging directory (used to sweep orphans). */
  async list(): Promise<string[]> {
    const entries = await fs.readdir(this.root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && ID_PATTERN.test(e.name)).map((e) => e.name);
  }
}
