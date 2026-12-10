import { useState } from 'react';
import { FolderTree } from './FolderTree';
import { Modal } from './Modal';

export function MoveDialog({
  count,
  movingIds,
  currentParentId,
  onMove,
  onClose,
}: {
  count: number;
  movingIds: string[];
  currentParentId: string | null;
  onMove: (targetId: string | null) => Promise<void>;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<string | null>(currentParentId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal
      title={`Move ${count} item${count === 1 ? '' : 's'}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={busy || target === currentParentId}
            onClick={async () => {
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
        <FolderTree selectedId={target} onSelect={setTarget} version={0} disabledIds={new Set(movingIds)} />
      </div>
      {error && <p className="form-error">{error}</p>}
    </Modal>
  );
}
