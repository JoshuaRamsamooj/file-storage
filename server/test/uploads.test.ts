import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { binary, randomBytes, setup, sha256, uploadFile, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.cleanup();
});

const putChunk = (id: string, index: number, body: Buffer, sha?: string) => {
  const req = ctx.api.put(`/api/uploads/${id}/chunks/${index}`).set('Content-Type', 'application/octet-stream');
  if (sha) req.set('X-Chunk-Sha256', sha);
  return req.send(body);
};

describe('chunked uploads', () => {
  it('uploads a multi-chunk file and downloads identical bytes', async () => {
    const data = randomBytes(10_000);
    const file = await uploadFile(ctx, 'data.bin', data, { chunkSize: 1024 });
    expect(file).toMatchObject({ name: 'data.bin', size: 10_000, type: 'file', checksumSha256: sha256(data) });

    const res = await ctx.api.get(`/api/files/${file.id}/content`).buffer(true).parse(binary).expect(200);
    expect(Buffer.compare(res.body, data)).toBe(0);
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['etag']).toBe(`"${sha256(data)}"`);
  });

  it('accepts chunks out of order, retried, and reports progress for resume', async () => {
    const data = randomBytes(5000);
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'a.bin', size: 5000, chunkSize: 1024 }).expect(201);
    expect(s.totalChunks).toBe(5);
    const chunk = (i: number) => data.subarray(i * 1024, (i + 1) * 1024);

    await putChunk(s.id, 3, chunk(3)).expect(200);
    await putChunk(s.id, 0, chunk(0)).expect(200);
    await putChunk(s.id, 0, chunk(0)).expect(200); // duplicate retry is harmless

    const status = await ctx.api.get(`/api/uploads/${s.id}`).expect(200);
    expect(status.body.receivedChunks).toEqual([0, 3]);
    expect(status.body.bytesReceived).toBe(2048);

    const early = await ctx.api.post(`/api/uploads/${s.id}/complete`).send({}).expect(409);
    expect(early.body.error.code).toBe('UPLOAD_INCOMPLETE');
    expect(early.body.error.details.missing).toEqual([1, 2, 4]);

    for (const i of [4, 1, 2]) await putChunk(s.id, i, chunk(i)).expect(200);
    const done = await ctx.api.post(`/api/uploads/${s.id}/complete`).send({}).expect(200);
    expect(done.body.checksumSha256).toBe(sha256(data));

    // Completion is idempotent (e.g. the client never saw the first response).
    const again = await ctx.api.post(`/api/uploads/${s.id}/complete`).send({}).expect(200);
    expect(again.body.id).toBe(done.body.id);
    // Late duplicate chunks after completion are rejected, not re-stored.
    await putChunk(s.id, 0, chunk(0)).expect(409);
  });

  it('rejects chunks with wrong size or checksum without clobbering a good chunk', async () => {
    const data = randomBytes(2048);
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'a.bin', size: 2048, chunkSize: 1024 }).expect(201);
    const good = data.subarray(0, 1024);
    await putChunk(s.id, 0, good, sha256(good)).expect(200);

    const short = await putChunk(s.id, 0, good.subarray(0, 100)).expect(400);
    expect(short.body.error.code).toBe('CHUNK_SIZE_MISMATCH');

    const corrupted = Buffer.from(good);
    corrupted[10] = corrupted[10]! ^ 0xff;
    const bad = await putChunk(s.id, 0, corrupted, sha256(good)).expect(400);
    expect(bad.body.error.code).toBe('CHECKSUM_MISMATCH');

    await putChunk(s.id, 1, data.subarray(1024)).expect(200);
    const done = await ctx.api.post(`/api/uploads/${s.id}/complete`).send({}).expect(200);
    expect(done.body.checksumSha256).toBe(sha256(data));
  });

  it('rejects out-of-range chunk indices', async () => {
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'a.bin', size: 10, chunkSize: 4 }).expect(201);
    await putChunk(s.id, 3, Buffer.alloc(2)).expect(400);
  });

  it('verifies the optional whole-file checksum', async () => {
    const data = randomBytes(100);
    const { body: s } = await ctx.api
      .post('/api/uploads')
      .send({ spaceId: ctx.space, fileName: 'a.bin', size: 100, checksumSha256: sha256(Buffer.from('other')) })
      .expect(201);
    await putChunk(s.id, 0, data).expect(200);
    const res = await ctx.api.post(`/api/uploads/${s.id}/complete`).send({}).expect(422);
    expect(res.body.error.code).toBe('CHECKSUM_MISMATCH');
    // Chunks are discarded so the client re-sends rather than retrying forever.
    const status = await ctx.api.get(`/api/uploads/${s.id}`).expect(200);
    expect(status.body.receivedChunks).toEqual([]);
    expect(status.body.status).toBe('pending');
  });

  it('handles empty files', async () => {
    const file = await uploadFile(ctx, 'empty.txt', Buffer.alloc(0));
    expect(file.size).toBe(0);
    const res = await ctx.api.get(`/api/files/${file.id}/content`).expect(200);
    expect(res.headers['content-length']).toBe('0');
  });

  it('applies name-conflict strategies', async () => {
    const a = await uploadFile(ctx, 'report.pdf', Buffer.from('one'));
    const b = await uploadFile(ctx, 'report.pdf', Buffer.from('two'));
    expect(b.name).toBe('report (1).pdf');

    const replaced = await uploadFile(ctx, 'REPORT.pdf', Buffer.from('three'), { onConflict: 'replace' });
    expect(replaced.id).toBe(a.id);
    expect(replaced.size).toBe(5);

    const res = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'report.pdf', size: 1, onConflict: 'fail' }).expect(409);
    expect(res.body.error.code).toBe('NAME_CONFLICT');

    // The replaced blob is queued for garbage collection and then removed.
    expect(await ctx.services.nodes.drainBlobDeletions()).toBe(1);
  });

  it('aborts uploads and removes staged data', async () => {
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'a.bin', size: 8, chunkSize: 4 }).expect(201);
    await putChunk(s.id, 0, Buffer.alloc(4)).expect(200);
    await ctx.api.delete(`/api/uploads/${s.id}`).expect(204);
    await ctx.api.get(`/api/uploads/${s.id}`).expect(404);
    await expect(fs.stat(path.join(ctx.dataDir, 'staging', s.id))).rejects.toThrow();
  });

  it('expires idle sessions and sweeps orphaned staging directories', async () => {
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'a.bin', size: 8, chunkSize: 4 }).expect(201);
    await putChunk(s.id, 0, Buffer.alloc(4)).expect(200);
    ctx.services.db.prepare('UPDATE upload_sessions SET expires_at = 0').run();
    await ctx.api.get(`/api/uploads/${s.id}`).expect(404);
    expect(await ctx.services.uploads.expireStale()).toBe(1);
    await expect(fs.stat(path.join(ctx.dataDir, 'staging', s.id))).rejects.toThrow();
  });

  it('recovers when staged chunk files were lost', async () => {
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'a.bin', size: 8, chunkSize: 4 }).expect(201);
    await putChunk(s.id, 0, Buffer.alloc(4)).expect(200);
    await putChunk(s.id, 1, Buffer.alloc(4)).expect(200);
    await fs.rm(path.join(ctx.dataDir, 'staging', s.id), { recursive: true });
    const res = await ctx.api.post(`/api/uploads/${s.id}/complete`).send({}).expect(409);
    expect(res.body.error.code).toBe('UPLOAD_INCOMPLETE');
    const status = await ctx.api.get(`/api/uploads/${s.id}`).expect(200);
    expect(status.body).toMatchObject({ status: 'pending', receivedChunks: [] });
  });

  it('enforces the maximum file size and raises chunk size to respect maxChunks', async () => {
    await ctx.cleanup();
    ctx = await setup({ maxFileSize: 1000, maxChunks: 10 });
    await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'big', size: 1001 }).expect(413);
    const { body } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'ok', size: 1000, chunkSize: 4 }).expect(201);
    expect(body.chunkSize).toBe(100);
    expect(body.totalChunks).toBe(10);
  });

  it('fails the upload if the destination folder is deleted mid-upload', async () => {
    const folder = (await ctx.api.post('/api/folders').send({ spaceId: ctx.space, name: 'dest' }).expect(201)).body;
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, parentId: folder.id, fileName: 'a', size: 4 }).expect(201);
    await ctx.api.delete(`/api/nodes/${folder.id}`).expect(204);
    await putChunk(s.id, 0, Buffer.alloc(4)).expect(404);
  });
});

