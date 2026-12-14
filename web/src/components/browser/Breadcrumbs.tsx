import type { PathSegment } from '../../api/types';
import { dragState, useDropTarget } from '../../hooks/useDropTarget';
import type { PickedItems } from '../../lib/dnd';
import { Icon, type IconName } from '../Icon';

/** The top of what is being browsed: a space, "Shared with me", or a public link. */
export interface CrumbRoot {
  name: string;
  icon: IconName;
  onClick: () => void;
  /** Whether things can be dropped onto it (it is a folder location). */
  droppable: boolean;
}

interface Props {
  root: CrumbRoot | null;
  /** Folders below the root, down to the current one. */
  path: PathSegment[];
  onNavigate: (folderId: string) => void;
  /** Drops onto a crumb; `folderId` null means the root. Omit to disable. */
  onDropNodes?: (ids: string[], folderId: string | null) => void;
  onDropFiles?: (items: Promise<PickedItems>, folderId: string | null) => void;
}

export function Breadcrumbs({ root, path, onNavigate, onDropNodes, onDropFiles }: Props) {
  if (!root) return <nav className="breadcrumbs" aria-label="Folder path" />;
  return (
    <nav className="breadcrumbs" aria-label="Folder path">
      <Icon name={root.icon} className="icon-space crumb-icon" />
      <Crumb
        folderId={null}
        name={root.name}
        last={path.length === 0}
        onClick={root.onClick}
        onDropNodes={root.droppable ? onDropNodes : undefined}
        onDropFiles={root.droppable ? onDropFiles : undefined}
      />
      {path.map((c, i) => (
        <Crumb
          key={c.id}
          folderId={c.id}
          name={c.name}
          last={i === path.length - 1}
          onClick={() => onNavigate(c.id)}
          onDropNodes={onDropNodes}
          onDropFiles={onDropFiles}
        />
      ))}
    </nav>
  );
}

function Crumb({
  folderId,
  name,
  last,
  onClick,
  onDropNodes,
  onDropFiles,
}: { folderId: string | null; name: string; last: boolean; onClick: () => void } & Pick<Props, 'onDropNodes' | 'onDropFiles'>) {
  const drop = useDropTarget({
    onDropNodes: onDropNodes && ((ids) => onDropNodes(ids, folderId)),
    onDropFiles: onDropFiles && ((items) => onDropFiles(items, folderId)),
    canDropNodes: () => !(folderId && dragState.ids.includes(folderId)),
  });
  return (
    <>
      {folderId !== null && <Icon name="chevron" size={12} className="crumb-sep" />}
      <button
        className={`crumb ${last ? 'current' : ''} ${drop.isOver ? 'drop-over' : ''}`}
        onClick={onClick}
        aria-current={last ? 'page' : undefined}
        {...drop.props}
      >
        {name}
      </button>
    </>
  );
}
