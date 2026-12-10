import type { ApiClient } from '../api/client';
import { ApiError, NetworkError, toApiError } from '../api/errors';
import type { CreateUploadInput, FsNode, UploadSession } from '../api/types';

/** The network operations the upload engine needs. Swappable for tests or other backends. */
export interface UploadTransport {
  createSession(input: CreateUploadInput): Promise<UploadSession>;
  getSession(id: string): Promise<UploadSession>;
  /**
   * Sends one chunk. `onProgress` receives cumulative bytes sent for this chunk.
   * Must reject with an AbortError when `signal` aborts, NetworkError when no
   * response arrives, and ApiError for HTTP error responses.
   */
  putChunk(
    uploadId: string,
    index: number,
    data: Blob,
    sha256: string | undefined,
    onProgress: (loaded: number) => void,
    signal: AbortSignal,
  ): Promise<void>;
  complete(uploadId: string): Promise<FsNode>;
  abort(uploadId: string): Promise<void>;
}

abstract class ApiBackedTransport implements UploadTransport {
  constructor(protected readonly api: ApiClient) {}
  createSession(input: CreateUploadInput) {
    return this.api.createUpload(input);
  }
  getSession(id: string) {
    return this.api.getUpload(id);
  }
  complete(id: string) {
    return this.api.completeUpload(id);
  }
  abort(id: string) {
    return this.api.abortUpload(id);
  }
  abstract putChunk(
    uploadId: string,
    index: number,
    data: Blob,
    sha256: string | undefined,
    onProgress: (loaded: number) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

/** Browser transport: XMLHttpRequest is used for chunks because fetch() cannot report upload progress. */
export class XhrTransport extends ApiBackedTransport {
  putChunk(
    uploadId: string,
    index: number,
    data: Blob,
    sha256: string | undefined,
    onProgress: (loaded: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `${this.api.baseUrl}/uploads/${uploadId}/chunks/${index}`);
      xhr.withCredentials = true; // send the session cookie (also for a cross-origin API)
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      if (sha256) xhr.setRequestHeader('X-Chunk-Sha256', sha256);
      xhr.upload.onprogress = (e) => onProgress(e.loaded);
      const onAbort = () => xhr.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      const done = () => signal.removeEventListener('abort', onAbort);
      xhr.onload = () => {
        done();
        if (xhr.status >= 200 && xhr.status < 300) return resolve();
        if (xhr.status === 401) this.api.notifyUnauthorized();
        let body: { error?: { code?: string; message?: string; details?: unknown; requestId?: string } } = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          /* ignore */
        }
        reject(
          new ApiError(
            xhr.status,
            body.error?.code ?? `HTTP_${xhr.status}`,
            body.error?.message ?? (xhr.statusText || 'Upload failed'),
            body.error?.details,
            body.error?.requestId,
          ),
        );
      };
      xhr.onerror = () => {
        done();
        reject(new NetworkError('Connection lost while uploading'));
      };
      xhr.ontimeout = xhr.onerror;
      xhr.onabort = () => {
        done();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      xhr.send(data);
    });
  }
}

/** fetch-based transport (no granular progress). Works in Node and in workers. */
export class FetchTransport extends ApiBackedTransport {
  async putChunk(
    uploadId: string,
    index: number,
    data: Blob,
    sha256: string | undefined,
    onProgress: (loaded: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let res: Response;
    try {
      res = await this.api.fetch(`${this.api.baseUrl}/uploads/${uploadId}/chunks/${index}`, {
        method: 'PUT',
        credentials: 'include',
        body: data,
        signal,
        headers: { 'Content-Type': 'application/octet-stream', ...(sha256 ? { 'X-Chunk-Sha256': sha256 } : {}) },
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new NetworkError((err as Error)?.message);
    }
    if (!res.ok) {
      if (res.status === 401) this.api.notifyUnauthorized();
      throw await toApiError(res);
    }
    await res.body?.cancel();
    onProgress(data.size);
  }
}
