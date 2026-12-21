import { NetworkError, toApiError } from './errors';
import type {
  CreateUploadInput,
  FsNode,
  Group,
  Invitation,
  InvitationPreview,
  ListParams,
  ListResult,
  Member,
  MemberListItem,
  Page,
  PageQuery,
  Organization,
  OrgRole,
  ChartQuery,
  ChartSlice,
  PeopleQuery,
  PersonSummary,
  UnitDetail,
  UnitTree,
  OrgUnit,
  Person,
  PersonDetail,
  PositionInput,
  UnitInput,
  PathSegment,
  Permission,
  Place,
  PublicLinkInfo,
  PublicNode,
  Share,
  SharedItem,
  ShareLink,
  ShareRole,
  Sharing,
  SharingPolicy,
  Space,
  UploadSession,
  User,
} from './types';

/** Query string from defined values ("?a=1&b=x"), or "" if there are none. */
function qs(params: object): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false);
  return entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}` : '';
}

/** Body fields addressing a folder, or the top level of a space. */
const placeBody = (p: Place) => (p.folderId ? { parentId: p.folderId } : { spaceId: p.spaceId, parentId: null });

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Where file content comes from: the signed-in API, or a public link. */
export interface ContentSource {
  downloadUrl(id: string): string;
  /** URL that displays the file in the browser when its type allows it (the server decides). */
  inlineUrl(id: string): string;
  /** Reads up to `maxBytes` from the start of a file (Range request). */
  readHead(id: string, size: number, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; truncated: boolean }>;
}

/** Thin typed wrapper over the REST API. */
export class ApiClient implements ContentSource {
  /** Called when a request is rejected because the session is missing or expired. */
  onUnauthorized: (() => void) | undefined;

  constructor(
    readonly baseUrl = '/api',
    // Wrapped (not stored bare) so window.fetch is never invoked with the wrong `this`.
    readonly fetch: FetchFn = (input, init) => globalThis.fetch(input, init),
  ) {}

  /** Lets transports report a 401 they received outside request(). */
  notifyUnauthorized(): void {
    this.onUnauthorized?.();
  }

  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await this.fetch(this.baseUrl + path, {
        method,
        signal,
        credentials: 'include',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new NetworkError((err as Error)?.message);
    }
    if (!res.ok) {
      const err = await toApiError(res);
      // Failed sign-ins are 401s too, but they don't mean "session expired".
      if (res.status === 401 && !path.startsWith('/auth/')) this.notifyUnauthorized();
      throw err;
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  me(signal?: AbortSignal): Promise<{ user: User }> {
    return this.request('GET', '/auth/me', undefined, signal);
  }

  /** Registers a new organization with the caller as its admin. */
  signUp(input: { organizationName: string; name: string; email: string; password: string }): Promise<{ user: User }> {
    return this.request('POST', '/auth/signup', input);
  }

  getInvitation(token: string, signal?: AbortSignal): Promise<{ invitation: InvitationPreview }> {
    return this.request('GET', `/auth/invitations/${encodeURIComponent(token)}`, undefined, signal);
  }

  acceptInvitation(token: string, input: { name: string; password: string }): Promise<{ user: User }> {
    return this.request('POST', `/auth/invitations/${encodeURIComponent(token)}/accept`, input);
  }

  signIn(input: { email: string; password: string }): Promise<{ user: User }> {
    return this.request('POST', '/auth/signin', input);
  }

  signOut(): Promise<void> {
    return this.request('POST', '/auth/signout');
  }

  spaces(signal?: AbortSignal): Promise<{ items: Space[] }> {
    return this.request('GET', '/spaces', undefined, signal);
  }

  list(params: ListParams, signal?: AbortSignal): Promise<ListResult> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, String(v));
    }
    if (params.parentId === null) qs.set('parentId', 'root');
    return this.request('GET', `/nodes?${qs}`, undefined, signal);
  }

  /** The item, its path (from the shared item, for items shared with the user) and the user's access. */
  get(id: string, signal?: AbortSignal): Promise<{ node: FsNode; path: PathSegment[]; permission: Permission }> {
    return this.request('GET', `/nodes/${id}`, undefined, signal);
  }

  createFolder(place: Place, name: string): Promise<FsNode> {
    return this.request('POST', '/folders', { ...placeBody(place), name });
  }

  ensurePath(target: { spaceId: string; parentId: string | null }, path: string[]): Promise<FsNode> {
    return this.request('POST', '/folders/ensure-path', {
      ...placeBody({ spaceId: target.spaceId, folderId: target.parentId }),
      path,
    });
  }

  rename(id: string, name: string): Promise<FsNode> {
    return this.request('PATCH', `/nodes/${id}`, { name });
  }

  /** Moves items into a folder or the top of a space, possibly in another space. */
  move(ids: string[], target: Place): Promise<{ items: FsNode[] }> {
    const { spaceId, parentId } = placeBody(target);
    return this.request('POST', '/nodes/move', { ids, targetSpaceId: spaceId, targetParentId: parentId });
  }

  remove(ids: string[]): Promise<{ deleted: number }> {
    return this.request('POST', '/nodes/delete', { ids });
  }

  downloadUrl(id: string): string {
    return `${this.baseUrl}/files/${id}/content`;
  }

  /** URL that displays the file in the browser when its type allows it (the server decides). */
  inlineUrl(id: string): string {
    return `${this.baseUrl}/files/${id}/content?disposition=inline`;
  }

  readHead(id: string, size: number, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    return this.readHeadFrom(this.downloadUrl(id), size, maxBytes, signal);
  }

  private async readHeadFrom(
    url: string,
    size: number,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    const truncated = size > maxBytes;
    let res: Response;
    try {
      res = await this.fetch(url, {
        signal,
        credentials: 'include',
        headers: truncated ? { Range: `bytes=0-${maxBytes - 1}` } : undefined,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new NetworkError((err as Error)?.message);
    }
    if (!res.ok) {
      if (res.status === 401) this.notifyUnauthorized();
      throw await toApiError(res);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    // A server that ignored the Range header sent everything: trim locally.
    return { bytes: bytes.length > maxBytes ? bytes.subarray(0, maxBytes) : bytes, truncated };
  }

  createUpload(input: CreateUploadInput): Promise<UploadSession> {
    return this.request('POST', '/uploads', input);
  }

  getUpload(id: string): Promise<UploadSession> {
    return this.request('GET', `/uploads/${id}`);
  }

  completeUpload(id: string): Promise<FsNode> {
    return this.request('POST', `/uploads/${id}/complete`, {});
  }

  abortUpload(id: string): Promise<void> {
    return this.request('DELETE', `/uploads/${id}`);
  }

  // ---------------------------------------------------------------- organization

  organization(): Promise<{ organization: Organization }> {
    return this.request('GET', '/org');
  }

  renameOrganization(name: string): Promise<{ organization: Organization }> {
    return this.request('PATCH', '/org', { name });
  }

  setSharingPolicy(sharing: Partial<SharingPolicy>): Promise<{ organization: Organization }> {
    return this.request('PATCH', '/org', { sharing });
  }

  /** Members by name, paged and searchable. */
  members(query: PageQuery = {}, signal?: AbortSignal): Promise<Page<MemberListItem>> {
    return this.request('GET', `/org/members${qs(query)}`, undefined, signal);
  }

  setMemberRole(userId: string, role: OrgRole): Promise<Member> {
    return this.request('PATCH', `/org/members/${userId}`, { role });
  }

  removeMember(userId: string): Promise<void> {
    return this.request('DELETE', `/org/members/${userId}`);
  }

  invitations(signal?: AbortSignal): Promise<{ items: Invitation[] }> {
    return this.request('GET', '/org/invitations', undefined, signal);
  }

  invite(email: string, role: OrgRole): Promise<{ invitation: Invitation; token: string }> {
    return this.request('POST', '/org/invitations', { email, role });
  }

  revokeInvitation(id: string): Promise<void> {
    return this.request('DELETE', `/org/invitations/${id}`);
  }

  groups(signal?: AbortSignal): Promise<{ items: Group[] }> {
    return this.request('GET', '/org/groups', undefined, signal);
  }

  createGroup(name: string, memberIds: string[] = []): Promise<Group> {
    return this.request('POST', '/org/groups', { name, memberIds });
  }

  renameGroup(id: string, name: string): Promise<Group> {
    return this.request('PATCH', `/org/groups/${id}`, { name });
  }

  deleteGroup(id: string): Promise<void> {
    return this.request('DELETE', `/org/groups/${id}`);
  }

  addGroupMember(groupId: string, userId: string): Promise<Group> {
    return this.request('PUT', `/org/groups/${groupId}/members/${userId}`);
  }

  removeGroupMember(groupId: string, userId: string): Promise<Group> {
    return this.request('DELETE', `/org/groups/${groupId}/members/${userId}`);
  }

  groupMembers(groupId: string, query: PageQuery = {}, signal?: AbortSignal): Promise<Page<{ id: string; name: string; email: string }>> {
    return this.request('GET', `/org/groups/${groupId}/members${qs(query)}`, undefined, signal);
  }

  // ---------------------------------------------------------------- organization structure

  /** The unit tree with member counts. */
  units(signal?: AbortSignal): Promise<UnitTree> {
    return this.request('GET', '/org/units', undefined, signal);
  }

  unit(id: string, signal?: AbortSignal): Promise<UnitDetail> {
    return this.request('GET', `/org/units/${id}`, undefined, signal);
  }

  /** Search and filter people, one page at a time. */
  people(query: PeopleQuery = {}, signal?: AbortSignal): Promise<Page<PersonSummary>> {
    const { forManagerOf, ...rest } = query;
    return this.request('GET', `/org/people${qs({ ...rest, forManagerOf: forManagerOf?.join(',') })}`, undefined, signal);
  }

  /** A bounded slice of the reporting lines for the org chart. */
  chart(query: ChartQuery = {}, signal?: AbortSignal): Promise<ChartSlice> {
    return this.request('GET', `/org/chart${qs(query)}`, undefined, signal);
  }

  createUnit(input: UnitInput & { name: string }): Promise<OrgUnit> {
    return this.request('POST', '/org/units', input);
  }

  /** Rename, describe, move (with everything below it) or change the lead. */
  updateUnit(id: string, input: UnitInput): Promise<OrgUnit> {
    return this.request('PATCH', `/org/units/${id}`, input);
  }

  /** Its sub-units and members move up to its parent. */
  deleteUnit(id: string): Promise<void> {
    return this.request('DELETE', `/org/units/${id}`);
  }

  person(id: string, signal?: AbortSignal): Promise<PersonDetail> {
    return this.request('GET', `/org/people/${id}`, undefined, signal);
  }

  updatePosition(id: string, input: PositionInput): Promise<PersonSummary> {
    return this.request('PATCH', `/org/people/${id}`, input);
  }

  /** All or nothing. */
  assignPeople(userIds: string[], input: Omit<PositionInput, 'title'>): Promise<{ items: Person[] }> {
    return this.request('POST', '/org/people/assign', { userIds, ...input });
  }

  // ---------------------------------------------------------------- sharing

  /** Who an item is shared with and its public link (members of its space only). */
  sharing(nodeId: string, signal?: AbortSignal): Promise<Sharing> {
    return this.request('GET', `/nodes/${nodeId}/sharing`, undefined, signal);
  }

  /** Shares an item with a user by email, or changes their role if already shared. */
  share(nodeId: string, email: string, role: ShareRole): Promise<Share> {
    return this.request('POST', `/nodes/${nodeId}/shares`, { email, role });
  }

  setShareRole(shareId: string, role: ShareRole): Promise<Share> {
    return this.request('PATCH', `/shares/${shareId}`, { role });
  }

  /** Revokes a share, or (for the recipient) removes the item from "Shared with me". */
  removeShare(shareId: string): Promise<void> {
    return this.request('DELETE', `/shares/${shareId}`);
  }

  /** Creates the public link, or changes its expiry (the URL stays the same). */
  setLink(nodeId: string, expiresAt: string | null): Promise<ShareLink> {
    return this.request('PUT', `/nodes/${nodeId}/link`, { expiresAt });
  }

  removeLink(nodeId: string): Promise<void> {
    return this.request('DELETE', `/nodes/${nodeId}/link`);
  }

  sharedWithMe(signal?: AbortSignal): Promise<{ items: SharedItem[] }> {
    return this.request('GET', '/shared-with-me', undefined, signal);
  }

  // ---------------------------------------------------------------- public links (no sign-in)

  publicLink(token: string, signal?: AbortSignal): Promise<PublicLinkInfo> {
    return this.request('GET', `/public/links/${encodeURIComponent(token)}`, undefined, signal);
  }

  publicNode(token: string, id: string, signal?: AbortSignal): Promise<{ node: PublicNode; path: PathSegment[] }> {
    return this.request('GET', `/public/links/${encodeURIComponent(token)}/nodes/${id}`, undefined, signal);
  }

  /** Lists or searches a folder under a folder link; same parameters as list() (spaceId is ignored). */
  publicList(token: string, params: ListParams, signal?: AbortSignal): Promise<{ items: PublicNode[]; total: number }> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (k === 'spaceId' || v === undefined || v === null || v === '') continue;
      qs.set(k, String(v));
    }
    return this.request('GET', `/public/links/${encodeURIComponent(token)}/nodes?${qs}`, undefined, signal);
  }

  /** File content reached through a public link. */
  publicContent(token: string): ContentSource {
    const base = `${this.baseUrl}/public/links/${encodeURIComponent(token)}/files`;
    return {
      downloadUrl: (id) => `${base}/${id}/content`,
      inlineUrl: (id) => `${base}/${id}/content?disposition=inline`,
      readHead: (id, size, maxBytes, signal) => this.readHeadFrom(`${base}/${id}/content`, size, maxBytes, signal),
    };
  }
}

export const api = new ApiClient(import.meta.env?.VITE_API_BASE ?? '/api');
