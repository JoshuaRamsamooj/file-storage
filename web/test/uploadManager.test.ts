/**
 * End-to-end tests of the resumable upload engine against the real server,
 * with a transport that injects network failures.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server/src/app';
import { loadConfig } from '../../server/src/config';
import { createServices, type Services } from '../../server/src/container';
import { silentLogger } from '../../server/src/logger';
import { ApiClient, type FetchFn } from '../src/api/client';
import { NetworkError } from '../src/api/errors';
import type { FsNode } from '../src/api/types';
import { MemoryResumeStore } from '../src/upload/resumeStore';
import { FetchTransport, type UploadTransport } from '../src/upload/transport';
import { UploadManager, type NetworkMonitor, type UploadItem } from '../src/upload/UploadManager';

let services: Services;
let server: Server;
let dataDir: string;
let api: ApiClient;
let authedFetch: FetchFn;
/** The test user's personal space. */
let spaceId: string;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fss-web-test-'));
  services = await createServices(
    { ...loadConfig({}), dataDir, minChunkSize: 1024, defaultChunkSize: 4096, maxChunkSize: 1 << 20 },
    silentLogger,
  );
  server = createApp(services).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  // Node's fetch has no cookie jar: sign up, then attach the session cookie to every request.
  const res = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ organizationName: 'Uploads Inc', name: 'Uploader', email: 'uploader@example.com', password: 'password123' }),
  });
  expect(res.status).toBe(201);
  const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!;
  authedFetch = (input, init = {}) =>
    fetch(input, { ...init, headers: { ...(init.headers as Record<string, string>), cookie } });
  api = new ApiClient(base, authedFetch);
  spaceId = (await api.spaces()).items.find((s) => s.kind === 'personal')!.id;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  services.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

function randomFile(size: number, name = 'file.bin', seed = 7): File {
  const buf = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return new File([buf], name, { lastModified: 1_700_000_000_000 });
}

async function download(id: string): Promise<Uint8Array> {
  const res = await authedFetch(api.downloadUrl(id));
  return new Uint8Array(await res.arrayBuffer());
}

function waitFor(manager: UploadManager, pred: (items: readonly UploadItem[]) => boolean, ms = 20000) {
  return new Promise<readonly UploadItem[]>((resolve, reject) => {
    const check = (items: readonly UploadItem[]) => {
      if (pred(items)) {
        clearTimeout(timer);
        unsub();
        resolve(items);
      }
    };
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`timed out; state: ${JSON.stringify(manager.getSnapshot().map((i) => [i.status, i.error]))}`));
    }, ms);
    const unsub = manager.subscribe(check);
    check(manager.getSnapshot());
  });
}

