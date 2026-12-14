/** Mirrors the server's public DTOs. */
export type NodeType = 'folder' | 'file';
export type Category = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'other';
export type SortField = 'name' | 'size' | 'updatedAt' | 'createdAt' | 'type';
export type ConflictStrategy = 'rename' | 'replace' | 'fail';

export interface PathSegment {
  id: string;
  name: string;
}

/** What the file viewer needs to know about a file. */
export interface ViewerFile {
  id: string;
  type: NodeType;
  name: string;
  size: number;
  mimeType: string | null;
  category: Category | null;
}

/**
 * What the file browser shows for an item, wherever it comes from (the
 * signed-in API or a public link). Browser features should only rely on
 * these fields so they work everywhere.
 */
export interface BrowserItem extends ViewerFile {
  /** null = top of what is being browsed (space top level, or the linked item). */
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Present in search results: folders from the top of what is being browsed down to the parent. */
  path?: PathSegment[];
  /** In listings for space members: the item has user shares or a public link. */
  shared?: boolean;
}

export interface FsNode extends BrowserItem {
  spaceId: string;
  checksumSha256: string | null;
}

/**
 * The user's access to an item: 'manage' as a member of its space, otherwise
 * what it was shared with them as ('edit' for editors, 'view' for viewers).
 */
export type Permission = 'view' | 'edit' | 'manage';

export interface ListParams {
  /** Required unless `parentId` is set or this is a recursive search across all spaces. */
  spaceId?: string | null;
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
  /** The user's access to the listed folder or space (absent for searches across all spaces). */
  permission?: Permission;
  limit: number;
  offset: number;
}

export interface UploadSession {
  id: string;
  spaceId: string | null;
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
  spaceId?: string;
  parentId: string | null;
  fileName: string;
  size: number;
  mimeType?: string;
  chunkSize?: number;
  onConflict?: ConflictStrategy;
}

export type OrgRole = 'admin' | 'member';

export interface User {
  id: string;
  email: string;
  name: string;
  role: OrgRole;
  organization: { id: string; name: string; sharing: SharingPolicy };
  createdAt: string;
}

/** What the organization lets members share. */
export interface SharingPolicy {
  publicLinks: boolean;
  externalSharing: boolean;
}

export type SpaceKind = 'personal' | 'organization' | 'group';

/** An independent file tree the user can access. */
export interface Space {
  id: string;
  kind: SpaceKind;
  name: string;
  groupId: string | null;
}

/** A folder, or the top level of a space (folderId null). */
export interface Place {
  spaceId: string;
  folderId: string | null;
}

export interface Organization {
  id: string;
  name: string;
  sharing: SharingPolicy;
  createdAt: string;
}

export interface Member {
  id: string;
  email: string;
  name: string;
  role: OrgRole;
  createdAt: string;
}

export interface Invitation {
  id: string;
  email: string;
  role: OrgRole;
  invitedBy: { id: string; name: string } | null;
  createdAt: string;
  expiresAt: string;
}

export interface InvitationPreview {
  organizationName: string;
  email: string;
  role: OrgRole;
  expiresAt: string;
}

export interface Group {
  id: string;
  name: string;
  spaceId: string;
  memberIds: string[];
  createdAt: string;
}

// ------------------------------------------------------------ sharing

export type ShareRole = 'viewer' | 'editor';

export interface Share {
  id: string;
  nodeId: string;
  role: ShareRole;
  user: { id: string; name: string; email: string; organizationName: string; external: boolean };
  /** False while the organization disallows sharing outside it (the share is kept). */
  active: boolean;
  sharedBy: { id: string; name: string } | null;
  createdAt: string;
}

export interface ShareLink {
  id: string;
  token: string;
  expiresAt: string | null;
  /** False if expired or public links are turned off. */
  active: boolean;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
}

export interface Sharing {
  link: ShareLink | null;
  shares: Share[];
  policy: SharingPolicy;
}

export interface SharedItem {
  share: {
    id: string;
    role: ShareRole;
    sharedBy: { name: string; email: string } | null;
    organizationName: string;
    external: boolean;
    createdAt: string;
  };
  node: FsNode;
}

/** An item seen through a public link; `parentId` is null for the linked item itself. */
export type PublicNode = BrowserItem;

export interface PublicLinkInfo {
  root: PublicNode;
  organizationName: string;
  expiresAt: string | null;
}
