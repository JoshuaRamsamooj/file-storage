import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import type { PathSegment, Place, Space } from '../../api/types';
import { dragState, useDropTarget } from '../../hooks/useDropTarget';
import type { PickedItems } from '../../lib/dnd';
import { Icon, type IconName } from '../Icon';

export const SPACE_ICONS: Record<Space['kind'], IconName> = { personal: 'user', organization: 'building', group: 'users' };

export interface FolderTreeProps {
  /** The top of the tree (a space, or the folder of a public link). */
  root: { name: string; icon: IconName };
  /** Lists the folders inside a folder; null = the root. */
  loadFolders: (folderId: string | null, signal: AbortSignal) => Promise<PathSegment[]>;
  /** The selected folder in this tree (null = the root), or undefined if the selection is elsewhere. */
  selected: string | null | undefined;
  onSelect: (folderId: string | null) => void;
  /** Bump to reload expanded folders after mutations. */
  version: number;
  /** Folder ids to auto-expand (e.g. the current breadcrumb path). */
  expandIds?: string[];
  /** Whether the root starts expanded. */
  defaultExpanded?: boolean;
  /** Folders that cannot be selected (e.g. the ones being moved). */
  disabledIds?: Set<string>;
  onDropNodes?: (ids: string[], folderId: string | null) => void;
  onDropFiles?: (items: Promise<PickedItems>, folderId: string | null) => void;
}

/** A lazily loaded folder tree; the same component for spaces and public links. */
export function FolderTree(props: FolderTreeProps) {
  return (
    <ul className="tree" role="tree" aria-label={props.root.name}>
      <TreeNode {...props} node={null} depth={0} />
    </ul>
  );
}

function TreeNode(props: FolderTreeProps & { node: PathSegment | null; depth: number }) {
  const { root, loadFolders, node, depth, selected, onSelect, version, expandIds, defaultExpanded, disabledIds, onDropNodes, onDropFiles } =
    props;
  const id = node?.id ?? null;
  const [expanded, setExpanded] = useState(id === null ? !!defaultExpanded : !!expandIds?.includes(id));
  const [children, setChildren] = useState<PathSegment[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (id ? expandIds?.includes(id) : defaultExpanded) setExpanded(true);
  }, [id, expandIds, defaultExpanded]);

  useEffect(() => {
    if (!expanded) return;
    const ctl = new AbortController();
    loadFolders(id, ctl.signal)
      .then((r) => {
        setChildren(r);
        setError(false);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setError(true);
      });
    return () => ctl.abort();
  }, [expanded, id, loadFolders, version]);

  const disabled = !!(id && disabledIds?.has(id));
  const drop = useDropTarget({
    onDropNodes: onDropNodes && ((ids) => onDropNodes(ids, id)),
    onDropFiles: onDropFiles && ((items) => onDropFiles(items, id)),
    canDropNodes: () => !(id && dragState.ids.includes(id)),
  });

  const isSelected = selected === id;
  const hasChildren = children === null || children.length > 0;
  return (
    <li role="treeitem" aria-expanded={expanded} aria-selected={isSelected}>
      <div
        className={`tree-row ${id === null ? 'tree-root' : ''} ${isSelected ? 'selected' : ''} ${drop.isOver ? 'drop-over' : ''} ${disabled ? 'disabled' : ''}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => !disabled && onSelect(id)}
        {...drop.props}
      >
        <button
          className={`tree-toggle ${expanded ? 'open' : ''} ${hasChildren ? '' : 'invisible'}`}
          aria-label={expanded ? 'Collapse' : 'Expand'}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          <Icon name="chevron" size={12} />
        </button>
        {id === null ? <Icon name={root.icon} className="icon-space" /> : <Icon name="folder" className="icon-folder" />}
        <span className="tree-label" title={node?.name ?? root.name}>{node?.name ?? root.name}</span>
      </div>
      {expanded && error && <div className="tree-error" style={{ paddingLeft: 30 + depth * 14 }}>Failed to load</div>}
      {expanded && children && children.length > 0 && (
        <ul role="group">
          {children.map((c) => (
            <TreeNode key={c.id} {...props} node={c} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

// ------------------------------------------------------------ spaces

/** Loaders are cached per space so trees don't reload on every render. */
const spaceLoaders = new Map<string, FolderTreeProps['loadFolders']>();
function spaceLoader(spaceId: string): FolderTreeProps['loadFolders'] {
  let loader = spaceLoaders.get(spaceId);
  if (!loader) {
    loader = async (folderId, signal) =>
      (await api.list({ spaceId, parentId: folderId, type: 'folder', sort: 'name', limit: 1000 }, signal)).items;
    spaceLoaders.set(spaceId, loader);
  }
  return loader;
}

interface SpaceTreesProps {
  spaces: Space[];
  selected: Place | null;
  onSelect: (place: Place) => void;
  version: number;
  expandIds?: string[];
  disabledIds?: Set<string>;
  onDropNodes?: (ids: string[], target: Place) => void;
  onDropFiles?: (items: Promise<PickedItems>, target: Place) => void;
}

/** One tree per space, grouped under headings (personal & organization, then groups). */
export function SpaceTrees({ spaces, selected, onSelect, onDropNodes, onDropFiles, ...rest }: SpaceTreesProps) {
  const tree = (s: Space) => (
    <FolderTree
      key={s.id}
      root={{ name: s.name, icon: SPACE_ICONS[s.kind] }}
      loadFolders={spaceLoader(s.id)}
      selected={selected?.spaceId === s.id ? selected.folderId : undefined}
      onSelect={(folderId) => onSelect({ spaceId: s.id, folderId })}
      defaultExpanded={s.id === selected?.spaceId}
      onDropNodes={onDropNodes && ((ids, folderId) => onDropNodes(ids, { spaceId: s.id, folderId }))}
      onDropFiles={onDropFiles && ((items, folderId) => onDropFiles(items, { spaceId: s.id, folderId }))}
      {...rest}
    />
  );
  const groups = spaces.filter((s) => s.kind === 'group');
  return (
    <div className="space-trees">
      {spaces.filter((s) => s.kind !== 'group').map(tree)}
      {groups.length > 0 && <div className="tree-heading">Groups</div>}
      {groups.map(tree)}
    </div>
  );
}
