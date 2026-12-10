/** Mirrors the server's public DTOs. */
export type NodeType = 'folder' | 'file';
export type Category = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'other';
export type SortField = 'name' | 'size' | 'updatedAt' | 'createdAt' | 'type';
export type ConflictStrategy = 'rename' | 'replace' | 'fail';

export interface PathSegment {
  id: string;
  name: string;
}

export interface FsNode {
  id: string;
  parentId: string | null;
  type: NodeType;
  name: string;
  size: number;
  mimeType: string | null;
  category: Category | null;
  checksumSha256: string | null;
  createdAt: string;
  updatedAt: string;
  /** Present for recursive/search results: ancestors from root to the parent. */
  path?: PathSegment[];
}

export interface ListParams {
  parentId: string | null;
  recursive?: boolean;
  q?: string;
  type?: NodeType;
  category?: Category;
  minSize?: number;
  maxSize?: number;
  modifiedAfter?: string;
  modifiedBefore?: string;
  sort?: SortField;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface ListResult {
  items: FsNode[];
  total: number;
  limit: number;
  offset: number;
}

export interface UploadSession {
  id: string;
  parentId: string | null;
  fileName: string;
  size: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  status: 'pending' | 'completing' | 'completed';
  onConflict: ConflictStrategy;
  receivedChunks: number[];
  bytesReceived: number;
  expiresAt: string;
  file?: FsNode;
}

export interface CreateUploadInput {
  parentId: string | null;
  fileName: string;
  size: number;
  mimeType?: string;
  chunkSize?: number;
  onConflict?: ConflictStrategy;
}

export interface User {
  id: string;
  email: string;
  name: string;
  createdAt: string;
}
