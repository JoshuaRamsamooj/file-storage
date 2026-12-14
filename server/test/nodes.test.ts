import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setup, uploadFile, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.cleanup();
});

const mkdir = async (name: string, parentId: string | null = null) =>
  (await ctx.api.post('/api/folders').send({ spaceId: ctx.space, name, parentId }).expect(201)).body;
const list = async (query: Record<string, string | number | boolean> = {}) =>
  (await ctx.api.get('/api/nodes').query({ spaceId: ctx.space, ...query }).expect(200)).body;

async function countBlobs(): Promise<number> {
  const root = path.join(ctx.dataDir, 'blobs');
  let n = 0;
  const walk = async (dir: string) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.name === '.tmp') continue;
      if (e.isDirectory()) await walk(path.join(dir, e.name));
      else n++;
    }
  };
  await walk(root);
  return n;
}

describe('folders', () => {
  it('creates nested folders and returns breadcrumbs', async () => {
    const a = await mkdir('A');
    const b = await mkdir('B', a.id);
    const res = await ctx.api.get(`/api/nodes/${b.id}`).expect(200);
    expect(res.body.path.map((p: { name: string }) => p.name)).toEqual(['A', 'B']);
    expect((await list({ parentId: a.id })).items.map((n: { name: string }) => n.name)).toEqual(['B']);
  });

  it('enforces case-insensitive unique names per folder', async () => {
    await mkdir('Docs');
    const res = await ctx.api.post('/api/folders').send({ spaceId: ctx.space, name: 'docs' }).expect(409);
    expect(res.body.error.code).toBe('NAME_CONFLICT');
    const other = await mkdir('Other');
    await mkdir('docs', other.id); // fine in a different folder
  });

  it('validates names', async () => {
    for (const name of ['', '   ', '..', 'a/b', 'a\\b', 'x'.repeat(256), 'bad\u0001']) {
      await ctx.api.post('/api/folders').send({ spaceId: ctx.space, name }).expect(400);
    }
  });

  it('rejects unknown parents and non-folder parents', async () => {
    await ctx.api.post('/api/folders').send({ spaceId: ctx.space, name: 'x', parentId: '00000000-0000-4000-8000-000000000000' }).expect(404);
    const file = await uploadFile(ctx, 'f.txt', Buffer.from('x'));
    await ctx.api.post('/api/folders').send({ spaceId: ctx.space, name: 'x', parentId: file.id }).expect(400);
  });

  it('ensure-path creates missing folders idempotently', async () => {
    const first = (await ctx.api.post('/api/folders/ensure-path').send({ spaceId: ctx.space, path: ['a', 'b', 'c'] }).expect(200)).body;
    const second = (await ctx.api.post('/api/folders/ensure-path').send({ spaceId: ctx.space, path: ['A', 'b', 'c'] }).expect(200)).body;
    expect(second.id).toBe(first.id);
    const res = await ctx.api.get(`/api/nodes/${first.id}`).expect(200);
    expect(res.body.path.map((p: { name: string }) => p.name)).toEqual(['a', 'b', 'c']);
  });

  it('renames, including case-only renames, and detects clashes', async () => {
    const a = await mkdir('alpha');
    await mkdir('beta');
    const renamed = (await ctx.api.patch(`/api/nodes/${a.id}`).send({ name: 'Alpha' }).expect(200)).body;
    expect(renamed.name).toBe('Alpha');
    await ctx.api.patch(`/api/nodes/${a.id}`).send({ name: 'BETA' }).expect(409);
  });
});

