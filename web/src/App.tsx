import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api/client';
import { errorMessage } from './api/errors';
import type { FsNode, ListParams, PathSegment, Permission, Place, Space } from './api/types';
import type { ItemAction } from './components/browser/actions';
import type { CrumbRoot } from './components/browser/Breadcrumbs';
import { FileBrowser, type DropTarget } from './components/browser/FileBrowser';
import { EMPTY_FILTERS, type FilterState, type SearchScope } from './components/browser/Filters';
import { SPACE_ICONS, SpaceTrees } from './components/browser/FolderTree';
import { TopBar } from './components/browser/TopBar';
import { Icon } from './components/Icon';
import { ConfirmDialog, PromptDialog } from './components/Modal';
import { MoveDialog } from './components/MoveDialog';
import { ShareDialog } from './components/ShareDialog';
import { SharedWithMe } from './components/SharedWithMe';
import { useToast } from './components/Toasts';
import { UploadPanel } from './components/UploadPanel';
import { dragState } from './hooks/useDropTarget';
import { placeHash, useRoute } from './hooks/useHashLocation';
import { AdminTabs } from './components/admin/AdminTabs';
import { OrgAdmin } from './components/admin/OrgAdmin';
import { OrgChart } from './components/admin/OrgChart';
import { OrgStructure } from './components/admin/OrgStructure';
import { filesFromInput, type PickedItems } from './lib/dnd';
import { UserMenu } from './components/auth/UserMenu';
import { useCurrentUser } from './components/auth/AuthProvider';
import { getUploadManager } from './upload';

type DialogState =
  | { kind: 'new-folder' }
  | { kind: 'rename'; node: FsNode }
  | { kind: 'move'; nodes: FsNode[] }
  | { kind: 'delete'; nodes: FsNode[] }
  | { kind: 'confirm-move'; ids: string[]; target: Place; space: Space }
  | { kind: 'share'; node: FsNode }
  | null;

const ACTIVE_UPLOAD = ['queued', 'preparing', 'uploading', 'retrying', 'offline', 'completing'];

const listNodes = (params: ListParams, signal?: AbortSignal) => api.list(params, signal);

