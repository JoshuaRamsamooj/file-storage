import { useState, type DragEvent } from 'react';
import type { BrowserItem } from '../api/types';
import { collectDroppedFiles, isFileDrag, isNodeDrag, readNodeDrag, type PickedItems } from '../lib/dnd';

export interface DropHandlers {
  /** Items from inside the app were dropped here. */
  onDropNodes?: (ids: string[]) => void;
  /** Files/folders from the OS were dropped here. */
  onDropFiles?: (items: Promise<PickedItems>) => void;
  /** Return false to refuse an internal drop (e.g. onto itself). */
  canDropNodes?: () => boolean;
}

/** Makes an element a drop target for internal moves and/or OS file uploads. */
export function useDropTarget({ onDropNodes, onDropFiles, canDropNodes }: DropHandlers) {
  const [isOver, setOver] = useState(false);

  const accepts = (e: DragEvent) =>
    (onDropNodes && isNodeDrag(e.dataTransfer) && (canDropNodes?.() ?? true)) ||
    (onDropFiles && isFileDrag(e.dataTransfer) && !isNodeDrag(e.dataTransfer));

  return {
    isOver,
    props: {
      onDragOver: (e: DragEvent) => {
        if (!accepts(e)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = isNodeDrag(e.dataTransfer) ? 'move' : 'copy';
        if (!isOver) setOver(true);
      },
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      },
      onDrop: (e: DragEvent) => {
        setOver(false);
        if (!accepts(e)) return;
        e.preventDefault();
        e.stopPropagation();
        if (isNodeDrag(e.dataTransfer)) {
          const ids = readNodeDrag(e.dataTransfer);
          if (ids.length) onDropNodes?.(ids);
        } else {
          onDropFiles?.(collectDroppedFiles(e.dataTransfer));
        }
      },
    },
  };
}

/**
 * What is being dragged right now (dataTransfer contents are unreadable
 * during dragover): the ids, and the items as listed where the drag started.
 */
export const dragState: { ids: string[]; items: BrowserItem[] } = { ids: [], items: [] };
