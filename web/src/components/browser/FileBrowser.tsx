import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { errorMessage } from '../../api/errors';
import type { BrowserItem, ListParams, PathSegment, Permission, SortField } from '../../api/types';
import { useDebounced } from '../../hooks/useDebounced';
import { useDropTarget } from '../../hooks/useDropTarget';
import type { PickedItems } from '../../lib/dnd';
import { Icon } from '../Icon';
import { useToast } from '../Toasts';
import { FileViewer } from '../viewer/FileViewer';
import { actionApplies, allowedActions, type ItemAction } from './actions';
import { Breadcrumbs, type CrumbRoot } from './Breadcrumbs';
import { FileTable, type ExtraColumn } from './FileTable';
import { EMPTY_FILTERS, Filters, filterParams, isFiltering, type FilterState, type SearchScope } from './Filters';
import { useDownload } from './useDownload';

const PAGE_SIZE = 100;

export interface ListPage<T> {
  items: T[];
  total: number;
  /** Access to the listed items; missing means view-only. */
  permission?: Permission;
}

/** Where something was dropped: a folder row, a breadcrumb (null = the root), or the list itself. */
export type DropTarget<T> = { kind: 'item'; item: T } | { kind: 'crumb'; folderId: string | null } | { kind: 'here' };

export interface FileBrowserProps<T extends BrowserItem> {
  /** Loads a page of items (memoize it: a new function reloads the list). */
  load: (params: ListParams, signal?: AbortSignal) => Promise<ListPage<T>>;
  /** What "this folder" and "all" are; a change of `scope.here` is a change of location. */
  scope: SearchScope;
  /** Controlled, because the top bar's search box edits the text. */
  filters: FilterState;
  onFiltersChange: (f: FilterState) => void;
  /** Offer filters (and search); false e.g. for a single shared file. */
  searchable?: boolean;
  /** Bump to reload after changes made elsewhere. */
  version: number;
  root: CrumbRoot | null;
  /** Folders from the root down to the current one. */
  path: PathSegment[];
  onNavigate: (folderId: string) => void;
  /** Shown above the list, e.g. what a share allows. */
  banner?: ReactNode;
  /** Page-specific actions; Preview and Download are always available. */
  actions: ItemAction<T>[];
  onOpenFolder: (folder: T) => void;
  /** Go to the folder an item (from search results) is in. */
  onOpenLocation: (item: T) => void;
  /** Name of the top of what is being browsed, for the location column (null if the path already starts there). */
  locationRoot: (item: T) => string | null;
  /** Extra columns, e.g. who shared an item. */
  extraColumns?: ExtraColumn<T>[];
  /** Moves by drag and drop; omit to disable dragging. */
  onDropNodes?: (ids: string[], target: DropTarget<T>) => void;
  /** Uploads by dropping OS files; omit when the user cannot add files here. */
  onDropFiles?: (items: Promise<PickedItems>, target: DropTarget<T>) => void;
  /** Shown when the folder is empty. */
  emptyText: string;
  emptyHint?: string;
  /** Pause keyboard shortcuts (e.g. while the page shows a dialog). */
  keyboardDisabled?: boolean;
}

/**
 * The file browsing experience shared by every page that shows files: path,
 * filters and search, the file list with selection and sorting, actions
 * (row buttons, selection bar, keyboard shortcuts), drag and drop, paging,
 * and the viewer. Pages supply the data source and the actions, and keep
 * page-specific chrome (dialogs, sidebars) to themselves.
 */
