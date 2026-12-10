import type { PathSegment } from '../api/types';
import { dragState, useDropTarget } from '../hooks/useDropTarget';
import type { PickedItems } from '../lib/dnd';
import { Icon } from './Icon';

interface Props {
  path: PathSegment[];
  onNavigate: (id: string | null) => void;
  onDropNodes: (ids: string[], targetId: string | null) => void;
  onDropFiles: (items: Promise<PickedItems>, targetId: string | null) => void;
}

export function Breadcrumbs({ path, onNavigate, onDropNodes, onDropFiles }: Props) {
  const crumbs: { id: string | null; name: string }[] = [{ id: null, name: 'All files' }, ...path];
  return (
    <nav className="breadcrumbs" aria-label="Folder path">
      {crumbs.map((c, i) => (
        <Crumb
          key={c.id ?? 'root'}
          {...c}
          last={i === crumbs.length - 1}
          onNavigate={onNavigate}
          onDropNodes={onDropNodes}
          onDropFiles={onDropFiles}
        />
      ))}
    </nav>
  );
}

function Crumb({
  id,
  name,
  last,
  onNavigate,
  onDropNodes,
  onDropFiles,
}: { id: string | null; name: string; last: boolean } & Omit<Props, 'path'>) {
  const drop = useDropTarget({
    onDropNodes: (ids) => onDropNodes(ids, id),
    onDropFiles: (items) => onDropFiles(items, id),
    canDropNodes: () => !(id && dragState.ids.includes(id)),
  });
  return (
    <>
      <button
        className={`crumb ${last ? 'current' : ''} ${drop.isOver ? 'drop-over' : ''}`}
        onClick={() => onNavigate(id)}
        aria-current={last ? 'page' : undefined}
        {...drop.props}
      >
        {name}
      </button>
      {!last && <Icon name="chevron" size={12} className="crumb-sep" />}
    </>
  );
}