describe('moving', () => {
  it('moves multiple items atomically', async () => {
    const dest = await mkdir('dest');
    const f1 = await uploadFile(ctx, 'one.txt', Buffer.from('1'));
    const sub = await mkdir('sub');
    const res = await ctx.api.post('/api/nodes/move').send({ ids: [f1.id, sub.id], targetParentId: dest.id }).expect(200);
    expect(res.body.items.every((n: { parentId: string }) => n.parentId === dest.id)).toBe(true);
    expect((await list()).items.map((n: { name: string }) => n.name)).toEqual(['dest']);
  });

  it('rolls back the whole move on a name conflict', async () => {
    const dest = await mkdir('dest');
    await uploadFile(ctx, 'clash.txt', Buffer.from('x'), { parentId: dest.id });
    const ok = await uploadFile(ctx, 'ok.txt', Buffer.from('x'));
    const clash = await uploadFile(ctx, 'clash.txt', Buffer.from('y'));
    const res = await ctx.api.post('/api/nodes/move').send({ ids: [ok.id, clash.id], targetParentId: dest.id }).expect(409);
    expect(res.body.error.details).toEqual({ name: 'clash.txt' });
    const root = await list();
    expect(root.items.map((n: { name: string }) => n.name).sort()).toEqual(['clash.txt', 'dest', 'ok.txt']);
  });

  it('prevents moving a folder into itself or a descendant', async () => {
    const a = await mkdir('a');
    const b = await mkdir('b', a.id);
    const c = await mkdir('c', b.id);
    for (const target of [a.id, c.id]) {
      const res = await ctx.api.post('/api/nodes/move').send({ ids: [a.id], targetParentId: target }).expect(400);
      expect(res.body.error.code).toBe('INVALID_MOVE');
    }
  });

  it('moves to root with a null target', async () => {
    const a = await mkdir('a');
    const b = await mkdir('b', a.id);
    await ctx.api.post('/api/nodes/move').send({ ids: [b.id], targetSpaceId: ctx.space, targetParentId: null }).expect(200);
    expect((await list()).total).toBe(2);
  });
});

describe('deletion', () => {
  it('deletes folders recursively and garbage-collects their blobs', async () => {
    const a = await mkdir('a');
    const b = await mkdir('b', a.id);
    await uploadFile(ctx, 'x.txt', Buffer.from('x'), { parentId: a.id });
    await uploadFile(ctx, 'y.txt', Buffer.from('y'), { parentId: b.id });
    const keep = await uploadFile(ctx, 'keep.txt', Buffer.from('k'));
    expect(await countBlobs()).toBe(3);

    const res = await ctx.api.post('/api/nodes/delete').send({ ids: [a.id, b.id] }).expect(200);
    expect(res.body.deleted).toBe(1); // b went with a
    await ctx.api.get(`/api/nodes/${b.id}`).expect(404);

    expect(await ctx.services.nodes.drainBlobDeletions()).toBe(2);
    expect(await countBlobs()).toBe(1);
    await ctx.api.get(`/api/files/${keep.id}/content`).expect(200);
  });

  it('is idempotent', async () => {
    const a = await mkdir('a');
    await ctx.api.delete(`/api/nodes/${a.id}`).expect(204);
    await ctx.api.delete(`/api/nodes/${a.id}`).expect(204);
  });
});