/** Wraps a transport and fails a fraction of calls, before or after the server processed them. */
class FlakyTransport implements UploadTransport {
  calls = { create: 0, chunks: 0, failures: 0 };
  constructor(
    private readonly inner: UploadTransport,
    private readonly failureRate: number,
    private rng = mulberry32(42),
  ) {}
  private maybeFail(when: 'before' | 'after') {
    if (this.rng() < this.failureRate / 2) {
      this.calls.failures++;
      throw new NetworkError(`injected failure ${when} request`);
    }
  }
  async createSession(input: Parameters<UploadTransport['createSession']>[0]) {
    this.calls.create++;
    this.maybeFail('before');
    const s = await this.inner.createSession(input);
    this.maybeFail('after'); // server created a session the client never heard about
    return s;
  }
  async getSession(id: string) {
    this.maybeFail('before');
    return this.inner.getSession(id);
  }
  async putChunk(...args: Parameters<UploadTransport['putChunk']>) {
    this.calls.chunks++;
    this.maybeFail('before');
    await this.inner.putChunk(...args);
    this.maybeFail('after'); // chunk stored, response lost
  }
  async complete(id: string) {
    this.maybeFail('before');
    const f = await this.inner.complete(id);
    this.maybeFail('after'); // file created, response lost: retry must be idempotent
    return f;
  }
  abort(id: string) {
    return this.inner.abort(id);
  }
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class FakeNetwork implements NetworkMonitor {
  online = true;
  private subs = new Set<(o: boolean) => void>();
  isOnline() {
    return this.online;
  }
  subscribe(cb: (o: boolean) => void) {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  set(online: boolean) {
    this.online = online;
    for (const s of this.subs) s(online);
  }
}

const fastRetry = { retryBaseDelayMs: 5, retryMaxDelayMs: 20, maxRetries: 50 };

describe('UploadManager', () => {
  it('uploads a file intact despite 30% of requests failing', async () => {
    const transport = new FlakyTransport(new FetchTransport(api), 0.3);
    const manager = new UploadManager({ transport, ...fastRetry, concurrentChunks: 4 });
    const file = randomFile(200_000);
    const uploaded: FsNode[] = [];
    manager.onUploaded((f) => uploaded.push(f));

    manager.add([{ file, spaceId, parentId: null }]);
    const [item] = await waitFor(manager, (items) => items[0]?.status === 'done' || items[0]?.status === 'error');

    expect(item!.error).toBeUndefined();
    expect(item!.status).toBe('done');
    expect(transport.calls.failures).toBeGreaterThan(5);
    expect(uploaded).toHaveLength(1);
    // Exactly one file was created even though completion responses were lost.
    const listing = await api.list({ spaceId, parentId: null });
    expect(listing.total).toBe(1);
    expect(Buffer.compare(Buffer.from(await download(uploaded[0]!.id)), Buffer.from(await file.arrayBuffer()))).toBe(0);
  });

  it('pauses and resumes without re-sending stored chunks', async () => {
    let chunksSent = 0;
    let manager!: UploadManager;
    const inner = new FetchTransport(api);
    const transport: UploadTransport = {
      createSession: (i) => inner.createSession(i),
      getSession: (id) => inner.getSession(id),
      complete: (id) => inner.complete(id),
      abort: (id) => inner.abort(id),
      async putChunk(...args) {
        await inner.putChunk(...args);
        chunksSent++;
        if (chunksSent === 10) manager.pause(manager.getSnapshot()[0]!.id);
      },
    };
    manager = new UploadManager({ transport, concurrentChunks: 1, ...fastRetry });
    const file = randomFile(100_000); // 25 chunks of 4096
    const [id] = manager.add([{ file, spaceId, parentId: null }]);

    await waitFor(manager, (items) => items[0]?.status === 'paused');
    expect(chunksSent).toBe(10);
    manager.resume(id!);
    const [item] = await waitFor(manager, (items) => items[0]?.status === 'done');
    expect(chunksSent).toBe(25);
    expect(item!.resumed).toBe(true);
  });

  it('resumes after a "page reload" using the persisted session', async () => {
    const store = new MemoryResumeStore();
    const file = randomFile(60_000);
    let sent = 0;
    const inner = new FetchTransport(api);
    const crashing: UploadTransport = {
      ...bind(inner),
      async putChunk(...args) {
        if (sent >= 6) throw new Error('tab closed'); // non-retryable: simulates the page dying
        await inner.putChunk(...args);
        sent++;
      },
    };
    const first = new UploadManager({ transport: crashing, resumeStore: store, concurrentChunks: 1, ...fastRetry });
    first.add([{ file, spaceId, parentId: null }]);
    await waitFor(first, (items) => items[0]?.status === 'error');
    first.dispose();
    expect(store.entries()).toHaveLength(1);

    // New page: a fresh manager sharing only the persisted store.
    const counting = new FlakyTransport(inner, 0);
    const second = new UploadManager({ transport: counting, resumeStore: store, ...fastRetry });
    expect(second.interrupted()).toHaveLength(1);
    second.add([{ file, spaceId, parentId: null }]);
    const [item] = await waitFor(second, (items) => items[0]?.status === 'done');
    expect(item!.resumed).toBe(true);
    expect(counting.calls.create).toBe(0); // reused the existing session
    expect(counting.calls.chunks).toBe(Math.ceil(60_000 / 4096) - 6);
    expect(store.entries()).toHaveLength(0);
    expect(Buffer.compare(Buffer.from(await download(item!.result!.id)), Buffer.from(await file.arrayBuffer()))).toBe(0);
  });

  it('waits while offline and continues when the connection returns', async () => {
    const network = new FakeNetwork();
    network.set(false);
    const manager = new UploadManager({ transport: new FetchTransport(api), network, ...fastRetry });
    manager.add([{ file: randomFile(10_000), spaceId, parentId: null }]);
    await waitFor(manager, (items) => items[0]?.status === 'offline');
    network.set(true);
    await waitFor(manager, (items) => items[0]?.status === 'done');
  });

  it('starts a new session if the old one expired on the server', async () => {
    const store = new MemoryResumeStore();
    const file = randomFile(20_000);
    const transport = new FetchTransport(api);
    const session = await transport.createSession({ spaceId, parentId: null, fileName: file.name, size: file.size });
    const fp = [spaceId, 'root', file.name, file.size, file.lastModified].join('\u0000');
    store.set(fp, { uploadId: session.id, fileName: file.name, size: file.size, spaceId, spaceId, parentId: null, relativeDir: [], savedAt: Date.now() });
    await transport.abort(session.id);

    const manager = new UploadManager({ transport, resumeStore: store, ...fastRetry });
    manager.add([{ file, spaceId, parentId: null }]);
    const [item] = await waitFor(manager, (items) => items[0]?.status === 'done');
    expect(item!.resumed).toBe(false);
  });

  it('creates folder structure for folder uploads', async () => {
    const manager = new UploadManager({
      transport: new FetchTransport(api),
      ensureFolder: async (target, p) => (await api.ensurePath(target, p)).id,
      ...fastRetry,
    });
    manager.add([
      { file: randomFile(100, 'a.txt'), spaceId, parentId: null, relativeDir: ['proj', 'src'] },
      { file: randomFile(100, 'b.txt'), spaceId, parentId: null, relativeDir: ['proj', 'src'] },
      { file: randomFile(100, 'readme.md'), spaceId, parentId: null, relativeDir: ['proj'] },
    ]);
    await waitFor(manager, (items) => items.every((i) => i.status === 'done'));
    const found = await api.list({ spaceId, parentId: null, recursive: true, sort: 'name' });
    expect(found.items.map((n) => [n.path!.map((p) => p.name).join('/'), n.name])).toEqual([
      ['', 'proj'],
      ['proj', 'src'],
      ['proj/src', 'a.txt'],
      ['proj/src', 'b.txt'],
      ['proj', 'readme.md'],
    ]);
  });

  it('cancels an upload and discards it on the server', async () => {
    let manager!: UploadManager;
    let sessionId: string | undefined;
    const inner = new FetchTransport(api);
    const transport: UploadTransport = {
      ...bind(inner),
      async createSession(i) {
        const s = await inner.createSession(i);
        sessionId = s.id;
        return s;
      },
      async putChunk(...args) {
        await inner.putChunk(...args);
        manager.cancel(manager.getSnapshot()[0]!.id);
      },
    };
    manager = new UploadManager({ transport, concurrentChunks: 1, ...fastRetry });
    manager.add([{ file: randomFile(50_000), spaceId, parentId: null }]);
    await waitFor(manager, (items) => items[0]?.status === 'canceled');
    await new Promise((r) => setTimeout(r, 50));
    await expect(api.getUpload(sessionId!)).rejects.toMatchObject({ status: 404 });
  });

  it('reports non-retryable errors', async () => {
    const manager = new UploadManager({ transport: new FetchTransport(api), ...fastRetry });
    manager.add([{ file: randomFile(10, 'bad/name'), spaceId, parentId: null }]);
    const [item] = await waitFor(manager, (items) => items[0]?.status === 'error');
    expect(item!.error).toMatch(/invalid characters/);
  });
});

function bind(t: UploadTransport): UploadTransport {
  return {
    createSession: t.createSession.bind(t),
    getSession: t.getSession.bind(t),
    putChunk: t.putChunk.bind(t),
    complete: t.complete.bind(t),
    abort: t.abort.bind(t),
  };
}

describe('authentication', () => {
  it('fails uploads with a clear error and reports the expired session', async () => {
    let unauthorized = 0;
    const anon = new ApiClient(api.baseUrl); // no session cookie
    anon.onUnauthorized = () => unauthorized++;
    const manager = new UploadManager({ transport: new FetchTransport(anon), ...fastRetry });
    manager.add([{ file: randomFile(100), spaceId, parentId: null }]);
    const [item] = await waitFor(manager, (items) => items[0]?.status === 'error');
    expect(item!.error).toBe('Sign in to continue');
    expect(unauthorized).toBe(1); // 401 is not retried
  });
});
