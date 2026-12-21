import { describe, expect, it } from 'vitest';
import type { UnitNode } from '../src/api/types';
import { byName, flattenUnits, indexUnits, initials, matchingUnits, unitPath, unitSubtree } from '../src/lib/orgTree';

const unit = (id: string, name: string, parentId: string | null = null): UnitNode => ({
  id,
  name,
  parentId,
  leadId: null,
  memberCount: 0,
  totalMembers: 0,
});

//  Engineering            Sales
//  ├─ platform
//  │  └─ Infra
//  └─ Apps
const index = indexUnits([
  unit('eng', 'Engineering'),
  unit('sales', 'Sales'),
  unit('plat', 'platform', 'eng'),
  unit('apps', 'Apps', 'eng'),
  unit('infra', 'Infra', 'plat'),
]);

describe('indexUnits', () => {
  it('groups children by parent, sorted by name case-insensitively', () => {
    expect(index.childrenOf.get(null)!.map((u) => u.id)).toEqual(['eng', 'sales']);
    expect(index.childrenOf.get('eng')!.map((u) => u.id)).toEqual(['apps', 'plat']);
  });

  it('treats a missing parent as the top level', () => {
    const i = indexUnits([unit('a', 'A', 'gone')]);
    expect(i.childrenOf.get(null)!.map((u) => u.id)).toEqual(['a']);
  });
});

describe('walks', () => {
  it('finds paths and subtrees', () => {
    expect(unitPath(index, 'infra').map((u) => u.id)).toEqual(['eng', 'plat', 'infra']);
    expect(unitPath(index, 'missing')).toEqual([]);
    expect([...unitSubtree(index, 'eng')].sort()).toEqual(['apps', 'eng', 'infra', 'plat']);
  });

  it('flattens in tree order with depth, skipping excluded subtrees', () => {
    expect(flattenUnits(index).map((f) => `${f.depth}:${f.unit.id}`)).toEqual(['0:eng', '1:apps', '1:plat', '2:infra', '0:sales']);
    expect(flattenUnits(index, new Set(['plat'])).map((f) => f.unit.id)).toEqual(['eng', 'apps', 'sales']);
  });

  it('matches names with their ancestors for context', () => {
    expect(matchingUnits(index, '  ')).toBeNull();
    expect([...matchingUnits(index, 'INF')!].sort()).toEqual(['eng', 'infra', 'plat']);
    expect(matchingUnits(index, 'nothing')!.size).toBe(0);
  });

  it('survives a loop in the data', () => {
    const looped = indexUnits([unit('a', 'A', 'b'), unit('b', 'B', 'a')]);
    expect(unitPath(looped, 'a').length).toBe(2);
    expect(unitSubtree(looped, 'a').size).toBe(2);
    expect(flattenUnits(looped)).toEqual([]); // neither is reachable from the top level
  });
});

describe('helpers', () => {
  it('compares names case- and accent-insensitively', () => {
    expect(['b', 'A', 'é', 'C'].map((name) => ({ name })).sort(byName).map((x) => x.name)).toEqual(['A', 'b', 'C', 'é']);
  });

  it('sorts 70,000 names quickly (one shared collator)', () => {
    const names = Array.from({ length: 70_000 }, (_, i) => ({ name: `Person ${((i * 2654435761) >>> 0).toString(16)}` }));
    const t = performance.now();
    names.sort(byName);
    expect(performance.now() - t).toBeLessThan(2000);
  });

  it('makes initials', () => {
    expect(initials('Ryan O’Connor')).toBe('RO');
    expect(initials('Mary Ann de la Cruz')).toBe('MC');
    expect(initials('  cher ')).toBe('C');
    expect(initials('Élodie Zoë')).toBe('ÉZ');
  });
});