describe('listing, search and filters', () => {
  beforeEach(async () => {
    const docs = await mkdir('Documents');
    const photos = await mkdir('Photos', docs.id);
    await uploadFile(ctx, 'Quarterly Report.pdf', Buffer.alloc(5000), { parentId: docs.id });
    await uploadFile(ctx, 'notes.txt', Buffer.alloc(10), { parentId: docs.id });
    await uploadFile(ctx, 'beach.jpg', Buffer.alloc(3000), { parentId: photos.id });
    await uploadFile(ctx, 'report-draft.docx', Buffer.alloc(200));
    await uploadFile(ctx, 'backup.zip', Buffer.alloc(8000));
    await uploadFile(ctx, '100%_done.txt', Buffer.alloc(1));
  });

  const names = (body: { items: { name: string }[] }) => body.items.map((n) => n.name);

  it('lists a folder with folders first, sorted by name', async () => {
    expect(names(await list())).toEqual(['Documents', '100%_done.txt', 'backup.zip', 'report-draft.docx']);
  });

  it('sorts by size descending', async () => {
    expect(names(await list({ sort: 'size', order: 'desc' }))).toEqual([
      'Documents',
      'backup.zip',
      'report-draft.docx',
      '100%_done.txt',
    ]);
  });

  it('searches the whole tree case-insensitively with locations', async () => {
    const res = await list({ q: 'REPORT', recursive: true });
    expect(names(res)).toEqual(['Quarterly Report.pdf', 'report-draft.docx']);
    expect(res.items[0].path.map((p: { name: string }) => p.name)).toEqual(['Documents']);
    expect(res.items[1].path).toEqual([]);
  });

  it('searches within a subtree only', async () => {
    const docs = (await list()).items[0];
    expect(names(await list({ q: 'e', recursive: true, parentId: docs.id, type: 'file' }))).toEqual([
      'beach.jpg',
      'notes.txt',
      'Quarterly Report.pdf',
    ]);
  });

  it('treats LIKE wildcards literally', async () => {
    expect(names(await list({ q: '%', recursive: true }))).toEqual(['100%_done.txt']);
    expect(names(await list({ q: '_', recursive: true }))).toEqual(['100%_done.txt']);
  });

  it('filters by category, size and type', async () => {
    expect(names(await list({ recursive: true, category: 'image' }))).toEqual(['beach.jpg']);
    expect(names(await list({ recursive: true, category: 'archive' }))).toEqual(['backup.zip']);
    expect(names(await list({ recursive: true, category: 'document' }))).toEqual([
      '100%_done.txt',
      'notes.txt',
      'Quarterly Report.pdf',
      'report-draft.docx',
    ]);
    expect(names(await list({ recursive: true, minSize: 1000, maxSize: 6000 }))).toEqual([
      'beach.jpg',
      'Quarterly Report.pdf',
    ]);
    expect(names(await list({ recursive: true, type: 'folder' }))).toEqual(['Documents', 'Photos']);
  });

  it('filters by modification date', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    expect((await list({ recursive: true, modifiedAfter: future })).total).toBe(0);
    expect((await list({ recursive: true, modifiedBefore: future })).total).toBe(8);
  });

  it('paginates with a stable total', async () => {
    const page1 = await list({ recursive: true, limit: 3, offset: 0 });
    const page2 = await list({ recursive: true, limit: 3, offset: 3 });
    const page3 = await list({ recursive: true, limit: 3, offset: 6 });
    expect(page1.total).toBe(8);
    const all = [...names(page1), ...names(page2), ...names(page3)];
    expect(new Set(all).size).toBe(8);
  });

  it('validates query parameters', async () => {
    await ctx.api.get('/api/nodes').query({ sort: 'evil; DROP TABLE nodes' }).expect(400);
    await ctx.api.get('/api/nodes').query({ limit: 0 }).expect(400);
    await ctx.api.get('/api/nodes').query({ modifiedAfter: 'not-a-date' }).expect(400);
    await ctx.api.get('/api/nodes').query({ parentId: 'nope' }).expect(400);
  });
});

describe('api conventions', () => {
  it('returns a uniform error envelope with request id', async () => {
    const res = await ctx.api.get('/api/nodes/00000000-0000-4000-8000-000000000000').set('X-Request-Id', 'abc-123').expect(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Item not found', requestId: 'abc-123' } });
    expect(res.headers['x-request-id']).toBe('abc-123');
  });

  it('reports health', async () => {
    await ctx.api.get('/api/health').expect(200, { status: 'ok' });
  });

  it('survives a restart with an interrupted completion', async () => {
    const { body: s } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.space, fileName: 'a', size: 4 }).expect(201);
    ctx.services.db.prepare(`UPDATE upload_sessions SET status = 'completing'`).run();
    expect(ctx.services.uploads.recoverInterrupted()).toBe(1);
    expect((await ctx.api.get(`/api/uploads/${s.id}`)).body.status).toBe('pending');
  });
});