describe('downloads', () => {
  it('serves byte ranges for resumable downloads', async () => {
    const data = randomBytes(1000);
    const file = await uploadFile(ctx, 'r.bin', data);
    const url = `/api/files/${file.id}/content`;

    const part = await ctx.api.get(url).set('Range', 'bytes=100-199').buffer(true).parse(binary).expect(206);
    expect(part.headers['content-range']).toBe('bytes 100-199/1000');
    expect(Buffer.compare(part.body, data.subarray(100, 200))).toBe(0);

    const tail = await ctx.api.get(url).set('Range', 'bytes=-10').buffer(true).parse(binary).expect(206);
    expect(Buffer.compare(tail.body, data.subarray(990))).toBe(0);

    const open = await ctx.api.get(url).set('Range', 'bytes=900-').buffer(true).parse(binary).expect(206);
    expect(open.body.length).toBe(100);

    await ctx.api.get(url).set('Range', 'bytes=5000-').expect(416);

    // If-Range with a stale validator returns the full, current content.
    const full = await ctx.api.get(url).set('Range', 'bytes=0-9').set('If-Range', '"stale"').buffer(true).parse(binary).expect(200);
    expect(full.body.length).toBe(1000);
  });

  it('encodes non-ASCII file names safely', async () => {
    const file = await uploadFile(ctx, "résumé (final) 'v2'.txt", Buffer.from('x'));
    const res = await ctx.api.get(`/api/files/${file.id}/content`).expect(200);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="r_sum_ (final) 'v2'.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28final%29%20%27v2%27.txt`,
    );
    expect(res.headers['content-security-policy']).toContain('sandbox');
  });

  it('refuses to download folders', async () => {
    const folder = (await ctx.api.post('/api/folders').send({ spaceId: ctx.space, name: 'f' })).body;
    await ctx.api.get(`/api/files/${folder.id}/content`).expect(400);
  });
});

