import { useRef, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import type { BrowserItem, SortField } from '../../api/types';
import { dragState, useDropTarget } from '../../hooks/useDropTarget';
import { NODE_DRAG_TYPE, type PickedItems } from '../../lib/dnd';
import { formatBytes, formatDate, typeLabel } from '../../lib/format';
import { Icon, NodeIcon } from '../Icon';
import { actionApplies, type ItemAction } from './actions';

/** An extra column, e.g. "Shared by" in Shared with me. */
export interface ExtraColumn<T> {
  key: string;
  label: string;
  className?: string;
  render: (item: T) => ReactNode;
}

export interface FileTableProps<T extends BrowserItem> {
  items: T[];
  selected: Set<string>;
  onSelectionChange: (ids: Set<string>) => void;
  sort: SortField;
  order: 'asc' | 'desc';
  /** Omit to make columns unsortable. */
  onSort?: (field: SortField) => void;
  /** Show where each item lives (search results). */
  showLocation: boolean;
  /** Name of the top of what is being browsed, first part of the location column (null: the path starts there). */
  locationRoot: (item: T) => string | null;
  onOpen: (item: T) => void;
  onOpenLocation: (item: T) => void;
  onDownload: (item: T) => void;
  /** Actions the user is allowed to take, already filtered by access. */
  actions: ItemAction<T>[];
  /** Runs an action for a row (the browser expands it to the selection). */
  onAction: (action: ItemAction<T>, item: T) => void;
  /** Rows can be dragged (to move them). */
  draggable: boolean;
  /** Dropping items or OS files onto a folder row; omit to disable. */
  onDropNodes?: (ids: string[], folder: T) => void;
  onDropFiles?: (items: Promise<PickedItems>, folder: T) => void;
  extraColumns?: ExtraColumn<T>[];
}

const COLUMNS: { field: SortField; label: string; className: string }[] = [
  { field: 'name', label: 'Name', className: 'col-name' },
  { field: 'size', label: 'Size', className: 'col-size' },
  { field: 'type', label: 'Type', className: 'col-type' },
  { field: 'updatedAt', label: 'Modified', className: 'col-modified' },
];

/** The file list used everywhere: folders, search results, Shared with me and public links. */
export function FileTable<T extends BrowserItem>(props: FileTableProps<T>) {
  const { items, selected, onSelectionChange, sort, order, onSort, showLocation, extraColumns = [] } = props;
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
              className={`${c.className} ${onSort ? 'sortable' : ''}`}
              aria-sort={sort === c.field ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}
              onClick={() => onSort?.(c.field)}
            >
              {c.label}
              {sort === c.field && <span className="sort-arrow">{order === 'asc' ? '▲' : '▼'}</span>}
            </th>
          ))}
          {extraColumns.map((c) => (
            <th key={c.key} className={c.className}>{c.label}</th>
          ))}
          {showLocation && <th className="col-location">Location</th>}
          <th className="col-actions" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {items.map((node, i) => (
          <Row key={node.id} node={node} index={i} onRowClick={handleRowClick} onToggle={toggle} table={props} />
        ))}
      </tbody>
    </table>
  );
}

function Row<T extends BrowserItem>({
  node,
  index,
  onRowClick,
  onToggle,
  table,
}: {
  node: T;
  index: number;
  onRowClick: (e: MouseEvent, index: number) => void;
  onToggle: (index: number) => void;
  table: FileTableProps<T>;
}) {
  const { selected, onSelectionChange, showLocation, locationRoot, onOpen, onOpenLocation, onDownload, actions, onAction } = table;
  const { draggable, onDropNodes, onDropFiles, extraColumns = [] } = table;
  const isFolder = node.type === 'folder';
  const isSelected = selected.has(node.id);
  const drop = useDropTarget(
    isFolder
      ? {
          onDropNodes: onDropNodes && ((ids) => onDropNodes(ids, node)),
          onDropFiles: onDropFiles && ((items) => onDropFiles(items, node)),
          canDropNodes: () => !dragState.ids.includes(node.id),
        }
      : {},
  );

  const onDragStart = (e: DragEvent) => {
    const ids = isSelected ? [...selected] : [node.id];
    if (!isSelected) onSelectionChange(new Set([node.id]));
    dragState.ids = ids;
    dragState.items = table.items.filter((n) => ids.includes(n.id));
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

  const rootName = locationRoot(node);
  const location = [...(rootName === null ? [] : [rootName]), ...(node.path ?? []).map((p) => p.name)].join(' / ');
  return (
    <tr
      className={`${isSelected ? 'selected' : ''} ${drop.isOver ? 'drop-over' : ''}`}
      aria-selected={isSelected}
      draggable={draggable}
      onDragStart={draggable ? onDragStart : undefined}
      onDragEnd={() => {
        dragState.ids = [];
        dragState.items = [];
      }}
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
          {node.shared && (
            <span className="shared-mark" title="Shared" aria-label="Shared">
              <Icon name="share" size={14} />
            </span>
          )}
        </span>
      </td>
      <td className="col-size">{isFolder ? '—' : formatBytes(node.size)}</td>
      <td className="col-type">{typeLabel(node.mimeType, node.type)}</td>
      <td className="col-modified">{formatDate(node.updatedAt)}</td>
      {extraColumns.map((c) => (
        <td key={c.key} className={c.className}>{c.render(node)}</td>
      ))}
      {showLocation && (
        <td className="col-location">
          <button
            className="link muted"
            title={location}
            onClick={(e) => {
              e.stopPropagation();
              onOpenLocation(node);
            }}
          >
            {location}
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
            <button className="icon-btn" title="Download" aria-label={`Download ${node.name}`} onClick={() => onDownload(node)}>
              <Icon name="download" />
            </button>
          )}
          {actions
            .filter((a) => actionApplies(a, [node]))
            .map((a) => (
              <button
                key={a.id}
                className={`icon-btn ${a.danger ? 'danger' : ''}`}
                title={a.label}
                aria-label={`${a.label} ${node.name}`}
                onClick={() => onAction(a, node)}
              >
                <Icon name={a.icon} />
              </button>
            ))}
        </div>
      </td>
    </tr>
  );
}
