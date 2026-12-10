import type { Readable } from 'node:stream';

/**
 * Durable storage for immutable file contents, addressed by an opaque key.
 * Metadata lives elsewhere; a blob is written once and deleted once.
 *
 * Implementations: LocalBlobStore (filesystem). An S3/GCS/Azure
 * implementation only needs to satisfy this interface.
 */
export interface BlobStore {
  /** Atomically writes the stream to `key`: readers never observe a partial blob. */
  write(key: string, data: Readable): Promise<{ size: number }>;
  /** Opens a stream over the blob, optionally a byte range (inclusive end). */
  read(key: string, range?: { start: number; end: number }): Promise<Readable>;
  /** Returns null if the blob does not exist. */
  stat(key: string): Promise<{ size: number } | null>;
  /** Idempotent: deleting a missing blob is not an error. */
  delete(key: string): Promise<void>;
}