describe('inline display (built-in viewer)', () => {
  it('downloads as an attachment by default', async () => {
    const file = await uploadFile(ctx, 'doc.pdf', Buffer.from('%PDF-1.4'));
    const res = await ctx.api.get(`/api/files/${file.id}/content`).expect(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('serves PDFs inline, frameable by this origin only', async () => {
    const file = await uploadFile(ctx, 'doc.pdf', Buffer.from('%PDF-1.4'));
    const res = await ctx.api.get(`/api/files/${file.id}/content?disposition=inline`).expect(200);
    expect(res.headers['content-disposition']).toMatch(/^inline; filename="doc.pdf"/);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['content-security-policy']).toBe("frame-ancestors 'self'");
  });

  it('serves images, media and plain text inline inside a CSP sandbox', async () => {
    for (const [name, type] of [
      ['a.png', 'image/png'],
      ['a.mp4', 'video/mp4'],
      ['a.txt', 'text/plain; charset=utf-8'],
    ]) {
      const file = await uploadFile(ctx, name!, Buffer.from('data'));
      const res = await ctx.api.get(`/api/files/${file.id}/content?disposition=inline`).expect(200);
      expect(res.headers['content-disposition']).toMatch(/^inline;/);
      expect(res.headers['content-type']).toBe(type);
      expect(res.headers['content-security-policy']).toContain('sandbox');
    }
  });

  it('never serves active content inline', async () => {
    for (const name of ['evil.html', 'evil.svg', 'evil.xml', 'evil.js', 'data.bin']) {
      const file = await uploadFile(ctx, name, Buffer.from('<script>alert(1)</script>'));
      const res = await ctx.api.get(`/api/files/${file.id}/content?disposition=inline`).expect(200);
      expect(res.headers['content-disposition']).toMatch(/^attachment;/);
      expect(res.headers['content-security-policy']).toContain('sandbox');
      expect(res.headers['x-frame-options']).toBe('DENY');
    }
  });

  it('rejects unknown disposition values', async () => {
    const file = await uploadFile(ctx, 'a.txt', Buffer.from('x'));
    await ctx.api.get(`/api/files/${file.id}/content?disposition=evil`).expect(400);
  });
});

describe('content integrity on download', () => {
  const blobPath = (key: string) => path.join(ctx.dataDir, 'blobs', key.slice(0, 2), key.slice(2, 4), key);
  const blobKeyOf = (id: string) =>
    (ctx.services.db.prepare('SELECT blob_key FROM nodes WHERE id = ?').get(id) as { blob_key: string }).blob_key;

  it('reports truncated content as an explicit error instead of a short response', async () => {
    const file = await uploadFile(ctx, 'photo.png', randomBytes(5000));
    await fs.truncate(blobPath(blobKeyOf(file.id)), 1234);
    const res = await ctx.api.get(`/api/files/${file.id}/content`).expect(500);
    expect(res.body.error.code).toBe('CONTENT_UNAVAILABLE');
  });

  it('reports missing content', async () => {
    const file = await uploadFile(ctx, 'photo.png', randomBytes(100));
    await fs.rm(blobPath(blobKeyOf(file.id)));
    const res = await ctx.api.get(`/api/files/${file.id}/content`).expect(500);
    expect(res.body.error.code).toBe('CONTENT_UNAVAILABLE');
  });

  it('ignores unknown query parameters (used by clients to bypass a bad cache entry)', async () => {
    const file = await uploadFile(ctx, 'photo.png', randomBytes(100));
    await ctx.api.get(`/api/files/${file.id}/content?attempt=2`).expect(200);
    const res = await ctx.api.get(`/api/files/${file.id}/content`).expect(200);
    expect(res.headers['vary']).toBeUndefined();
  });
});
