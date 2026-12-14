import { ApiError, NetworkError, errorMessage, isAbortError } from '../api/errors';
import type { FsNode, UploadSession } from '../api/types';
import { MemoryResumeStore, type ResumeRecord, type ResumeStore } from './resumeStore';
import type { UploadTransport } from './transport';

export type UploadStatus =
  | 'queued'
  | 'preparing'
  | 'uploading'
  | 'retrying'
  | 'offline'
  | 'paused'
  | 'completing'
  | 'done'
  | 'error'
  | 'canceled';

const ACTIVE_STATUSES: ReadonlySet<UploadStatus> = new Set(['preparing', 'uploading', 'retrying', 'offline', 'completing']);
const TERMINAL_STATUSES: ReadonlySet<UploadStatus> = new Set(['done', 'canceled']);

/** Immutable snapshot of one upload, for rendering. */
export interface UploadItem {
  readonly id: string;
  readonly fileName: string;
  readonly size: number;
  /** Destination space. */
  readonly spaceId: string;
  /** Destination folder chosen by the user (null = top level of the space). */
  readonly parentId: string | null;
  /** Sub-folders to create beneath `parentId` (from folder uploads). */
  readonly relativeDir: readonly string[];
  readonly status: UploadStatus;
  readonly bytesUploaded: number;
  /** Smoothed throughput in bytes/second. */
  readonly speed: number;
  /** True if this upload continued a session started earlier (e.g. before a reload). */
  readonly resumed: boolean;
  /** Retries performed so far for the current run. */
  readonly retries: number;
  readonly error?: string;
  readonly result?: FsNode;
}

export interface FileSource {
  file: Blob & { name: string; lastModified?: number };
  spaceId: string;
  parentId: string | null;
  relativeDir?: string[];
}

export interface NetworkMonitor {
  isOnline(): boolean;
  /** Subscribes to connectivity changes; returns an unsubscribe function. */
  subscribe(cb: (online: boolean) => void): () => void;
}

export interface UploadManagerOptions {
  transport: UploadTransport;
  resumeStore?: ResumeStore;
  /** Resolves (creating if needed) the folder for `path` under `parentId` in `spaceId`. Required for folder uploads. */
  ensureFolder?: (target: { spaceId: string; parentId: string | null }, path: string[]) => Promise<string>;
  /** Files uploaded in parallel. */
  concurrentFiles?: number;
  /** Chunks of one file uploaded in parallel. */
  concurrentChunks?: number;
  /** Consecutive failures tolerated per operation (while online) before the upload errors out. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** A chunk with no progress for this long is aborted and retried. */
  stallTimeoutMs?: number;
  /** Preferred chunk size; the server has the final say. */
  chunkSize?: number;
  /** Send a SHA-256 per chunk so the server can detect corruption in transit. */
  hashChunks?: boolean;
  network?: NetworkMonitor;
  /** Minimum interval between progress notifications. */
  notifyIntervalMs?: number;
}

/** The server no longer knows the session (expired, aborted, destination deleted). */
class SessionLostError extends Error {
  constructor() {
    super('Upload session was lost');
  }
}
/** Server says chunks are missing at completion; re-sync and upload them. */
class ResyncNeededError extends Error {}

