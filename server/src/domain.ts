import type { Category } from './lib/mime.js';

export type NodeType = 'folder' | 'file';
export type ConflictStrategy = 'rename' | 'replace' | 'fail';

/** A file or folder as persisted. `blobKey` is internal and never exposed. */
export interface NodeRecord {
  id: string;
  parentId: string | null;
  type: NodeType;
  name: string;
  size: number;
  mimeType: string | null;
  blobKey: string | null;
  checksumSha256: string | null;
  createdAt: number;
  updatedAt: number;
}

export const SORT_FIELDS = ['name', 'size', 'updatedAt', 'createdAt', 'type'] as const;
export type SortField = (typeof SORT_FIELDS)[number];

export interface NodeQuery {
  /** Folder to list; null = root. */
  parentId: string | null;
  /** Include all descendants of `parentId`, not just direct children. */
  recursive: boolean;
  /** Case-insensitive substring match on name. */
  text?: string;
  type?: NodeType;
  category?: Category;
  minSize?: number;
  maxSize?: number;
  /** Epoch ms, inclusive. */
  modifiedAfter?: number;
  /** Epoch ms, inclusive. */
  modifiedBefore?: number;
  sort: SortField;
  order: 'asc' | 'desc';
  limit: number;
  offset: number;
}

export interface PathSegment {
  id: string;
  name: string;
}
