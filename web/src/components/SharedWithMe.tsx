import { useCallback, useMemo, useState } from 'react';
import { api } from '../api/client';
import type { FsNode, ListParams, SharedItem, SortField } from '../api/types';
import { formatDate } from '../lib/format';
import type { ItemAction } from './browser/actions';
import { FileBrowser } from './browser/FileBrowser';
import type { ExtraColumn } from './browser/FileTable';
import { EMPTY_FILTERS } from './browser/Filters';
import { ConfirmDialog } from './Modal';
import { useToast } from './Toasts';

/** A shared item as listed: the node plus how it was shared. */
type SharedRow = FsNode & { share: SharedItem['share'] };

const SCOPE = { here: { parentId: null }, all: { parentId: null }, allLabel: '' };

const COMPARE: Record<SortField, (a: SharedRow, b: SharedRow) => number> = {
  name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  size: (a, b) => a.size - b.size,
  type: (a, b) => (a.mimeType ?? '').localeCompare(b.mimeType ?? ''),
  updatedAt: (a, b) => a.updatedAt.localeCompare(b.updatedAt),
  createdAt: (a, b) => a.createdAt.localeCompare(b.createdAt),
};

const COLUMNS: ExtraColumn<SharedRow>[] = [
  {
    key: 'owner',
    label: 'Shared by',
    className: 'col-owner',
    render: ({ share }) => (
      <>
        <span title={share.sharedBy?.email}>{share.sharedBy?.name ?? 'Former member'}</span>
        {share.external && <span className="badge" title="Another organization">{share.organizationName}</span>}
      </>
    ),
  },
  { key: 'access', label: 'Access', className: 'col-access', render: ({ share }) => (share.role === 'editor' ? 'Can edit' : 'Can view') },
  { key: 'shared', label: 'Shared', className: 'col-shared', render: ({ share }) => formatDate(share.createdAt) },
];

/** Items other people (of this or other organizations) shared with the user, in the standard file browser. */
export function SharedWithMe({ onOpenFolder }: { onOpenFolder: (node: FsNode) => void }) {
  const toast = useToast();
  const [version, setVersion] = useState(0);
  const [removing, setRemoving] = useState<SharedRow | null>(null);

  const load = useCallback(async (p: ListParams, signal?: AbortSignal) => {
    const { items } = await api.sharedWithMe(signal);
    const rows: SharedRow[] = items.map((i) => ({ ...i.node, share: i.share, path: undefined }));
    const cmp = COMPARE[p.sort ?? 'name'];
    rows.sort((a, b) => (a.type === b.type ? 0 : a.type === 'folder' ? -1 : 1) || (p.order === 'desc' ? -cmp(a, b) : cmp(a, b)));
    return { items: rows, total: rows.length, permission: 'view' as const };
  }, []);

  const actions = useMemo<ItemAction<SharedRow>[]>(
    () => [{ id: 'remove', label: 'Remove from Shared with me', icon: 'close', danger: true, run: ([n]) => setRemoving(n!) }],
    [],
  );

  return (
    <>
      <FileBrowser
        load={load}
        scope={SCOPE}
        filters={EMPTY_FILTERS}
        onFiltersChange={() => {}}
        searchable={false}
        version={version}
        root={{ name: 'Shared with me', icon: 'share', onClick: () => setVersion((v) => v + 1), droppable: false }}
        path={[]}
        onNavigate={() => {}}
        actions={actions}
        onOpenFolder={onOpenFolder}
        onOpenLocation={onOpenFolder}
        locationRoot={() => null}
        extraColumns={COLUMNS}
        emptyText="Nothing has been shared with you yet."
        emptyHint="Files and folders other people share with you will appear here."
        keyboardDisabled={removing !== null}
      />
      {removing && (
        <ConfirmDialog
          title={`Remove “${removing.name}”?`}
          message="You will lose access to it. Nothing is deleted; the owner can share it with you again."
          confirmLabel="Remove"
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await api.removeShare(removing.share.id);
            toast(`Removed “${removing.name}” from Shared with me`, 'success');
            setVersion((v) => v + 1);
          }}
        />
      )}
    </>
  );
}