interface Entry {
  item: Mutable<UploadItem>;
  file: FileSource['file'];
  fingerprint: string;
  uploadId?: string;
  resolvedParentId?: string | null;
  controller?: AbortController;
  runToken?: object;
  confirmed: Set<number>;
  confirmedBytes: number;
  inflight: Map<number, number>;
  retryWaiters: number;
  sample?: { time: number; bytes: number };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const browserNetwork: NetworkMonitor = {
  isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  subscribe(cb) {
    if (typeof window === 'undefined') return () => {};
    const on = () => cb(true);
    const off = () => cb(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  },
};

let localSeq = 0;

/**
 * Client-side engine for resumable chunked uploads. Framework-agnostic: UI
 * code subscribes to snapshots.
 *
 * Robustness strategy:
 *  - Files are split into chunks that are sent in parallel and individually
 *    retried with exponential backoff + jitter.
 *  - Going offline pauses work without consuming retries; coming back online
 *    resumes immediately.
 *  - Stalled connections (no progress) are detected and retried.
 *  - Before (re)starting, the server is asked which chunks it already has, so
 *    nothing is re-sent after a pause, a crash or a page reload.
 *  - Session ids are persisted by file fingerprint; re-adding the same file
 *    after a reload continues where it left off.
 *  - Every server operation is idempotent, so lost responses are harmless.
 */
export class UploadManager {
  private readonly entries = new Map<string, Entry>();
  private readonly order: string[] = [];
  private readonly queue: string[] = [];
  private readonly active = new Set<string>();
  private readonly listeners = new Set<(items: readonly UploadItem[]) => void>();
  private readonly uploadedListeners = new Set<(file: FsNode, item: UploadItem) => void>();
  private readonly onlineWaiters = new Set<() => void>();
  private readonly folderCache = new Map<string, Promise<string>>();
  private snapshot: readonly UploadItem[] = [];
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private readonly unsubscribeNetwork: () => void;

  private readonly transport: UploadTransport;
  private readonly store: ResumeStore;
  private readonly network: NetworkMonitor;
  private readonly opts: Required<
    Pick<
      UploadManagerOptions,
      | 'concurrentFiles'
      | 'concurrentChunks'
      | 'maxRetries'
      | 'retryBaseDelayMs'
      | 'retryMaxDelayMs'
      | 'stallTimeoutMs'
      | 'hashChunks'
      | 'notifyIntervalMs'
    >
  > & { chunkSize?: number; ensureFolder?: UploadManagerOptions['ensureFolder'] };

  constructor(options: UploadManagerOptions) {
    this.transport = options.transport;
    this.store = options.resumeStore ?? new MemoryResumeStore();
    this.network = options.network ?? browserNetwork;
    this.opts = {
      concurrentFiles: options.concurrentFiles ?? 3,
      concurrentChunks: options.concurrentChunks ?? 4,
      maxRetries: options.maxRetries ?? 8,
      retryBaseDelayMs: options.retryBaseDelayMs ?? 1000,
      retryMaxDelayMs: options.retryMaxDelayMs ?? 30_000,
      stallTimeoutMs: options.stallTimeoutMs ?? 60_000,
      hashChunks: (options.hashChunks ?? true) && typeof crypto !== 'undefined' && !!crypto.subtle,
      notifyIntervalMs: options.notifyIntervalMs ?? 100,
      chunkSize: options.chunkSize,
      ensureFolder: options.ensureFolder,
    };
    this.unsubscribeNetwork = this.network.subscribe((online) => {
      if (!online) return;
      for (const wake of [...this.onlineWaiters]) wake();
    });
  }

  // ---------------------------------------------------------------- public API

  subscribe(listener: (items: readonly UploadItem[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called once per successfully uploaded file. */
  onUploaded(listener: (file: FsNode, item: UploadItem) => void): () => void {
    this.uploadedListeners.add(listener);
    return () => this.uploadedListeners.delete(listener);
  }

  getSnapshot = (): readonly UploadItem[] => this.snapshot;

  /** Queues files for upload. Returns the local upload ids. */
  add(sources: FileSource[]): string[] {
    const ids: string[] = [];
    for (const src of sources) {
      const relativeDir = src.relativeDir ?? [];
      const fingerprint = [
        src.spaceId,
        src.parentId ?? 'root',
        ...relativeDir,
        src.file.name,
        src.file.size,
        src.file.lastModified ?? 0,
      ].join('\u0000');
      // The same file is already in flight: don't race two uploads of it.
      const existing = [...this.entries.values()].find(
        (e) => e.fingerprint === fingerprint && !TERMINAL_STATUSES.has(e.item.status),
      );
      if (existing) {
        if (existing.item.status === 'paused' || existing.item.status === 'error') this.resume(existing.item.id);
        ids.push(existing.item.id);
        continue;
      }
      const id = `u${++localSeq}-${Date.now().toString(36)}`;
      this.entries.set(id, {
        item: {
          id,
          fileName: src.file.name,
          size: src.file.size,
          spaceId: src.spaceId,
          parentId: src.parentId,
          relativeDir,
          status: 'queued',
          bytesUploaded: 0,
          speed: 0,
          resumed: false,
          retries: 0,
        },
        file: src.file,
        fingerprint,
        confirmed: new Set(),
        confirmedBytes: 0,
        inflight: new Map(),
        retryWaiters: 0,
      });
      this.order.push(id);
      this.queue.push(id);
      ids.push(id);
    }
    this.notify(true);
    this.pump();
    return ids;
  }

  pause(id: string): void {
    const e = this.entries.get(id);
    if (!e || !(ACTIVE_STATUSES.has(e.item.status) || e.item.status === 'queued')) return;
    this.dequeue(id);
    e.controller?.abort();
    this.update(e, { status: 'paused', speed: 0 });
  }

  resume(id: string): void {
    const e = this.entries.get(id);
    if (!e || (e.item.status !== 'paused' && e.item.status !== 'error')) return;
    this.update(e, { status: 'queued', error: undefined });
    if (!this.queue.includes(id)) this.queue.push(id);
    this.pump();
  }

  /** Alias of resume for failed uploads: continues from what the server already has. */
  retry(id: string): void {
    this.resume(id);
  }

  cancel(id: string): void {
    const e = this.entries.get(id);
    if (!e || TERMINAL_STATUSES.has(e.item.status)) return;
    this.dequeue(id);
    e.controller?.abort();
    this.update(e, { status: 'canceled', speed: 0 });
    this.forgetSession(e, true);
  }

  pauseAll(): void {
    for (const id of this.order) this.pause(id);
  }

  resumeAll(): void {
    for (const id of this.order) {
      const s = this.entries.get(id)!.item.status;
      if (s === 'paused' || s === 'error') this.resume(id);
    }
  }

  /** Removes finished (done/canceled) uploads from the list. */
  clearFinished(): void {
    for (const id of [...this.order]) {
      if (TERMINAL_STATUSES.has(this.entries.get(id)!.item.status)) {
        this.entries.delete(id);
        this.order.splice(this.order.indexOf(id), 1);
      }
    }
    this.notify(true);
  }

  /** Sessions persisted from earlier page loads that are not part of this session's list. */
  interrupted(): (ResumeRecord & { fingerprint: string })[] {
    const live = new Set([...this.entries.values()].map((e) => e.fingerprint));
    return this.store
      .entries()
      // Records saved before spaces existed cannot be resumed reliably; they expire on their own.
      .filter(([fp, rec]) => !live.has(fp) && !!rec.spaceId)
      .map(([fingerprint, rec]) => ({ ...rec, fingerprint }));
  }

  /** Discards an interrupted upload from a previous page load. */
  async discardInterrupted(fingerprint: string): Promise<void> {
    const rec = this.store.get(fingerprint);
    this.store.delete(fingerprint);
    if (rec) await this.transport.abort(rec.uploadId).catch(() => {});
    this.notify(true);
  }

  /** Stops all work permanently (e.g. on sign-out). Server-side sessions are left intact for resuming. */
  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    this.unsubscribeNetwork();
    for (const e of this.entries.values()) e.controller?.abort();
    clearTimeout(this.notifyTimer);
  }

  // ---------------------------------------------------------------- scheduling

  private pump(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.queue.length && this.active.size < this.opts.concurrentFiles; ) {
      const id = this.queue[i]!;
      const e = this.entries.get(id);
      if (!e || e.item.status !== 'queued') {
        this.queue.splice(i, 1);
        continue;
      }
      // Resumed before its previous (paused) run finished unwinding: leave it
      // queued; the old run's cleanup calls pump() again.
      if (this.active.has(id)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      void this.run(e);
    }
  }

  private dequeue(id: string): void {
    const i = this.queue.indexOf(id);
    if (i >= 0) this.queue.splice(i, 1);
  }

  private async run(e: Entry): Promise<void> {
    const id = e.item.id;
    const token = {};
    e.runToken = token;
    this.active.add(id);
    const controller = new AbortController();
    e.controller = controller;
    const signal = controller.signal;
    this.update(e, { status: 'preparing', error: undefined, retries: 0 });

    try {
      if (e.resolvedParentId === undefined) {
        e.resolvedParentId = e.item.relativeDir.length
          ? await this.withRetry(e, signal, () =>
              this.ensureFolder({ spaceId: e.item.spaceId, parentId: e.item.parentId }, [...e.item.relativeDir]),
            )
          : e.item.parentId;
      }
      let sessionRestarts = 0;
      let resyncs = 0;
      for (;;) {
        try {
          const session = await this.openSession(e, signal);
          signal.throwIfAborted();
          if (session.status === 'completed' && session.file) {
            this.finish(e, session.file);
            return;
          }
          await this.uploadChunks(e, session, signal);
          this.update(e, { status: 'completing', speed: 0 });
          this.finish(e, await this.completeSession(e, signal));
          return;
        } catch (err) {
          if (err instanceof SessionLostError && sessionRestarts++ < 3) {
            this.forgetSession(e, false);
            continue;
          }
          if (err instanceof ResyncNeededError && resyncs++ < 5) continue;
          throw err;
        }
      }
    } catch (err) {
      if (signal.aborted) return; // paused or canceled: status already set
      this.update(e, {
        status: 'error',
        speed: 0,
        error: err instanceof SessionLostError ? 'The upload could not be resumed on the server' : errorMessage(err),
      });
    } finally {
      if (e.runToken === token) {
        this.active.delete(id);
        e.inflight.clear();
      }
      this.pump();
    }
  }

  private ensureFolder(target: { spaceId: string; parentId: string | null }, path: string[]): Promise<string> {
    if (!this.opts.ensureFolder) throw new Error('Folder uploads are not supported (no ensureFolder configured)');
    const key = [target.spaceId, target.parentId ?? 'root', ...path].join('\u0000');
    let p = this.folderCache.get(key);
    if (!p) {
      p = this.opts.ensureFolder(target, path);
      this.folderCache.set(key, p);
      p.catch(() => this.folderCache.delete(key));
    }
    return p;
  }

  // ---------------------------------------------------------------- protocol

  private async openSession(e: Entry, signal: AbortSignal): Promise<UploadSession> {
    const knownId = e.uploadId ?? this.store.get(e.fingerprint)?.uploadId;
    if (knownId) {
      try {
        const s = await this.withRetry(e, signal, () => this.transport.getSession(knownId));
        if (s.size === e.file.size) {
          e.uploadId = s.id;
          this.syncFromServer(e, s);
          if (s.bytesReceived > 0) this.update(e, { resumed: true });
          return s;
        }
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
      this.forgetSession(e, false);
    }
    const s = await this.withRetry(e, signal, () =>
      this.transport.createSession({
        // The server derives the space from the folder (which may have moved
        // to another space); the space is only needed for top-level uploads.
        spaceId: e.resolvedParentId ? undefined : e.item.spaceId,
        parentId: e.resolvedParentId ?? null,
        fileName: e.file.name,
        size: e.file.size,
        mimeType: e.file.type || undefined,
        chunkSize: this.opts.chunkSize,
      }),
    );
    e.uploadId = s.id;
    this.store.set(e.fingerprint, {
      uploadId: s.id,
      fileName: e.file.name,
      size: e.file.size,
      spaceId: e.item.spaceId,
      parentId: e.item.parentId,
      relativeDir: [...e.item.relativeDir],
      savedAt: Date.now(),
    });
    this.syncFromServer(e, s);
    return s;
  }

  private syncFromServer(e: Entry, s: UploadSession): void {
    e.confirmed = new Set(s.receivedChunks);
    e.confirmedBytes = s.bytesReceived;
    e.inflight.clear();
    e.sample = undefined;
    this.update(e, { bytesUploaded: s.bytesReceived });
  }

  private async uploadChunks(e: Entry, s: UploadSession, signal: AbortSignal): Promise<void> {
    const pending: number[] = [];
    for (let i = 0; i < s.totalChunks; i++) if (!e.confirmed.has(i)) pending.push(i);
    if (pending.length === 0) return;
    this.update(e, { status: 'uploading' });

    // A failure in one worker stops the others before the error propagates.
    const batch = new AbortController();
    const batchSignal = AbortSignal.any([signal, batch.signal]);
    let next = 0;
    let firstError: unknown;
    const worker = async () => {
      while (next < pending.length && !batchSignal.aborted) {
        const index = pending[next++]!;
        try {
          await this.uploadChunk(e, s, index, batchSignal);
        } catch (err) {
          if (firstError === undefined) firstError = err;
          batch.abort();
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.opts.concurrentChunks, pending.length) }, worker));
    // Workers also stop quietly when paused/canceled; never report that as success.
    signal.throwIfAborted();
    if (firstError !== undefined) throw firstError;
  }

  private async uploadChunk(e: Entry, s: UploadSession, index: number, signal: AbortSignal): Promise<void> {
    const start = index * s.chunkSize;
    const end = Math.min(s.size, start + s.chunkSize);
    const blob = e.file.slice(start, end);
    const sha256 = this.opts.hashChunks ? await sha256Hex(blob) : undefined;
    const uploadId = s.id;

    await this.withRetry(e, signal, async (attemptSignal) => {
      const stall = new AbortController();
      const linked = AbortSignal.any([attemptSignal, stall.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), this.opts.stallTimeoutMs);
      };
      arm();
      e.inflight.set(index, 0);
      this.refreshUploadStatus(e);
      try {
        await this.transport.putChunk(
          uploadId,
          index,
          blob,
          sha256,
          (loaded) => {
            arm();
            e.inflight.set(index, loaded);
            this.progress(e);
          },
          linked,
        );
      } catch (err) {
        if (stall.signal.aborted && !attemptSignal.aborted) throw new NetworkError('Upload stalled');
        if (err instanceof ApiError && err.status === 404) throw new SessionLostError();
        if (err instanceof ApiError && err.code === 'UPLOAD_COMPLETED') return; // finished elsewhere; complete() is idempotent
        throw err;
      } finally {
        clearTimeout(timer);
        e.inflight.delete(index);
      }
    });

    if (!e.confirmed.has(index)) {
      e.confirmed.add(index);
      e.confirmedBytes += end - start;
    }
    this.progress(e);
  }

  private async completeSession(e: Entry, signal: AbortSignal): Promise<FsNode> {
    try {
      return await this.withRetry(e, signal, () => this.transport.complete(e.uploadId!));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw new SessionLostError();
      if (err instanceof ApiError && err.code === 'UPLOAD_INCOMPLETE') throw new ResyncNeededError();
      throw err;
    }
  }

  private finish(e: Entry, file: FsNode): void {
    this.store.delete(e.fingerprint);
    this.update(e, { status: 'done', bytesUploaded: e.item.size, speed: 0, result: file, error: undefined });
    const snapshot = { ...e.item };
    for (const l of this.uploadedListeners) l(file, snapshot);
  }

  private forgetSession(e: Entry, abortOnServer: boolean): void {
    const uploadId = e.uploadId;
    e.uploadId = undefined;
    e.confirmed = new Set();
    e.confirmedBytes = 0;
    this.store.delete(e.fingerprint);
    if (abortOnServer && uploadId) void this.transport.abort(uploadId).catch(() => {});
  }

  // ---------------------------------------------------------------- retry

  private isRetryable(err: unknown): boolean {
    if (err instanceof NetworkError) return true;
    if (err instanceof ApiError) {
      if (err.status >= 500 || err.status === 408 || err.status === 429) return true;
      // Corruption in transit or a truncated body: sending again is the fix.
      return ['CHECKSUM_MISMATCH', 'CHUNK_SIZE_MISMATCH', 'UPLOAD_COMPLETING'].includes(err.code);
    }
    return false;
  }

  /**
   * Runs `op` until it succeeds, retrying transient failures with exponential
   * backoff and jitter. While offline it waits for connectivity without
   * consuming attempts.
   */
  private async withRetry<T>(e: Entry, signal: AbortSignal, op: (signal: AbortSignal) => Promise<T>): Promise<T> {
    let attempt = 0;
    for (;;) {
      signal.throwIfAborted();
      if (!this.network.isOnline()) {
        await this.waitForOnline(e, signal);
        continue;
      }
      try {
        return await op(signal);
      } catch (err) {
        if (signal.aborted || (isAbortError(err) && !(err instanceof NetworkError))) throw err;
        if (!this.isRetryable(err)) throw err;
        if (!this.network.isOnline()) continue; // the failure was the connection dropping
        // Server-side finalization of a huge file can take a while; poll without giving up.
        const polling = err instanceof ApiError && err.code === 'UPLOAD_COMPLETING';
        if (!polling && ++attempt > this.opts.maxRetries) throw err;
        const base = polling ? 2000 : Math.min(this.opts.retryMaxDelayMs, this.opts.retryBaseDelayMs * 2 ** (attempt - 1));
        const delay = base * (0.5 + Math.random() * 0.5);
        this.update(e, { retries: e.item.retries + 1 });
        e.retryWaiters++;
        this.refreshUploadStatus(e);
        try {
          await this.sleep(delay, signal);
        } finally {
          e.retryWaiters--;
          this.refreshUploadStatus(e);
        }
      }
    }
  }

  /** Sleeps, but wakes early if the network comes back. */
  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.onlineWaiters.delete(done);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        clearTimeout(timer);
        this.onlineWaiters.delete(done);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(done, ms);
      this.onlineWaiters.add(done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async waitForOnline(e: Entry, signal: AbortSignal): Promise<void> {
    const prev = e.item.status;
    if (prev !== 'completing') this.update(e, { status: 'offline', speed: 0 });
    // Re-check periodically too: online/offline events are not always delivered.
    while (!this.network.isOnline()) await this.sleep(5000, signal);
    if (e.item.status === 'offline') this.update(e, { status: prev === 'offline' ? 'uploading' : prev });
  }

  // ---------------------------------------------------------------- state

  private refreshUploadStatus(e: Entry): void {
    const s = e.item.status;
    if (s !== 'uploading' && s !== 'retrying') return;
    const next: UploadStatus = e.inflight.size === 0 && e.retryWaiters > 0 ? 'retrying' : 'uploading';
    if (next === s) return;
    if (next === 'retrying') e.sample = undefined; // restart throughput measurement after the outage
    this.update(e, next === 'retrying' ? { status: next, speed: 0 } : { status: next });
  }

  private progress(e: Entry): void {
    let bytes = e.confirmedBytes;
    for (const v of e.inflight.values()) bytes += v;
    bytes = Math.min(bytes, e.item.size);
    const now = Date.now();
    let speed = e.item.speed;
    if (!e.sample) {
      e.sample = { time: now, bytes };
    } else if (now - e.sample.time >= 500) {
      const rate = (Math.max(0, bytes - e.sample.bytes) * 1000) / (now - e.sample.time);
      speed = speed ? speed * 0.7 + rate * 0.3 : rate;
      e.sample = { time: now, bytes };
    }
    e.item.bytesUploaded = bytes;
    e.item.speed = speed;
    this.notify(false);
  }

  private update(e: Entry, patch: Partial<Mutable<UploadItem>>): void {
    Object.assign(e.item, patch);
    this.notify(true);
  }

  private notify(immediate: boolean): void {
    if (immediate) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = undefined;
      this.flush();
      return;
    }
    if (this.notifyTimer !== undefined) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      this.flush();
    }, this.opts.notifyIntervalMs);
  }

  private flush(): void {
    this.snapshot = this.order.map((id) => ({ ...this.entries.get(id)!.item }));
    for (const l of this.listeners) l(this.snapshot);
  }
}

async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
