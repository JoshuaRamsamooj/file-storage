import { useState } from 'react';
import type { Place, Space } from '../api/types';
import { SpaceTrees } from './browser/FolderTree';
import { Modal } from './Modal';

const samePlace = (a: Place, b: Place) => a.spaceId === b.spaceId && a.folderId === b.folderId;

export function MoveDialog({
  count,
  movingIds,
  spaces,
  current,
  onMove,
  onClose,
}: {
  count: number;
  movingIds: string[];
  spaces: Space[];
  /** Where the items are now (if they share a location). */
  current: Place | null;
  onMove: (target: Place) => Promise<void>;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<Place | null>(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const crossSpace = !!(target && current && target.spaceId !== current.spaceId);
  const targetSpace = spaces.find((s) => s.id === target?.spaceId);
  return (
    <Modal
      title={`Move ${count} item${count === 1 ? '' : 's'}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={busy || !target || (current !== null && samePlace(target, current))}
            onClick={async () => {
              if (!target) return;
              setBusy(true);
              try {
                await onMove(target);
                onClose();
              } catch (err) {
                setError((err as Error).message);
                setBusy(false);
              }
            }}
          >
            Move here
          </button>
        </>
      }
    >
      <p className="muted">Choose a destination folder:</p>
      <div className="move-tree">
        <SpaceTrees spaces={spaces} selected={target} onSelect={setTarget} version={0} disabledIds={new Set(movingIds)} />
      </div>
      {crossSpace && targetSpace && (
        <p className="muted move-note">
          {targetSpace.kind === 'personal'
            ? 'Only you will be able to see the moved items.'
            : `Everyone with access to “${targetSpace.name}” will be able to see the moved items.`}
        </p>
      )}
      {error && <p className="form-error">{error}</p>}
    </Modal>
  );
}
