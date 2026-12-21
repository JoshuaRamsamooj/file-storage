import type { UnitNode } from '../api/types';

/**
 * Lookup tables over the unit tree (the only part of the structure the client
 * holds in full; people are always fetched a page at a time). All walks guard
 * against loops, so malformed data can never hang the UI.
 */
export interface UnitIndex {
  units: Map<string, UnitNode>;
  /** Child units by parent id (null = top level), sorted by name. */
  childrenOf: Map<string | null, UnitNode[]>;
}

/** One collator for every comparison: creating one per call is ~45x slower on large lists. */
const collator = new Intl.Collator(undefined, { sensitivity: 'base' });
export const byName = (a: { name: string }, b: { name: string }) => collator.compare(a.name, b.name);

export function indexUnits(list: UnitNode[]): UnitIndex {
  const units = new Map(list.map((u) => [u.id, u]));
  const childrenOf = new Map<string | null, UnitNode[]>();
  for (const u of list) {
    // A parent missing from the list is treated as the top level.
    const key = u.parentId && units.has(u.parentId) ? u.parentId : null;
    const siblings = childrenOf.get(key);
    if (siblings) siblings.push(u);
    else childrenOf.set(key, [u]);
  }
  for (const siblings of childrenOf.values()) siblings.sort(byName);
  return { units, childrenOf };
}

/** Units from the top level down to `unitId` (inclusive). */
export function unitPath(index: UnitIndex, unitId: string): UnitNode[] {
  const path: UnitNode[] = [];
  const seen = new Set<string>();
  let cur = index.units.get(unitId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.unshift(cur);
    cur = cur.parentId ? index.units.get(cur.parentId) : undefined;
  }
  return path;
}

/** `unitId` and every unit below it. */
export function unitSubtree(index: UnitIndex, unitId: string): Set<string> {
  const out = new Set<string>();
  const stack = [unitId];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id) || !index.units.has(id)) continue;
    out.add(id);
    for (const c of index.childrenOf.get(id) ?? []) stack.push(c.id);
  }
  return out;
}

export interface FlatUnit {
  unit: UnitNode;
  depth: number;
}

/**
 * Units in tree order (each unit followed by its sub-units), for pickers.
 * Units in `exclude` are skipped along with everything below them.
 */
export function flattenUnits(index: UnitIndex, exclude: ReadonlySet<string> = new Set()): FlatUnit[] {
  const out: FlatUnit[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const unit of index.childrenOf.get(parentId) ?? []) {
      if (exclude.has(unit.id) || seen.has(unit.id)) continue;
      seen.add(unit.id);
      out.push({ unit, depth });
      walk(unit.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/**
 * Units whose name matches `query` plus their ancestors (so matches can be
 * shown in context), or null when the query is blank.
 */
export function matchingUnits(index: UnitIndex, query: string): Set<string> | null {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return null;
  const out = new Set<string>();
  for (const u of index.units.values()) {
    if (u.name.toLocaleLowerCase().includes(q)) for (const p of unitPath(index, u.id)) out.add(p.id);
  }
  return out;
}

/** "Ryan O’Connor" -> "RO" */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? [parts[0]!, parts[parts.length - 1]!] : parts;
  return letters.map((w) => Array.from(w)[0]!.toLocaleUpperCase()).join('');
}
