import { useCallback, useEffect, useState } from 'react';
import type { Place } from '../api/types';

const UUID = '[0-9a-f-]{36}';

/**
 * What the URL hash points at:
 *  - #/folder/<id>     a folder (its space is looked up from the folder)
 *  - #/space/<id>      the top level of a space
 *  - #/                the default space (the user's personal space)
 *  - #/admin           organization settings: members, invitations, groups, sharing
 *  - #/admin/structure organization settings: units, reporting lines, titles
 *  - #/admin/chart     organization settings: the org chart
 *  - #/shared          items other people shared with the user
 *  - #/invite/<token>  an invitation link (handled on the sign-up page)
 *  - #/s/<token>[/<folder id>]  a public link (works without signing in)
 */
export type AdminTab = 'members' | 'structure' | 'chart';

export type Route =
  | { view: 'files'; spaceId: string | null; folderId: string | null }
  | { view: 'admin'; tab: AdminTab }
  | { view: 'shared' }
  | { view: 'invite'; token: string }
  | { view: 'public'; token: string; folderId: string | null };

export function parseRoute(hash: string): Route {
  let m = new RegExp(`^#/folder/(${UUID})$`, 'i').exec(hash);
  if (m) return { view: 'files', spaceId: null, folderId: m[1]! };
  m = new RegExp(`^#/space/(${UUID})$`, 'i').exec(hash);
  if (m) return { view: 'files', spaceId: m[1]!, folderId: null };
  if (hash === '#/admin') return { view: 'admin', tab: 'members' };
  if (hash === '#/admin/structure') return { view: 'admin', tab: 'structure' };
  if (hash === '#/admin/chart') return { view: 'admin', tab: 'chart' };
  if (hash === '#/shared') return { view: 'shared' };
  m = new RegExp(`^#/s/([\\w-]{16,128})(?:/(${UUID}))?$`, 'i').exec(hash);
  if (m) return { view: 'public', token: m[1]!, folderId: m[2] ?? null };
  m = /^#\/invite\/([\w-]{1,256})$/.exec(hash);
  if (m) return { view: 'invite', token: m[1]! };
  return { view: 'files', spaceId: null, folderId: null };
}

export const placeHash = (p: Place) => (p.folderId ? `#/folder/${p.folderId}` : `#/space/${p.spaceId}`);

/** Current route kept in the URL hash, for deep links and back/forward. */
export function useRoute(): [Route, (hash: string) => void] {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const go = useCallback((hash: string) => {
    window.location.hash = hash;
  }, []);
  return [route, go];
}

export const publicHash = (token: string, folderId: string | null = null) => `#/s/${token}${folderId ? `/${folderId}` : ''}`;

/** Full URL of a public link, for copying. */
export const publicUrl = (token: string) => `${window.location.origin}${window.location.pathname}${publicHash(token)}`;