export function FileBrowser<T extends BrowserItem>(props: FileBrowserProps<T>) {
  const { load, scope, filters, onFiltersChange, searchable = true, version, actions, keyboardDisabled } = props;
  const toast = useToast();
  const download = useDownload();
  const debouncedFilters = useDebounced(filters, 250);
  const [sort, setSort] = useState<SortField>('name');
  const [order, setOrder] = useState<'asc' | 'desc'>('asc');
  const [items, setItems] = useState<T[]>([]);
  const [total, setTotal] = useState(0);
  const [permission, setPermission] = useState<Permission>('view');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [retry, setRetry] = useState(0);
  const [viewer, setViewer] = useState<{ files: T[]; index: number } | null>(null);

  const searchMode = searchable && isFiltering(debouncedFilters);
  // Scopes are compared by content, so pages may rebuild them on every render.
  const locationKey = JSON.stringify(scope.here);
  const scopeKey = JSON.stringify(scope);
  const query = useMemo(
    () => ({ ...filterParams(searchable ? debouncedFilters : EMPTY_FILTERS, JSON.parse(scopeKey) as SearchScope), sort, order }),
    [debouncedFilters, searchable, scopeKey, sort, order],
  );

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    load({ ...query, limit: PAGE_SIZE, offset: 0 }, ctl.signal)
      .then((r) => {
        setItems(r.items);
        setTotal(r.total);
        setPermission(r.permission ?? 'view');
        setLoadError(null);
        // Keep only selections that are still visible.
        setSelected((sel) => new Set(r.items.filter((n) => sel.has(n.id)).map((n) => n.id)));
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setLoadError(errorMessage(err));
      })
      .finally(() => !ctl.signal.aborted && setLoading(false));
    return () => ctl.abort();
  }, [load, query, version, retry]);

  useEffect(() => setSelected(new Set()), [locationKey]);

  const loadMore = async () => {
    try {
      const r = await load({ ...query, limit: PAGE_SIZE, offset: items.length });
      setItems((prev) => [...prev, ...r.items.filter((n) => !prev.some((p) => p.id === n.id))]);
      setTotal(r.total);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const allowed = useMemo(() => allowedActions(actions, permission), [actions, permission]);
  const selectedItems = items.filter((n) => selected.has(n.id));
  /** Acting on a selected row acts on the whole selection when the action allows it. */
  const targetsFor = (a: ItemAction<T>, item: T) =>
    a.multi && selected.has(item.id) && selected.size > 1 ? selectedItems : [item];

  const clearSearch = useCallback(
    () => searchMode && onFiltersChange({ ...EMPTY_FILTERS, scope: filters.scope }),
    [searchMode, onFiltersChange, filters.scope],
  );
  const open = (item: T) => {
    if (item.type === 'folder') {
      props.onOpenFolder(item);
      clearSearch();
    } else {
      const files = items.filter((n) => n.type === 'file');
      setViewer({ files, index: Math.max(0, files.findIndex((f) => f.id === item.id)) });
    }
  };

  const onSort = (field: SortField) => {
    if (field === sort) setOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(field);
      setOrder(field === 'updatedAt' || field === 'size' ? 'desc' : 'asc');
    }
  };

  // Keyboard shortcuts for the list; actions declare their own keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (keyboardDisabled || viewer) return;
      if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return;
      const action = allowed.find((a) => a.keys?.includes(e.key));
      if (action && actionApplies(action, selectedItems)) {
        e.preventDefault();
        action.run(selectedItems);
      } else if (e.key === 'Enter' && selectedItems.length === 1) {
        open(selectedItems[0]!);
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

  const { onDropNodes, onDropFiles } = props;
  const mainDrop = useDropTarget({ onDropFiles: onDropFiles && ((p) => onDropFiles(p, { kind: 'here' })) });
  const currentName = props.path.length ? props.path[props.path.length - 1]!.name : (props.root?.name ?? 'this folder');
  const canDrag = !!onDropNodes && permission !== 'view';

  return (
    <main className={`main ${mainDrop.isOver ? 'drop-active' : ''}`} {...mainDrop.props}>
      <div className="main-header">
        <Breadcrumbs
          root={props.root}
          path={props.path}
          onNavigate={props.onNavigate}
          onDropNodes={onDropNodes && ((ids, folderId) => onDropNodes(ids, { kind: 'crumb', folderId }))}
          onDropFiles={onDropFiles && ((p, folderId) => onDropFiles(p, { kind: 'crumb', folderId }))}
        />
        {searchable && <Filters value={filters} onChange={onFiltersChange} allLabel={scope.allLabel} />}
      </div>

      {props.banner}

      {selected.size > 0 && (
        <div className="selection-bar">
          <span>{selected.size} selected</span>
          <button className="btn btn-small" onClick={() => download(selectedItems)}>
            <Icon name="download" /> Download
          </button>
          {allowed
            .filter((a) => actionApplies(a, selectedItems))
            .map((a) => (
              <button key={a.id} className={`btn btn-small ${a.danger ? 'btn-danger-outline' : ''}`} onClick={() => a.run(selectedItems)}>
                <Icon name={a.icon} /> {a.label}
              </button>
            ))}
          <button className="btn btn-small btn-ghost" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      )}

      <div className="content">
        {loadError ? (
          <div className="empty error">
            <p>Could not load files: {loadError}</p>
            <button className="btn" onClick={() => setRetry((r) => r + 1)}>Try again</button>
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
              showLocation={searchMode}
              locationRoot={props.locationRoot}
              extraColumns={props.extraColumns}
              onOpen={open}
              onOpenLocation={(item) => {
                props.onOpenLocation(item);
                clearSearch();
              }}
              onDownload={(item) => download([item])}
              actions={allowed}
              onAction={(a, item) => a.run(targetsFor(a, item))}
              draggable={canDrag}
              onDropNodes={onDropNodes && ((ids, item) => onDropNodes(ids, { kind: 'item', item }))}
              onDropFiles={onDropFiles && ((p, item) => onDropFiles(p, { kind: 'item', item }))}
            />
            {!loading && items.length === 0 && (
              <div className="empty">
                {searchMode ? (
                  <p>No files match your search.</p>
                ) : (
                  <>
                    <Icon name={onDropFiles ? 'upload' : 'folder'} size={36} />
                    <p>{props.emptyText}</p>
                    {props.emptyHint && <p className="muted">{props.emptyHint}</p>}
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

      {viewer && (
        <FileViewer
          files={viewer.files}
          index={viewer.index}
          onIndexChange={(index) => setViewer((v) => (v ? { ...v, index } : v))}
          onClose={() => setViewer(null)}
          onDownload={(item) => download([item])}
        />
      )}
    </main>
  );
}