export function App() {
  const toast = useToast();
  const user = useCurrentUser();
  const [route, go] = useRoute();
  const navigate = useCallback((p: Place) => go(placeHash(p)), [go]);

  // ------------------------------------------------------------ spaces

  const [spaces, setSpaces] = useState<Space[] | null>(null);
  const [spacesVersion, setSpacesVersion] = useState(0);
  const reloadSpaces = useCallback(() => setSpacesVersion((v) => v + 1), []);
  useEffect(() => {
    const ctl = new AbortController();
    api
      .spaces(ctl.signal)
      .then((r) => setSpaces(r.items))
      .catch((err) => {
        if (err?.name !== 'AbortError') toast(`Could not load your spaces: ${errorMessage(err)}`, 'error');
      });
    return () => ctl.abort();
  }, [spacesVersion, toast]);
  const spaceNames = useMemo(() => Object.fromEntries((spaces ?? []).map((s) => [s.id, s.name])), [spaces]);

  const filesRoute = route.view === 'files' ? route : null;
  const folderId = filesRoute?.folderId ?? null;
  /**
   * The space of the folder in the URL and the user's access to it, once
   * looked up (folder links don't name their space, and the folder may be
   * one that was shared with the user).
   */
  const [folderInfo, setFolderInfo] = useState<{ id: string; spaceId: string; permission: Permission } | null>(null);
  const personalId = spaces?.find((s) => s.kind === 'personal')?.id ?? null;
  const spaceId = filesRoute?.spaceId ?? (folderId ? (folderInfo?.id === folderId ? folderInfo.spaceId : null) : personalId);
  const place = useMemo<Place | null>(() => (spaceId ? { spaceId, folderId } : null), [spaceId, folderId]);
  const space = spaces?.find((s) => s.id === spaceId);
  /** Space members manage everything; items shared with the user may be view-only. */
  const permission: Permission = folderId && folderInfo?.id === folderId ? folderInfo.permission : 'manage';
  const viaShare = permission !== 'manage';
  const canEdit = permission !== 'view';

  // A space link the user can no longer use (e.g. removed from the group).
  useEffect(() => {
    if (spaces && filesRoute?.spaceId && !spaces.some((s) => s.id === filesRoute.spaceId)) {
      toast('That space is not available to you', 'error');
      go('#/');
    }
  }, [spaces, filesRoute?.spaceId, go, toast]);

  // Invitation links are for new accounts.
  useEffect(() => {
    if (route.view === 'invite') {
      toast(`You are already signed in as ${user.email}. Sign out to accept an invitation with a new account.`, 'info');
      go('#/');
    }
  }, [route.view, user.email, go, toast]);

  const [path, setPath] = useState<PathSegment[]>([]);
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  const [version, setVersion] = useState(0);
  const [dialog, setDialog] = useState<DialogState>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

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
      if (manager.getSnapshot().some((i) => ACTIVE_UPLOAD.includes(i.status))) {
        e.preventDefault();
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [manager]);

  const startUploads = useCallback(
    async (picked: PickedItems | Promise<PickedItems>, target: Place) => {
      // Targets in the user's own spaces are always writable; anything else is the shared folder being shown.
      if (!canEdit && !spaces?.some((s) => s.id === target.spaceId)) {
        toast('You have view-only access to this folder', 'error');
        return;
      }
      try {
        const { files, emptyDirs } = await picked;
        const dest = { spaceId: target.spaceId, parentId: target.folderId };
        for (const dir of emptyDirs) await api.ensurePath(dest, dir);
        if (files.length) manager.add(files.map((f) => ({ file: f.file, ...dest, relativeDir: f.relativeDir })));
        if (emptyDirs.length && !files.length) refresh();
      } catch (err) {
        toast(`Could not read dropped items: ${errorMessage(err)}`, 'error');
      }
    },
    [manager, refresh, toast, canEdit, spaces],
  );

  // ------------------------------------------------------------ current folder

  useEffect(() => {
    if (!folderId) {
      setPath([]);
      return;
    }
    const ctl = new AbortController();
    api
      .get(folderId, ctl.signal)
      .then((r) => {
        if (r.node.type !== 'folder') {
          // A file link: show its folder, unless the file itself is all that was shared.
          if (r.permission === 'manage' || r.path.length > 1) navigate({ spaceId: r.node.spaceId, folderId: r.node.parentId });
          else go('#/shared');
        } else {
          setPath(r.path);
          setFolderInfo({ id: r.node.id, spaceId: r.node.spaceId, permission: r.permission });
        }
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        toast('That folder no longer exists or is not available to you', 'error');
        go('#/');
      });
    return () => ctl.abort();
  }, [folderId, version, navigate, go, toast]);

  // ------------------------------------------------------------ moves

  const moveNodes = useCallback(
    async (ids: string[], target: Place) => {
      if (target.folderId && ids.includes(target.folderId)) return;
      await api.move(ids, target);
      const where = spaces?.find((s) => s.id === target.spaceId);
      toast(`Moved ${ids.length} item${ids.length === 1 ? '' : 's'}${where && target.spaceId !== spaceId ? ` to “${where.name}”` : ''}`, 'success');
      refresh();
    },
    [refresh, toast, spaces, spaceId],
  );
  /**
   * Drag-and-drop moves have no dialog to show errors in, so surface them as
   * toasts. Dropping items into a different, shared space makes them visible
   * to other people, so that asks for confirmation first.
   */
  const dropMove = useCallback(
    (ids: string[], target: Place) => {
      const dragged = (dragState.items as FsNode[]).filter((n) => ids.includes(n.id));
      // Items shared with the user (in spaces they are not a member of) can only move within their space.
      const foreign = dragged.filter((n) => !spaces?.some((s) => s.id === n.spaceId));
      if (foreign.some((n) => n.spaceId !== target.spaceId)) {
        toast('Items shared with you cannot be moved to your own spaces. Download them instead.', 'error');
        return;
      }
      const targetSpace = spaces?.find((s) => s.id === target.spaceId);
      const leavesSpace = dragged.some((n) => n.spaceId !== target.spaceId);
      if (leavesSpace && targetSpace && targetSpace.kind !== 'personal') {
        setDialog({ kind: 'confirm-move', ids, target, space: targetSpace });
        return;
      }
      moveNodes(ids, target).catch((err) => toast(errorMessage(err), 'error'));
    },
    [moveNodes, toast, spaces],
  );

  // ------------------------------------------------------------ browser

  /** What the user can do with listed items; the browser hides what their access doesn't allow. */
  const actions = useMemo<ItemAction<FsNode>[]>(
    () => [
      { id: 'share', label: 'Share', icon: 'share', requires: 'manage', run: ([n]) => setDialog({ kind: 'share', node: n! }) },
      { id: 'rename', label: 'Rename', icon: 'edit', requires: 'edit', keys: ['F2'], run: ([n]) => setDialog({ kind: 'rename', node: n! }) },
      { id: 'move', label: 'Move', icon: 'move', requires: 'manage', multi: true, run: (nodes) => setDialog({ kind: 'move', nodes }) },
      {
        id: 'delete',
        label: 'Delete',
        icon: 'trash',
        requires: 'edit',
        multi: true,
        danger: true,
        keys: ['Delete', 'Backspace'],
        run: (nodes) => setDialog({ kind: 'delete', nodes }),
      },
    ],
    [],
  );

  const scope = useMemo<SearchScope | null>(
    () =>
      place && {
        here: place.folderId ? { parentId: place.folderId } : { spaceId: place.spaceId, parentId: null },
        all: { parentId: null },
        allLabel: 'All my spaces',
      },
    [place],
  );

  const crumbRoot: CrumbRoot | null = viaShare
    ? { name: 'Shared with me', icon: 'share', onClick: () => go('#/shared'), droppable: false }
    : space
      ? { name: space.name, icon: SPACE_ICONS[space.kind], onClick: () => navigate({ spaceId: space.id, folderId: null }), droppable: true }
      : null;

  /** The folder a drop inside the browser targets. */
  const dropPlace = (t: DropTarget<FsNode>): Place | null => {
    if (t.kind === 'item') return { spaceId: t.item.spaceId, folderId: t.item.id };
    if (t.kind === 'crumb') return spaceId ? { spaceId, folderId: t.folderId } : null;
    return place;
  };

  const currentName = path.length ? path[path.length - 1]!.name : (space?.name ?? 'this space');
  const adminView = route.view === 'admin';
  const sharedView = route.view === 'shared';
  const filesView = !adminView && !sharedView;
  const canAdd = !!place && filesView && canEdit;

  return (
    <div className="app">
      <TopBar
        subtitle={user.organization.name}
        search={
          filesView
            ? {
                value: filters.text,
                onChange: (text) => setFilters({ ...filters, text }),
                placeholder: filters.scope === 'all' ? 'Search all my spaces' : `Search in ${currentName}`,
              }
            : null
        }
      >
        <UserMenu />
      </TopBar>

      <div className="layout">
        <aside className="sidebar">
          <div className="sidebar-actions">
            <button className="btn btn-primary btn-block" disabled={!canAdd} onClick={() => fileInput.current?.click()}>
              <Icon name="upload" /> Upload files
            </button>
            <div className="btn-row">
              <button className="btn btn-block" disabled={!canAdd} onClick={() => folderInput.current?.click()}>Upload folder</button>
              <button className="btn btn-block" disabled={!canAdd} onClick={() => setDialog({ kind: 'new-folder' })}>
                <Icon name="plus" /> Folder
              </button>
            </div>
          </div>
          {spaces && (
            <SpaceTrees
              spaces={spaces}
              selected={filesView && !viaShare ? place : null}
              onSelect={navigate}
              version={version}
              expandIds={path.map((p) => p.id)}
              onDropNodes={dropMove}
              onDropFiles={startUploads}
            />
          )}
          <button className={`sidebar-link ${sharedView || (filesView && viaShare) ? 'selected' : ''}`} onClick={() => go('#/shared')}>
            <Icon name="share" /> Shared with me
          </button>
          {user.role === 'admin' && (
            <button className={`sidebar-link ${adminView ? 'selected' : ''}`} onClick={() => go('#/admin')}>
              <Icon name="settings" /> Organization settings
            </button>
          )}
        </aside>

        {adminView ? (
          <main className="main">
            {user.role === 'admin' ? (
              <>
                <AdminTabs tab={route.tab} onChange={(tab) => go(tab === 'members' ? '#/admin' : `#/admin/${tab}`)} />
                {route.tab === 'structure' ? (
                  <OrgStructure />
                ) : route.tab === 'chart' ? (
                  <OrgChart />
                ) : (
                  <OrgAdmin onSpacesChanged={reloadSpaces} />
                )}
              </>
            ) : (
              <div className="empty"><p>Only organization admins can manage the organization.</p></div>
            )}
          </main>
        ) : sharedView ? (
          <SharedWithMe onOpenFolder={(n) => navigate({ spaceId: n.spaceId, folderId: n.id })} />
        ) : !scope ? (
          <main className="main">
            <div className="empty muted">Loading…</div>
          </main>
        ) : (
          <FileBrowser
            load={listNodes}
            scope={scope}
            filters={filters}
            onFiltersChange={setFilters}
            version={version}
            root={crumbRoot}
            path={path}
            // Folder routes are resolved by id, so the space is only informational here.
            onNavigate={(id) => navigate({ spaceId: place?.spaceId ?? '', folderId: id })}
            banner={
              viaShare && (
                <div className="share-banner" role="note">
                  <Icon name="share" />
                  {permission === 'edit'
                    ? 'Shared with you: you can add, rename and delete things in this folder.'
                    : 'Shared with you: you can view and download.'}
                </div>
              )
            }
            actions={actions}
            onOpenFolder={(n) => navigate({ spaceId: n.spaceId, folderId: n.id })}
            onOpenLocation={(n) => navigate({ spaceId: n.spaceId, folderId: n.parentId })}
            locationRoot={(n) => spaceNames[n.spaceId] ?? 'Shared with me'}
            onDropNodes={(ids, t) => {
              const p = dropPlace(t);
              if (p) dropMove(ids, p);
            }}
            onDropFiles={
              canEdit
                ? (items, t) => {
                    const p = dropPlace(t);
                    if (p) startUploads(items, p);
                  }
                : undefined
            }
            emptyText={folderId ? 'This folder is empty.' : `“${space?.name ?? 'This space'}” is empty.`}
            emptyHint={canEdit ? 'Drag files or folders here, or use “Upload files”.' : undefined}
            keyboardDisabled={dialog !== null}
          />
        )}
      </div>

      <UploadPanel manager={manager} />

      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files && place) startUploads({ files: filesFromInput(e.target.files).map((f) => ({ ...f, relativeDir: [] })), emptyDirs: [] }, place);
          e.target.value = '';
        }}
      />
      <input
        ref={folderInput}
        type="file"
        hidden
        {...{ webkitdirectory: '', directory: '' }}
        onChange={(e) => {
          if (e.target.files && place) startUploads({ files: filesFromInput(e.target.files), emptyDirs: [] }, place);
          e.target.value = '';
        }}
      />

      {dialog?.kind === 'new-folder' && place && (
        <PromptDialog
          title="New folder"
          label="Folder name"
          confirmLabel="Create"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await api.createFolder(place, name);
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
      {dialog?.kind === 'move' && spaces && (
        <MoveDialog
          count={dialog.nodes.length}
          movingIds={dialog.nodes.map((n) => n.id)}
          spaces={spaces}
          current={commonPlace(dialog.nodes)}
          onClose={() => setDialog(null)}
          onMove={(target) => moveNodes(dialog.nodes.map((n) => n.id), target)}
        />
      )}
      {dialog?.kind === 'confirm-move' && (
        <ConfirmDialog
          title={`Move ${dialog.ids.length === 1 ? 'this item' : `${dialog.ids.length} items`} to “${dialog.space.name}”?`}
          message={`Everyone with access to “${dialog.space.name}” will be able to see and change ${dialog.ids.length === 1 ? 'it' : 'them'}.`}
          confirmLabel="Move"
          onClose={() => setDialog(null)}
          onConfirm={() => moveNodes(dialog.ids, dialog.target)}
        />
      )}
      {dialog?.kind === 'share' && (
        <ShareDialog
          node={dialog.node}
          space={spaces?.find((s) => s.id === dialog.node.spaceId)}
          onClose={() => setDialog(null)}
          onChanged={refresh}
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
            refresh();
          }}
        />
      )}
    </div>
  );
}

/** The location shared by all `nodes`, or null if they are in different places. */
function commonPlace(nodes: FsNode[]): Place | null {
  const first = nodes[0];
  if (!first) return null;
  const same = nodes.every((n) => n.spaceId === first.spaceId && n.parentId === first.parentId);
  return same ? { spaceId: first.spaceId, folderId: first.parentId } : null;
}
