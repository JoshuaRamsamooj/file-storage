import type { BrowserItem, Permission } from '../../api/types';
import type { IconName } from '../Icon';

/**
 * Something the user can do with items in the file browser, beyond the
 * built-in Preview and Download. The page that hosts the browser decides
 * which actions exist (e.g. a public link has none); the browser decides
 * where to offer them (row buttons, selection bar, keyboard shortcuts) and
 * hides those the user's access does not allow. New features add an action
 * here rather than new UI in each page.
 */
export interface ItemAction<T extends BrowserItem = BrowserItem> {
  id: string;
  label: string;
  icon: IconName;
  /** Minimum access to the listed items; defaults to 'view'. */
  requires?: Permission;
  /** Can be applied to several selected items at once. */
  multi?: boolean;
  danger?: boolean;
  /** Keyboard keys that trigger it for the current selection (e.g. 'Delete', 'F2'). */
  keys?: string[];
  /** Only offered for some items (e.g. files only). */
  appliesTo?: (item: T) => boolean;
  run: (items: T[]) => void;
}

const LEVEL: Record<Permission, number> = { view: 1, edit: 2, manage: 3 };

export const allowedActions = <T extends BrowserItem>(actions: ItemAction<T>[], permission: Permission) =>
  actions.filter((a) => LEVEL[permission] >= LEVEL[a.requires ?? 'view']);

/** Whether the action can run on exactly these items. */
export const actionApplies = <T extends BrowserItem>(a: ItemAction<T>, items: T[]) =>
  items.length > 0 && (items.length === 1 || !!a.multi) && items.every((n) => a.appliesTo?.(n) ?? true);
