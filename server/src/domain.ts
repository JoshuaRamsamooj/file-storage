import type { Category } from './lib/mime.js';

export type NodeType = 'folder' | 'file';
export type ConflictStrategy = 'rename' | 'replace' | 'fail';

export const ORG_ROLES = ['admin', 'member'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/**
 * The authenticated caller, attached to each request. Every user belongs to
 * exactly one organization (tenant); `role` governs organization management.
 */
export interface Principal {
  id: string;
  email: string;
  name: string;
  orgId: string;
  role: OrgRole;
}

/**
 * A space is an independent file tree:
 *  - personal:     private to one user
 *  - organization: shared by every member of the organization
 *  - group:        shared by the members of one user group
 */
export type SpaceKind = 'personal' | 'organization' | 'group';

export const SHARE_ROLES = ['viewer', 'editor'] as const;
/** What a user who was given an item directly may do with it. */
export type ShareRole = (typeof SHARE_ROLES)[number];

/**
 * A user's effective access to a node, from weakest to strongest:
 *  - view:   see, list and download (a viewer share)
 *  - edit:   also create, upload, rename, move and delete inside it (an editor share)
 *  - manage: everything, including sharing and moving between spaces
 *            (membership of the node's space)
 */
export type Permission = 'view' | 'edit' | 'manage';
export const PERMISSION_LEVEL: Record<Permission, number> = { view: 1, edit: 2, manage: 3 };

/** A file or folder as persisted. `blobKey` is internal and never exposed. */
export interface NodeRecord {
  id: string;
  spaceId: string;
  /** null = top level of the space. */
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
  /** Spaces to search (already access-checked). Non-recursive listings use exactly one. */
  spaceIds: string[];
  /** Folder to list; null = top level of the space. */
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
