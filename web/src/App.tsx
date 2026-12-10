import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api/client';
import { errorMessage } from './api/errors';
import type { FsNode, PathSegment, SortField } from './api/types';
import { Breadcrumbs } from './components/Breadcrumbs';
import { FileTable, type RowAction } from './components/FileTable';
import { EMPTY_FILTERS, Filters, filterParams, isFiltering, type FilterState } from './components/Filters';
import { FolderTree } from './components/FolderTree';
import { Icon } from './components/Icon';
import { ConfirmDialog, PromptDialog } from './components/Modal';
import { MoveDialog } from './components/MoveDialog';
import { useToast } from './components/Toasts';
import { UploadPanel } from './components/UploadPanel';
import { FileViewer } from './components/viewer/FileViewer';
import { useDebounced } from './hooks/useDebounced';
import { useDropTarget } from './hooks/useDropTarget';
import { useFolderLocation } from './hooks/useHashLocation';
import { filesFromInput, type PickedItems } from './lib/dnd';
import { UserMenu } from './components/auth/UserMenu';
import { useCurrentUser } from './components/auth/AuthProvider';
import { getUploadManager } from './upload';

const PAGE_SIZE = 100;

type DialogState =
  | { kind: 'new-folder' }
  | { kind: 'rename'; node: FsNode }
  | { kind: 'move'; nodes: FsNode[] }
  | { kind: 'delete'; nodes: FsNode[] }
  | null;

