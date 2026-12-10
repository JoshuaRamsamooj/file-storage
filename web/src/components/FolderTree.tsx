import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { FsNode } from '../api/types';
import { dragState, useDropTarget } from '../hooks/useDropTarget';
import type { PickedItems } from '../lib/dnd';
import { Icon } from './Icon';

interface TreeProps {
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** Bump to reload expanded folders after mutations. */
  version: number;
  /** Folder ids to auto-expand (e.g. the current breadcrumb path). */
  expandIds?: string[];
  /** Folders that cannot be selected (e.g. the ones being moved). */
  disabledIds?: Set<string>;
  onDropNodes?: (ids: string[], targetId: string | null) => void;
  onDropFiles?: (items: Promise<PickedItems>, targetId: string | null) => void;
}

export function FolderTree(props: TreeProps) {
  return (
    <ul className="tree" role="tree">
      <TreeNode {...props} node={null} depth={0} />
    </ul>
  );
}

function TreeNode(props: TreeProps & { node: FsNode | null; depth: number }) {
  const { node, depth, selectedId, onSelect, version, expandIds, disabledIds, onDropNodes, onDropFiles } = props;
  const id = node?.id ?? null;
  const [expanded, setExpanded] = useState(id === null || !!(id && expandIds?.includes(id)));
  const [children, setChildren] = useState<FsNode[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (id && expandIds?.includes(id)) setExpanded(true);
  }, [id, expandIds]);

  useEffect(() => {
    if (!expanded) return;
    const ctl = new AbortController();
    api
      .list({ parentId: id, type: 'folder', sort: 'name', limit: 1000 }, ctl.signal)
      .then((r) => {
        setChildren(r.items);
        setError(false);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setError(true);
      });
    return () => ctl.abort();
  }, [expanded, id, version]);

  const disabled = !!(id && disabledIds?.has(id));
  const drop = useDropTarget({
    onDropNodes: onDropNodes && ((ids) => onDropNodes(ids, id)),
    onDropFiles: onDropFiles && ((items) => onDropFiles(items, id)),
    canDropNodes: () => !(id && dragState.ids.includes(id)),
  });

  const hasChildren = children === null || children.length > 0;
  return (
    <li role="treeitem" aria-expanded={expanded} aria-selected={selectedId === id}>
      <div
        className={`tree-row ${selectedId === id ? 'selected' : ''} ${drop.isOver ? 'drop-over' : ''} ${disabled ? 'disabled' : ''}`}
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
        <Icon name={id === null ? 'home' : 'folder'} className="icon-folder" />
        <span className="tree-label" title={node?.name}>{node?.name ?? 'All files'}</span>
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
