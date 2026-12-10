import { api } from '../api/client';
import { LocalStorageResumeStore } from './resumeStore';
import { XhrTransport } from './transport';
import { UploadManager } from './UploadManager';

let instance: { userId: string; manager: UploadManager } | undefined;

/**
 * The signed-in user's upload manager. Uploads outlive any component that
 * started them, but never outlive the session: see resetUploadManager.
 */
export function getUploadManager(userId: string): UploadManager {
  if (instance?.userId !== userId) {
    resetUploadManager();
    instance = {
      userId,
      manager: new UploadManager({
        transport: new XhrTransport(api),
        resumeStore: new LocalStorageResumeStore(userId),
        ensureFolder: async (parentId, path) => (await api.ensurePath(parentId, path)).id,
      }),
    };
  }
  return instance.manager;
}

/**
 * Stops all transfers (on sign-out). Server-side sessions are kept, so the
 * same user can resume those uploads after signing in again.
 */
export function resetUploadManager(): void {
  instance?.manager.dispose();
  instance = undefined;
}

export function hasActiveUploads(): boolean {
  return !!instance?.manager
    .getSnapshot()
    .some((i) => ['queued', 'preparing', 'uploading', 'retrying', 'offline', 'completing'].includes(i.status));
}
