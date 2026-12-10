/** Custom drag type for moving items inside the app (vs. files dragged in from the OS). */
export const NODE_DRAG_TYPE = 'application/x-fss-node-ids';

export interface PickedFile {
  file: File;
  /** Folders between the drop target and the file, e.g. ["photos", "2024"]. */
  relativeDir: string[];
}

export interface PickedItems {
  files: PickedFile[];
  /** Directories that contained no files (so they would otherwise be lost). */
  emptyDirs: string[][];
}

export const isNodeDrag = (dt: DataTransfer | null) => !!dt && Array.from(dt.types).includes(NODE_DRAG_TYPE);
export const isFileDrag = (dt: DataTransfer | null) => !!dt && Array.from(dt.types).includes('Files');

export function readNodeDrag(dt: DataTransfer): string[] {
  try {
    const ids = JSON.parse(dt.getData(NODE_DRAG_TYPE));
    return Array.isArray(ids) ? ids.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Captures dropped entries. Must be called synchronously inside the drop
 * handler: the DataTransfer is emptied once the event returns. The returned
 * promise then walks directories asynchronously.
 */
export function collectDroppedFiles(dt: DataTransfer): Promise<PickedItems> {
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) {
    return Promise.resolve({ files: Array.from(dt.files).map((file) => ({ file, relativeDir: [] })), emptyDirs: [] });
  }
  return walkEntries(entries);
}

async function walkEntries(roots: FileSystemEntry[]): Promise<PickedItems> {
  const result: PickedItems = { files: [], emptyDirs: [] };
  const visit = async (entry: FileSystemEntry, dir: string[]) => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
      result.files.push({ file, relativeDir: dir });
    } else if (entry.isDirectory) {
      const children = await readAll((entry as FileSystemDirectoryEntry).createReader());
      const path = [...dir, entry.name];
      if (children.length === 0) result.emptyDirs.push(path);
      for (const child of children) await visit(child, path);
    }
  };
  for (const root of roots) await visit(root, []);
  return result;
}

/** readEntries returns results in batches (100 in Chrome); keep reading until empty. */
async function readAll(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  const all: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
    if (batch.length === 0) return all;
    all.push(...batch);
  }
}

/** Files from an <input type="file" webkitdirectory> keep their path in webkitRelativePath. */
export function filesFromInput(list: FileList): PickedFile[] {
  return Array.from(list).map((file) => {
    const parts = (file.webkitRelativePath || file.name).split('/');
    return { file, relativeDir: parts.slice(0, -1) };
  });
}
