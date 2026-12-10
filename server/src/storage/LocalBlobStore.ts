import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BlobStore } from './BlobStore.js';

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/** Stores blobs on the local filesystem, sharded into two directory levels. */
export class LocalBlobStore implements BlobStore {
  private readonly tmpDir: string;

  constructor(private readonly root: string) {
    this.tmpDir = path.join(root, '.tmp');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.tmpDir, { recursive: true });
    // Leftovers from writes interrupted by a crash.
    for (const entry of await fs.readdir(this.tmpDir)) {
      await fs.rm(path.join(this.tmpDir, entry), { force: true });
    }
  }

  private pathFor(key: string): string {
    if (!KEY_PATTERN.test(key)) throw new Error(`Invalid blob key: ${key}`);
    return path.join(this.root, key.slice(0, 2), key.slice(2, 4), key);
  }

  async write(key: string, data: Readable): Promise<{ size: number }> {
    const finalPath = this.pathFor(key);
    const tmpPath = path.join(this.tmpDir, `${key}.${randomUUID()}`);
    try {
      const out = createWriteStream(tmpPath, { flags: 'wx' });
      await pipeline(data, out);
      const handle = await fs.open(tmpPath, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.mkdir(path.dirname(finalPath), { recursive: true });
      await fs.rename(tmpPath, finalPath);
      const { size } = await fs.stat(finalPath);
      return { size };
    } catch (err) {
      await fs.rm(tmpPath, { force: true });
      throw err;
    }
  }

  async read(key: string, range?: { start: number; end: number }): Promise<Readable> {
    const filePath = this.pathFor(key);
    // Open eagerly so a missing blob surfaces as a rejected promise rather
    // than an error event after headers have been sent.
    const handle = await fs.open(filePath, 'r');
    return handle.createReadStream({ autoClose: true, start: range?.start, end: range?.end });
  }

  async stat(key: string): Promise<{ size: number } | null> {
    try {
      const { size } = await fs.stat(this.pathFor(key));
      return { size };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.pathFor(key), { force: true });
  }
}
