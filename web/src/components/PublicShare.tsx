import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { ApiError, errorMessage } from '../api/errors';
import type { ListParams, PathSegment, PublicLinkInfo, PublicNode } from '../api/types';
import { publicHash } from '../hooks/useHashLocation';
import { formatDate } from '../lib/format';
import { FileBrowser } from './browser/FileBrowser';
import { EMPTY_FILTERS, type FilterState, type SearchScope } from './browser/Filters';
import { FolderTree } from './browser/FolderTree';
import { TopBar } from './browser/TopBar';
import { useAuth } from './auth/AuthProvider';
import { Icon } from './Icon';
import { ContentSourceContext } from './viewer/ContentSource';

const NO_ACTIONS: never[] = [];

/**
 * What anyone with a public link sees, signed in or not. It is the standard
 * file browser (same layout, list, search, filters, selection and viewer as
 * the signed-in app), read-only, over the linked file or folder.
 */
export function PublicShare({ token, folderId }: { token: string; folderId: string | null }) {
  const content = useMemo(() => api.publicContent(token), [token]);
  const { state } = useAuth();
  const [info, setInfo] = useState<PublicLinkInfo | null>(null);
  const [error, setError] = useState<{ invalid: boolean; message: string } | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    setInfo(null);
    setError(null);
    api
      .publicLink(token, ctl.signal)
      .then(setInfo)
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        const invalid = err instanceof ApiError && (err.status === 404 || err.status === 400);
        setError({ invalid, message: errorMessage(err) });
      });
    return () => ctl.abort();
  }, [token]);

  return (
    <ContentSourceContext.Provider value={content}>
      {error || !info ? (
        <div className="app">
          <TopBar search={null}>
            <a className="btn btn-small" href="#/">{state.status === 'signed-in' ? 'Go to my files' : 'Sign in'}</a>
          </TopBar>
          <main className="main">
            {error ? (
              <div className="empty error">
                <Icon name="link" size={36} />
                <p>{error.invalid ? 'This link does not exist, has expired or was turned off.' : `Could not open this link: ${error.message}`}</p>
                {error.invalid && <p className="muted">Ask the person who sent it for a new one.</p>}
              </div>
            ) : (
              <div className="empty muted">Loading…</div>
            )}
          </main>
        </div>
      ) : (
        <PublicBrowser token={token} info={info} folderId={folderId ?? info.root.id} signedIn={state.status === 'signed-in'} />
      )}
    </ContentSourceContext.Provider>
  );
}

function PublicBrowser({ token, info, folderId, signedIn }: { token: string; info: PublicLinkInfo; folderId: string; signedIn: boolean }) {
  const { root } = info;
  const isFolder = root.type === 'folder';
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  /** Folders from the linked folder down to the current one. */
  const [path, setPath] = useState<PathSegment[]>([{ id: root.id, name: root.name }]);
  const [pathError, setPathError] = useState<string | null>(null);
  const go = useCallback((id: string | null) => (window.location.hash = publicHash(token, id === root.id ? null : id)), [token, root.id]);

  useEffect(() => {
    if (folderId === root.id) {
      setPath([{ id: root.id, name: root.name }]);
      return;
    }
    const ctl = new AbortController();
    api
      .publicNode(token, folderId, ctl.signal)
      .then((r) => {
        setPath(r.path);
        setPathError(null);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setPathError(errorMessage(err));
      });
    return () => ctl.abort();
  }, [token, folderId, root]);

  const load = useCallback(
    async (p: ListParams, signal?: AbortSignal) =>
      isFolder
        ? { ...(await api.publicList(token, p, signal)), permission: 'view' as const }
        : // A file link "lists" just the file, so it gets the same list, viewer and download.
          { items: [root], total: 1, permission: 'view' as const },
    [token, isFolder, root],
  );
  const loadFolders = useCallback(
    async (id: string | null, signal: AbortSignal) =>
      (await api.publicList(token, { parentId: id ?? root.id, type: 'folder', sort: 'name', limit: 1000 }, signal)).items,
    [token, root.id],
  );
  const scope: SearchScope = {
    here: { parentId: folderId },
    all: { parentId: root.id },
    allLabel: 'Everything in this link',
  };
  const currentName = path[path.length - 1]?.name ?? root.name;

  return (
    <div className="app public-page">
      <TopBar
        subtitle={`Shared by ${info.organizationName}`}
        search={
          isFolder
            ? {
                value: filters.text,
                onChange: (text) => setFilters({ ...filters, text }),
                placeholder: filters.scope === 'all' ? `Search in ${root.name}` : `Search in ${currentName}`,
              }
            : null
        }
      >
        <a className="btn btn-small" href="#/">{signedIn ? 'Go to my files' : 'Sign in'}</a>
      </TopBar>
      <div className="layout">
        <aside className="sidebar">
          <div className="link-card">
            <div className="link-card-title">
              <Icon name="globe" /> Public link
            </div>
            <p className="muted">Anyone with this link can view and download {isFolder ? 'this folder' : 'this file'}.</p>
            {info.expiresAt && <p className="muted">Available until {formatDate(info.expiresAt)}.</p>}
          </div>
          {isFolder && (
            <FolderTree
              root={{ name: root.name, icon: 'folder' }}
              loadFolders={loadFolders}
              selected={folderId === root.id ? null : folderId}
              onSelect={go}
              version={0}
              defaultExpanded
              expandIds={path.map((p) => p.id)}
            />
          )}
        </aside>
        {pathError ? (
          <main className="main">
            <div className="empty error"><p>{pathError}</p></div>
          </main>
        ) : (
          <FileBrowser<PublicNode>
            load={load}
            scope={scope}
            filters={filters}
            onFiltersChange={setFilters}
            searchable={isFolder}
            version={0}
            root={{ name: root.name, icon: 'globe', onClick: () => go(null), droppable: false }}
            path={path.slice(1)}
            onNavigate={go}
            actions={NO_ACTIONS}
            onOpenFolder={(n) => go(n.id)}
            onOpenLocation={(n) => go(n.parentId)}
            // Paths in link search results already start at the linked folder.
            locationRoot={() => null}
            emptyText="This folder is empty."
          />
        )}
      </div>
    </div>
  );
}
