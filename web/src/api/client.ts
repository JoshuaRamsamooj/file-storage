import { NetworkError, toApiError } from './errors';
import type {
  CreateUploadInput,
  FsNode,
  ListParams,
  ListResult,
  PathSegment,
  UploadSession,
  User,
} from './types';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Thin typed wrapper over the REST API. */
export class ApiClient {
  /** Called when a request is rejected because the session is missing or expired. */
  onUnauthorized: (() => void) | undefined;

  constructor(
    readonly baseUrl = '/api',
    // Wrapped (not stored bare) so window.fetch is never invoked with the wrong `this`.
    readonly fetch: FetchFn = (input, init) => globalThis.fetch(input, init),
  ) {}

  /** Lets transports report a 401 they received outside request(). */
  notifyUnauthorized(): void {
    this.onUnauthorized?.();
  }

  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await this.fetch(this.baseUrl + path, {
        method,
        signal,
        credentials: 'include',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new NetworkError((err as Error)?.message);
    }
    if (!res.ok) {
      const err = await toApiError(res);
      // Failed sign-ins are 401s too, but they don't mean "session expired".
      if (res.status === 401 && !path.startsWith('/auth/')) this.notifyUnauthorized();
      throw err;
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  me(signal?: AbortSignal): Promise<{ user: User }> {
    return this.request('GET', '/auth/me', undefined, signal);
  }

  signUp(input: { name: string; email: string; password: string }): Promise<{ user: User }> {
    return this.request('POST', '/auth/signup', input);
  }

  signIn(input: { email: string; password: string }): Promise<{ user: User }> {
    return this.request('POST', '/auth/signin', input);
  }

  signOut(): Promise<void> {
    return this.request('POST', '/auth/signout');
  }

  list(params: ListParams, signal?: AbortSignal): Promise<ListResult> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, String(v));
    }
    if (params.parentId === null) qs.set('parentId', 'root');
    return this.request('GET', `/nodes?${qs}`, undefined, signal);
  }

  get(id: string, signal?: AbortSignal): Promise<{ node: FsNode; path: PathSegment[] }> {
    return this.request('GET', `/nodes/${id}`, undefined, signal);
  }

  createFolder(parentId: string | null, name: string): Promise<FsNode> {
    return this.request('POST', '/folders', { parentId, name });
  }

  ensurePath(parentId: string | null, path: string[]): Promise<FsNode> {
    return this.request('POST', '/folders/ensure-path', { parentId, path });
  }

  rename(id: string, name: string): Promise<FsNode> {
    return this.request('PATCH', `/nodes/${id}`, { name });
  }

  move(ids: string[], targetParentId: string | null): Promise<{ items: FsNode[] }> {
    return this.request('POST', '/nodes/move', { ids, targetParentId });
  }

  remove(ids: string[]): Promise<{ deleted: number }> {
    return this.request('POST', '/nodes/delete', { ids });
  }

  downloadUrl(id: string): string {
    return `${this.baseUrl}/files/${id}/content`;
  }

  /** URL that displays the file in the browser when its type allows it (the server decides). */
  inlineUrl(id: string): string {
    return `${this.baseUrl}/files/${id}/content?disposition=inline`;
  }

  /** Reads up to `maxBytes` from the start of a file (Range request). */
  async readHead(id: string, size: number, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    const truncated = size > maxBytes;
    let res: Response;
    try {
      res = await this.fetch(this.downloadUrl(id), {
        signal,
        credentials: 'include',
        headers: truncated ? { Range: `bytes=0-${maxBytes - 1}` } : undefined,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new NetworkError((err as Error)?.message);
    }
    if (!res.ok) {
      if (res.status === 401) this.notifyUnauthorized();
      throw await toApiError(res);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    // A server that ignored the Range header sent everything: trim locally.
    return { bytes: bytes.length > maxBytes ? bytes.subarray(0, maxBytes) : bytes, truncated };
  }

  createUpload(input: CreateUploadInput): Promise<UploadSession> {
    return this.request('POST', '/uploads', input);
  }

  getUpload(id: string): Promise<UploadSession> {
    return this.request('GET', `/uploads/${id}`);
  }

  completeUpload(id: string): Promise<FsNode> {
    return this.request('POST', `/uploads/${id}/complete`, {});
  }

  abortUpload(id: string): Promise<void> {
    return this.request('DELETE', `/uploads/${id}`);
  }
}

export const api = new ApiClient(import.meta.env?.VITE_API_BASE ?? '/api');
