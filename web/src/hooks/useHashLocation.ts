import { useCallback, useEffect, useState } from 'react';

/** Current folder id kept in the URL hash (#/folder/<id>) for deep links and back/forward. */
export function useFolderLocation(): [string | null, (id: string | null) => void] {
  const read = () => {
    const m = /^#\/folder\/([0-9a-f-]{36})$/i.exec(window.location.hash);
    return m ? m[1]! : null;
  };
  const [folderId, setFolderId] = useState<string | null>(read);
  useEffect(() => {
    const onHash = () => setFolderId(read());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const navigate = useCallback((id: string | null) => {
    window.location.hash = id ? `#/folder/${id}` : '#/';
  }, []);
  return [folderId, navigate];
}