export function App() {
  const toast = useToast();
  const user = useCurrentUser();
  const [folderId, navigate] = useFolderLocation();
  const [path, setPath] = useState<PathSegment[]>([]);
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  const debouncedFilters = useDebounced(filters, 250);
  const [sort, setSort] = useState<SortField>('name');
  const [order, setOrder] = useState<'asc' | 'desc'>('asc');
  const [items, setItems] = useState<FsNode[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [version, setVersion] = useState(0);
  const [dialog, setDialog] = useState<DialogState>(null);
  /** Files the viewer can step through, and which one is shown. */
  const [viewer, setViewer] = useState<{ files: FsNode[]; index: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const searchMode = isFiltering(debouncedFilters);

  // ------------------------------------------------------------ uploads

  const manager = getUploadManager(user.id);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = manager.onUploaded(() => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 300);
    });
    return () => {
      unsub();
      clearTimeout(timer);
    };
  }, [manager, refresh]);

  // Warn before closing the tab mid-upload (uploads can still be resumed later).
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (manager.getSnapshot().some((i) => ['queued', 'preparing', 'uploading', 'retrying', 'offline', 'completing'].includes(i.status))) {
        e.preventDefault();
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [manager]);

  const startUploads = useCallback(
    async (picked: PickedItems | Promise<PickedItems>, targetId: string | null) => {
      try {
        const { files, emptyDirs } = await picked;
        for (const dir of emptyDirs) await api.ensurePath(targetId, dir);
        if (files.length) manager.add(files.map((f) => ({ file: f.file, parentId: targetId, relativeDir: f.relativeDir })));
        if (emptyDirs.length && !files.length) refresh();
      } catch (err) {
        toast(`Could not read dropped items: ${errorMessage(err)}`, 'error');
      }
    },
    [manager, refresh, toast],
  );

  // ------------------------------------------------------------ data loading

  useEffect(() => {
    if (!folderId) {
      setPath([]);
      return;
    }
    const ctl = new AbortController();
    api
      .get(folderId, ctl.signal)
      .then((r) => {
        if (r.node.type !== 'folder') navigate(r.node.parentId);
        else setPath(r.path);
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        toast('That folder no longer exists', 'error');
        navigate(null);
      });
    return () => ctl.abort();
  }, [folderId, version, navigate, toast]);

  const query = useMemo(
    () => ({ ...filterParams(debouncedFilters, folderId), sort, order }),
    [debouncedFilters, folderId, sort, order],
  );

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    api
      .list({ ...query, limit: PAGE_SIZE, offset: 0 }, ctl.signal)
      .then((r) => {
        setItems(r.items);
        setTotal(r.total);
        setLoadError(null);
        // Keep only selections that are still visible.
        setSelected((sel) => new Set(r.items.filter((n) => sel.has(n.id)).map((n) => n.id)));
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setLoadError(errorMessage(err));
      })
      .finally(() => !ctl.signal.aborted && setLoading(false));
    return () => ctl.abort();
  }, [query, version]);

  useEffect(() => setSelected(new Set()), [folderId]);

  const loadMore = async () => {
    try {
      const r = await api.list({ ...query, limit: PAGE_SIZE, offset: items.length });
      setItems((prev) => [...prev, ...r.items.filter((n) => !prev.some((p) => p.id === n.id))]);
      setTotal(r.total);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  // ------------------------------------------------------------ actions

  const selectedNodes = items.filter((n) => selected.has(n.id));

  const download = (nodes: FsNode[]) => {
    const files = nodes.filter((n) => n.type === 'file');
    if (files.length < nodes.length) toast('Folders cannot be downloaded yet; skipped', 'info');
    // Native browser downloads: streamed to disk, resumable by the browser.
    files.forEach((f, i) =>
      setTimeout(() => {
        const a = document.createElement('a');
        a.href = api.downloadUrl(f.id);
        a.download = f.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }, i * 400),
    );
  };

  const moveNodes = useCallback(
    async (ids: string[], targetId: string | null) => {
      if (targetId && ids.includes(targetId)) return;
      await api.move(ids, targetId);
      toast(`Moved ${ids.length} item${ids.length === 1 ? '' : 's'}`, 'success');
      setSelected(new Set());
      refresh();
    },
    [refresh, toast],
  );
  /** Drag-and-drop moves have no dialog to show errors in, so surface them as toasts. */
  const dropMove = useCallback(
    (ids: string[], targetId: string | null) => {
      moveNodes(ids, targetId).catch((err) => toast(errorMessage(err), 'error'));
    },
    [moveNodes, toast],
  );

  const onAction = (action: RowAction, node: FsNode) => {
    const targets = selected.has(node.id) && selected.size > 1 ? selectedNodes : [node];
    if (action === 'download') download(targets);
    if (action === 'rename') setDialog({ kind: 'rename', node });
    if (action === 'move') setDialog({ kind: 'move', nodes: targets });
    if (action === 'delete') setDialog({ kind: 'delete', nodes: targets });
  };

  const open = (node: FsNode) => {
    if (node.type === 'folder') {
      navigate(node.id);
      if (searchMode) setFilters((f) => ({ ...EMPTY_FILTERS, scope: f.scope }));
    } else {
      const files = items.filter((n) => n.type === 'file');
      setViewer({ files, index: Math.max(0, files.findIndex((f) => f.id === node.id)) });
    }
  };

  const onSort = (field: SortField) => {
    if (field === sort) setOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(field);
      setOrder(field === 'updatedAt' || field === 'size' ? 'desc' : 'asc');
    }
  };

  // Keyboard shortcuts for the file list.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (dialog || viewer) return;
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable]')) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNodes.length) {
        e.preventDefault();
        setDialog({ kind: 'delete', nodes: selectedNodes });
      } else if (e.key === 'F2' && selectedNodes.length === 1) {
        e.preventDefault();
        setDialog({ kind: 'rename', node: selectedNodes[0]! });
      } else if (e.key === 'Enter' && selectedNodes.length === 1) {
        open(selectedNodes[0]!);
      } else if (e.key === 'a' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setSelected(new Set(items.map((n) => n.id)));
      } else if (e.key === 'Escape') {
        setSelected(new Set());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const mainDrop = useDropTarget({ onDropFiles: (p) => startUploads(p, folderId) });
  const currentName = path.length ? path[path.length - 1]!.name : 'All files';

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <Icon name="folder" size={20} className="icon-folder" /> File Storage
        </div>
        <div className="search">
          <Icon name="search" />
          <input
            type="search"
            placeholder={filters.scope === 'all' ? 'Search all files' : `Search in ${currentName}`}
            aria-label="Search"
            value={filters.text}
            onChange={(e) => setFilters({ ...filters, text: e.target.value })}
          />
        </div>
        <UserMenu />
      </header>

      <div className="layout">
        <aside className="sidebar">
          <div className="sidebar-actions">
            <button className="btn btn-primary btn-block" onClick={() => fileInput.current?.click()}>
              <Icon name="upload" /> Upload files
            </button>
            <div className="btn-row">
              <button className="btn btn-block" onClick={() => folderInput.current?.click()}>Upload folder</button>
              <button className="btn btn-block" onClick={() => setDialog({ kind: 'new-folder' })}>
                <Icon name="plus" /> Folder
              </button>
            </div>
          </div>
          <FolderTree
            selectedId={folderId}
            onSelect={navigate}
            version={version}
            expandIds={path.map((p) => p.id)}
            onDropNodes={dropMove}
            onDropFiles={startUploads}
          />
        </aside>

        <main className={`main ${mainDrop.isOver ? 'drop-active' : ''}`} {...mainDrop.props}>
          <div className="main-header">
            <Breadcrumbs path={path} onNavigate={navigate} onDropNodes={dropMove} onDropFiles={startUploads} />
            <Filters value={filters} onChange={setFilters} />
          </div>

          {selected.size > 0 && (
            <div className="selection-bar">
              <span>{selected.size} selected</span>
              <button className="btn btn-small" onClick={() => download(selectedNodes)}>
                <Icon name="download" /> Download
              </button>
              <button className="btn btn-small" onClick={() => setDialog({ kind: 'move', nodes: selectedNodes })}>
                <Icon name="move" /> Move
              </button>
              {selected.size === 1 && (
                <button className="btn btn-small" onClick={() => setDialog({ kind: 'rename', node: selectedNodes[0]! })}>
                  <Icon name="edit" /> Rename
                </button>
              )}
              <button className="btn btn-small btn-danger-outline" onClick={() => setDialog({ kind: 'delete', nodes: selectedNodes })}>
                <Icon name="trash" /> Delete
              </button>
              <button className="btn btn-small btn-ghost" onClick={() => setSelected(new Set())}>Clear</button>
            </div>
          )}

          <div className="content">
            {loadError ? (
              <div className="empty error">
                <p>Could not load files: {loadError}</p>
                <button className="btn" onClick={refresh}>Try again</button>
              </div>
            ) : (
              <>
                <FileTable
                  items={items}
                  selected={selected}
                  onSelectionChange={setSelected}
                  sort={sort}
                  order={order}
                  onSort={onSort}
                  searchMode={searchMode}
                  onOpen={open}
                  onNavigate={(id) => {
                    navigate(id);
                    setFilters((f) => ({ ...EMPTY_FILTERS, scope: f.scope }));
                  }}
                  onAction={onAction}
                  onDropNodes={dropMove}
                  onDropFiles={startUploads}
                />
                {!loading && items.length === 0 && (
                  <div className="empty">
                    {searchMode ? (
                      <p>No files match your search.</p>
                    ) : (
                      <>
                        <Icon name="upload" size={36} />
                        <p>This folder is empty.</p>
                        <p className="muted">Drag files or folders here, or use “Upload files”.</p>
                      </>
                    )}
                  </div>
                )}
                {items.length < total && (
                  <div className="load-more">
                    <button className="btn" onClick={loadMore}>Load more ({total - items.length} remaining)</button>
                  </div>
                )}
              </>
            )}
          </div>
          <footer className="statusbar muted">
            {loading ? 'Loading…' : `${total} item${total === 1 ? '' : 's'}${searchMode ? ' found' : ''}`}
          </footer>
          {mainDrop.isOver && <div className="drop-overlay">Drop to upload to “{currentName}”</div>}
        </main>
      </div>

      <UploadPanel manager={manager} />

      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) startUploads({ files: filesFromInput(e.target.files).map((f) => ({ ...f, relativeDir: [] })), emptyDirs: [] }, folderId);
          e.target.value = '';
        }}
      />
      <input
        ref={folderInput}
        type="file"
        hidden
        {...{ webkitdirectory: '', directory: '' }}
        onChange={(e) => {
          if (e.target.files) startUploads({ files: filesFromInput(e.target.files), emptyDirs: [] }, folderId);
          e.target.value = '';
        }}
      />

      {viewer && (
        <FileViewer
          files={viewer.files}
          index={viewer.index}
          onIndexChange={(index) => setViewer((v) => (v ? { ...v, index } : v))}
          onClose={() => setViewer(null)}
          onDownload={(node) => download([node])}
        />
      )}
      {dialog?.kind === 'new-folder' && (
        <PromptDialog
          title="New folder"
          label="Folder name"
          confirmLabel="Create"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await api.createFolder(folderId, name);
            toast(`Created “${name}”`, 'success');
            refresh();
          }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <PromptDialog
          title={`Rename ${dialog.node.type}`}
          label="New name"
          initial={dialog.node.name}
          confirmLabel="Rename"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await api.rename(dialog.node.id, name);
            refresh();
          }}
        />
      )}
      {dialog?.kind === 'move' && (
        <MoveDialog
          count={dialog.nodes.length}
          movingIds={dialog.nodes.map((n) => n.id)}
          currentParentId={dialog.nodes.length === 1 ? dialog.nodes[0]!.parentId : searchMode ? null : folderId}
          onClose={() => setDialog(null)}
          onMove={(target) => moveNodes(dialog.nodes.map((n) => n.id), target)}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title={`Delete ${dialog.nodes.length === 1 ? `“${dialog.nodes[0]!.name}”` : `${dialog.nodes.length} items`}?`}
          message={
            dialog.nodes.some((n) => n.type === 'folder')
              ? 'Folders are deleted together with everything inside them. This cannot be undone.'
              : 'This cannot be undone.'
          }
          confirmLabel="Delete"
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            const r = await api.remove(dialog.nodes.map((n) => n.id));
            toast(`Deleted ${r.deleted} item${r.deleted === 1 ? '' : 's'}`, 'success');
            setSelected(new Set());
            refresh();
          }}
        />
      )}
    </div>
  );
}
