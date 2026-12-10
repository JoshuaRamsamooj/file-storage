import { useSyncExternalStore } from 'react';
import type { UploadItem, UploadManager } from '../upload/UploadManager';

export function useUploads(manager: UploadManager): readonly UploadItem[] {
  return useSyncExternalStore((cb) => manager.subscribe(cb), manager.getSnapshot, manager.getSnapshot);
}
