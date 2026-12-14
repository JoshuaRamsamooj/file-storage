import { useCallback } from 'react';
import type { ViewerFile } from '../../api/types';
import { useToast } from '../Toasts';
import { useContentSource } from '../viewer/ContentSource';

/**
 * Downloads files with native browser downloads (streamed to disk and
 * resumable by the browser), from wherever the page gets content.
 */
export function useDownload() {
  const content = useContentSource();
  const toast = useToast();
  return useCallback(
    (items: ViewerFile[]) => {
      const files = items.filter((n) => n.type === 'file');
      if (files.length < items.length) toast('Folders cannot be downloaded yet; skipped', 'info');
      files.forEach((f, i) =>
        setTimeout(() => {
          const a = document.createElement('a');
          a.href = content.downloadUrl(f.id);
          a.download = f.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        }, i * 400),
      );
    },
    [content, toast],
  );
}
