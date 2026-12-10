import { useRef, type DragEvent, type MouseEvent } from 'react';
import type { FsNode, SortField } from '../api/types';
import { dragState, useDropTarget } from '../hooks/useDropTarget';
import { NODE_DRAG_TYPE, type PickedItems } from '../lib/dnd';
import { formatBytes, formatDate, typeLabel } from '../lib/format';
import { Icon, NodeIcon } from './Icon';

export type RowAction = 'download' | 'rename' | 'move' | 'delete';

interface Props {
  items: FsNode[];
  selected: Set<string>;
  onSelectionChange: (ids: Set<string>) => void;
  sort: SortField;
  order: 'asc' | 'desc';
  onSort: (field: SortField) => void;
  searchMode: boolean;
  onOpen: (node: FsNode) => void;
  onNavigate: (folderId: string | null) => void;
  onAction: (action: RowAction, node: FsNode) => void;
  onDropNodes: (ids: string[], targetId: string | null) => void;
  onDropFiles: (items: Promise<PickedItems>, targetId: string | null) => void;
}

const COLUMNS: { field: SortField; label: string; className: string }[] = [
  { field: 'name', label: 'Name', className: 'col-name' },
  { field: 'size', label: 'Size', className: 'col-size' },
  { field: 'type', label: 'Type', className: 'col-type' },
  { field: 'updatedAt', label: 'Modified', className: 'col-modified' },
];

export function FileTable(props: Props) {
  const { items, selected, onSelectionChange, sort, order, onSort, searchMode } = props;
  const anchor = useRef<number | null>(null);

  const handleRowClick = (e: MouseEvent, index: number) => {
    const id = items[index]!.id;
    if (e.shiftKey && anchor.current !== null) {
      const [a, b] = [Math.min(anchor.current, index), Math.max(anchor.current, index)];
      const range = new Set(e.metaKey || e.ctrlKey ? selected : []);
      for (let i = a; i <= b; i++) range.add(items[i]!.id);
      onSelectionChange(range);
      return;
    }
    anchor.current = index;
    if (e.metaKey || e.ctrlKey) {
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onSelectionChange(next);
    } else {
      onSelectionChange(new Set([id]));
    }
  };

  const toggle = (index: number) => {
    const id = items[index]!.id;
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    anchor.current = index;
    onSelectionChange(next);
  };

  const allSelected = items.length > 0 && items.every((n) => selected.has(n.id));

  return (
    <table className="file-table" role="grid" aria-multiselectable="true">
      <thead>
        <tr>
          <th className="col-check">
            <input
              type="checkbox"
              aria-label="Select all"
              checked={allSelected}
              ref={(el) => {
                if (el) el.indeterminate = !allSelected && selected.size > 0;
              }}
              onChange={() => onSelectionChange(allSelected ? new Set() : new Set(items.map((n) => n.id)))}
            />
          </th>
          {COLUMNS.map((c) => (
            <th
              key={c.field}
              className={`${c.className} sortable`}
              aria-sort={sort === c.field ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}
              onClick={() => onSort(c.field)}
            >
              {c.label}
              {sort === c.field && <span className="sort-arrow">{order === 'asc' ? '▲' : '▼'}</span>}
            </th>
          ))}
          {searchMode && <th className="col-location">Location</th>}
          <th className="col-actions" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {items.map((node, i) => (
          <Row
            key={node.id}
            node={node}
            index={i}
            selectedIds={selected}
            onRowClick={handleRowClick}
            onToggle={toggle}
            {...props}
          />
        ))}
      </tbody>
    </table>
  );
}

function Row({
  node,
  index,
  selectedIds,
  onRowClick,
  onToggle,
  onSelectionChange,
  searchMode,
  onOpen,
  onNavigate,
  onAction,
  onDropNodes,
  onDropFiles,
}: Props & {
  node: FsNode;
  index: number;
  selectedIds: Set<string>;
  onRowClick: (e: MouseEvent, index: number) => void;
  onToggle: (index: number) => void;
}) {
  const isFolder = node.type === 'folder';
  const isSelected = selectedIds.has(node.id);
  const drop = useDropTarget(
    isFolder
      ? {
          onDropNodes: (ids) => onDropNodes(ids, node.id),
          onDropFiles: (items) => onDropFiles(items, node.id),
          canDropNodes: () => !dragState.ids.includes(node.id),
        }
      : {},
  );

  const onDragStart = (e: DragEvent) => {
    const ids = isSelected ? [...selectedIds] : [node.id];
    if (!isSelected) onSelectionChange(new Set([node.id]));
    dragState.ids = ids;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(NODE_DRAG_TYPE, JSON.stringify(ids));
    e.dataTransfer.setData('text/plain', ids.length === 1 ? node.name : `${ids.length} items`);
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = ids.length === 1 ? node.name : `${ids.length} items`;
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 10, 10);
    setTimeout(() => ghost.remove(), 0);
  };

  const location = node.path ?? [];
  return (
    <tr
      className={`${isSelected ? 'selected' : ''} ${drop.isOver ? 'drop-over' : ''}`}
      aria-selected={isSelected}
      draggable
      onDragStart={onDragStart}
      onDragEnd={() => (dragState.ids = [])}
      onClick={(e) => onRowClick(e, index)}
      onDoubleClick={() => onOpen(node)}
      {...drop.props}
    >
      <td className="col-check" onClick={(e) => e.stopPropagation()}>
        <input type="checkbox" aria-label={`Select ${node.name}`} checked={isSelected} onChange={() => onToggle(index)} />
      </td>
      <td className="col-name">
        <span className="name-cell">
          <NodeIcon type={node.type} category={node.category} />
          <button
            className="link name-link"
            title={node.name}
            onClick={(e) => {
              e.stopPropagation();
              onOpen(node);
            }}
          >
            {node.name}
          </button>
        </span>
      </td>
      <td className="col-size">{isFolder ? '—' : formatBytes(node.size)}</td>
      <td className="col-type">{typeLabel(node.mimeType, node.type)}</td>
      <td className="col-modified">{formatDate(node.updatedAt)}</td>
      {searchMode && (
        <td className="col-location">
          <button
            className="link muted"
            title={['All files', ...location.map((p) => p.name)].join(' / ')}
            onClick={(e) => {
              e.stopPropagation();
              onNavigate(node.parentId);
            }}
          >
            {location.length ? location.map((p) => p.name).join(' / ') : 'All files'}
          </button>
        </td>
      )}
      <td className="col-actions" onClick={(e) => e.stopPropagation()}>
        <div className="row-actions">
          {!isFolder && (
            <button className="icon-btn" title="Preview" aria-label={`Preview ${node.name}`} onClick={() => onOpen(node)}>
              <Icon name="eye" />
            </button>
          )}
          {!isFolder && (
            <button className="icon-btn" title="Download" aria-label={`Download ${node.name}`} onClick={() => onAction('download', node)}>
              <Icon name="download" />
            </button>
          )}
          <button className="icon-btn" title="Rename" aria-label={`Rename ${node.name}`} onClick={() => onAction('rename', node)}>
            <Icon name="edit" />
          </button>
          <button className="icon-btn" title="Move" aria-label={`Move ${node.name}`} onClick={() => onAction('move', node)}>
            <Icon name="move" />
          </button>
          <button className="icon-btn danger" title="Delete" aria-label={`Delete ${node.name}`} onClick={() => onAction('delete', node)}>
            <Icon name="trash" />
          </button>
        </div>
      </td>
    </tr>
  );
}
