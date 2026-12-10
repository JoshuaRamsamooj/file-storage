import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createServices, type Services } from '../src/container.js';
import { silentLogger } from '../src/logger.js';

export interface TestContext {
  app: Express;
  services: Services;
  dataDir: string;
  /** Agent signed in as a freshly created user (cookies persist across requests). */
  api: ReturnType<typeof request.agent>;
  /** Unauthenticated client. */
  anon: ReturnType<typeof request>;
  cleanup(): Promise<void>;
}

export async function setup(overrides: Partial<Config> = {}): Promise<TestContext> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fss-test-'));
  const config: Config = {
    ...loadConfig({}),
    dataDir,
    minChunkSize: 4,
    defaultChunkSize: 1024,
    maxChunkSize: 1024 * 1024,
    ...overrides,
  };
  const services = await createServices(config, silentLogger);
  const app = createApp(services);
  const api = await signedInAgent(app, 'owner@example.com');
  return {
    app,
    services,
    dataDir,
    api,
    anon: request(app),
    async cleanup() {
      services.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** Creates an account and returns an agent holding its session cookie. */
export async function signedInAgent(app: Express, email: string, password = 'correct horse battery') {
  const agent = request.agent(app);
  await agent.post('/api/auth/signup').send({ name: email.split('@')[0], email, password }).expect(201);
  return agent;
}

export const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

export function randomBytes(n: number, seed = 1): Buffer {
  const buf = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}

/** Uploads `data` through the full chunked protocol and returns the created file. */
export async function uploadFile(
  ctx: TestContext,
  fileName: string,
  data: Buffer,
  opts: { parentId?: string | null; chunkSize?: number; onConflict?: string } = {},
) {
  const created = await ctx.api
    .post('/api/uploads')
    .send({ parentId: opts.parentId ?? null, fileName, size: data.length, chunkSize: opts.chunkSize, onConflict: opts.onConflict })
    .expect(201);
  const { id, chunkSize, totalChunks } = created.body;
  for (let i = 0; i < totalChunks; i++) {
    const chunk = data.subarray(i * chunkSize, (i + 1) * chunkSize);
    await ctx.api
      .put(`/api/uploads/${id}/chunks/${i}`)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Chunk-Sha256', sha256(chunk))
      .send(chunk)
      .expect(200);
  }
  const done = await ctx.api.post(`/api/uploads/${id}/complete`).send({}).expect(200);
  return done.body;
}

/** supertest helper that buffers binary responses. */
export function binary(res: request.Response, cb: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}
