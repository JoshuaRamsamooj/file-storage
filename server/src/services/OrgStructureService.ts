import { randomUUID } from 'node:crypto';
import { transaction, type Db } from '../db/database.js';
import type { Principal } from '../domain.js';
import { AppError, conflict, notFound } from '../errors.js';
import { isUniqueViolation, normalizeLabel } from '../lib/names.js';
import { containsPattern, likeAny } from '../lib/sql.js';
import type { Logger } from '../logger.js';

/** Levels of nesting allowed, counting a top-level unit as 1. */
export const MAX_UNIT_DEPTH = 12;
export const MAX_UNITS_PER_ORG = 10_000;
export const MAX_UNIT_NAME = 100;
export const MAX_UNIT_DESCRIPTION = 500;
export const MAX_TITLE = 100;
/** Bound on management-chain walks (a safety net; loops are rejected on write). */
const MAX_CHAIN_LENGTH = 10_000;
/** Direct reports included in a person's details; the rest are paged through `searchPeople`. */
export const DETAIL_REPORTS = 50;
/** People with no manager and no reports listed with the org chart; the rest are counted. */
const CHART_LOOSE = 50;
/** Organizations whose reporting hierarchy is kept in memory (least recently built are dropped first). */
const HIERARCHY_CACHE_SIZE = 64;

/** An organizational unit (division, department, team...). */
export interface UnitDto {
  id: string;
  /** null = top level. */
  parentId: string | null;
  name: string;
  description: string;
  /** The member who heads the unit, if any. They need not be assigned to it. */
  leadId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A member's place in the structure. */
export interface PersonDto {
  id: string;
  name: string;
  email: string;
  title: string | null;
  unitId: string | null;
  managerId: string | null;
}

/** A person with the size of their team, as listed in tables, pickers and the org chart. */
export interface PersonSummaryDto extends PersonDto {
  directReports: number;
  /** Everyone below them, directly or indirectly. */
  totalReports: number;
  /**
   * Only when asked for (`forManagerOf`): false if making this person the
   * manager of those people would create a reporting loop.
   */
  canManage?: boolean;
  /** Only in people search results: the manager's name, for listing without another lookup. */
  managerName?: string | null;
}

/** A unit as shown in the unit tree: just enough to draw it, with member counts. */
export interface UnitNodeDto {
  id: string;
  parentId: string | null;
  name: string;
  leadId: string | null;
  /** People assigned to this unit itself. */
  memberCount: number;
  /** People in this unit and all its sub-units. */
  totalMembers: number;
}

export interface UnitTreeDto {
  items: UnitNodeDto[];
  stats: { people: number; unassigned: number };
}

export interface UnitDetailDto extends UnitDto {
  lead: PersonSummaryDto | null;
  /** From the top level down to this unit. */
  path: { id: string; name: string }[];
  memberCount: number;
  totalMembers: number;
}

export interface PeopleQuery {
  /** Case-insensitive match on name, email or title. */
  q?: string;
  unitId?: string;
  /** With `unitId`: also people in its sub-units. */
  includeSubunits?: boolean;
  /** Only people not in any unit. */
  unassigned?: boolean;
  /** Only this person's direct reports. */
  managerId?: string;
  /** Flag which results could manage all of these people without a loop (see `canManage`). */
  forManagerOf?: string[];
  limit: number;
  offset: number;
}

export interface PersonDetailDto {
  person: PersonSummaryDto;
  /** From the top-level unit down to the person's unit; empty if unassigned. */
  unitPath: { id: string; name: string }[];
  /** The person's manager, their manager, and so on up to the top (nearest first). */
  managers: PersonSummaryDto[];
  /** The first DETAIL_REPORTS direct reports by name; `person.directReports` has the count. */
  directReports: PersonSummaryDto[];
  /** Units this person leads. */
  leads: { id: string; name: string }[];
}

export interface ChartQuery {
  /** Start from this person instead of the tops of the reporting lines. */
  rootId?: string;
  /** Levels of reports to include below the starting people. */
  depth: number;
  /** Also include everything needed to show this person: the reports of every manager above them. */
  reveal?: string;
  /** Upper bound on people returned; a level that would exceed it is left out whole. */
  limit: number;
}

export interface ChartDto {
  /** The starting people, then their reports level by level (each manager's reports complete). */
  roots: string[];
  nodes: PersonSummaryDto[];
  /** A level was left out because it would have exceeded `limit`. */
  truncated: boolean;
  /** Without `rootId`: people with no manager and no reports (the first few, and how many). */
  loose: { items: PersonSummaryDto[]; total: number } | null;
  stats: { people: number; managers: number };
}

/** Who reports to whom in one organization, with team sizes. Rebuilt after reporting lines change. */
interface Hierarchy {
  manager: Map<string, string | null>;
  direct: Map<string, number>;
  total: Map<string, number>;
}

export interface CreateUnitInput {
  name: string;
  description?: string;
  parentId?: string | null;
  leadId?: string | null;
}

/** Omitted fields are left unchanged; null clears a field. */
export interface UpdateUnitInput {
  name?: string;
  description?: string;
  parentId?: string | null;
  leadId?: string | null;
}

/** Omitted fields are left unchanged; null clears a field. */
export interface PositionChange {
  title?: string | null;
  unitId?: string | null;
  managerId?: string | null;
}

interface UnitRow {
  id: string;
  parent_id: string | null;
  name: string;
  description: string;
  lead_user_id: string | null;
  created_at: number;
  updated_at: number;
}

interface PersonRow {
  id: string;
  name: string;
  email: string;
  title: string | null;
  unit_id: string | null;
  manager_id: string | null;
}

const UNIT_COLUMNS = 'id, parent_id, name, description, lead_user_id, created_at, updated_at';
const PERSON_COLUMNS = 'id, name, email, title, unit_id, manager_id';

const iso = (ms: number) => new Date(ms).toISOString();

const toUnit = (r: UnitRow): UnitDto => ({
  id: r.id,
  parentId: r.parent_id,
  name: r.name,
  description: r.description,
  leadId: r.lead_user_id,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const toPerson = (r: PersonRow): PersonDto => ({
  id: r.id,
  name: r.name,
  email: r.email,
  title: r.title,
  unitId: r.unit_id,
  managerId: r.manager_id,
});

const forbidden = () => new AppError(403, 'FORBIDDEN', 'Only organization admins can change the organization structure');

/** Optional free text: blank means "none". */
function normalizeOptional(raw: string | null | undefined, what: string, max: number): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  return raw.trim() === '' ? null : normalizeLabel(raw, what, max);
}

/**
 * The organization's structure: a tree of units, each member's unit, manager
 * and job title. Every member can read it; only admins can change it.
 *
 * Invariants (all checked inside one transaction per change):
 *  - everything stays within one organization (also enforced by the schema,
 *    so ids of another tenant behave exactly like ids that do not exist);
 *  - units form a tree at most MAX_UNIT_DEPTH levels deep, with unique
 *    sibling names;
 *  - reporting lines never loop (nobody manages themselves, even indirectly).
 *
 * The query helpers (unitPath, unitSubtreeIds, unitMemberIds, managerChain,
 * reportIds) are the building blocks for features that depend on the
 * structure; they take the organization id so callers cannot cross tenants.
 */
export class OrgStructureService {
  /** Per-organization reporting hierarchy (team sizes, loop checks for pickers), rebuilt lazily after changes. */
  private readonly hierarchies = new Map<string, Hierarchy>();

  constructor(
    private readonly db: Db,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  // ------------------------------------------------------------ reading (any member)

  /** The unit tree with member counts, plus organization-wide counts. Small even for large organizations. */
  listUnits(actor: Principal): UnitTreeDto {
    return transaction(this.db, () => {
      const rows = this.db
        .prepare('SELECT id, parent_id, name, lead_user_id FROM org_units WHERE org_id = ? ORDER BY name COLLATE NOCASE, id')
        .all(actor.orgId) as { id: string; parent_id: string | null; name: string; lead_user_id: string | null }[];
      const direct = new Map(
        (
          this.db
            .prepare('SELECT unit_id, COUNT(*) AS c FROM users WHERE org_id = ? AND unit_id IS NOT NULL GROUP BY unit_id')
            .all(actor.orgId) as { unit_id: string; c: number }[]
        ).map((r) => [r.unit_id, r.c]),
      );
      // Add each unit's own members to every unit above it.
      const parent = new Map(rows.map((r) => [r.id, r.parent_id]));
      const total = new Map<string, number>();
      for (const [unitId, count] of direct) {
        let cur: string | null | undefined = unitId;
        for (let depth = 0; cur && depth <= MAX_UNIT_DEPTH; depth++) {
          total.set(cur, (total.get(cur) ?? 0) + count);
          cur = parent.get(cur);
        }
      }
      const { people, unassigned } = this.db
        .prepare('SELECT COUNT(*) AS people, COUNT(*) - COUNT(unit_id) AS unassigned FROM users WHERE org_id = ?')
        .get(actor.orgId) as { people: number; unassigned: number };
      return {
        items: rows.map((r) => ({
          id: r.id,
          parentId: r.parent_id,
          name: r.name,
          leadId: r.lead_user_id,
          memberCount: direct.get(r.id) ?? 0,
          totalMembers: total.get(r.id) ?? 0,
        })),
        stats: { people, unassigned },
      };
    });
  }

  /** One unit with its description, lead, path and counts. */
  getUnit(actor: Principal, unitId: string): UnitDetailDto {
    return transaction(this.db, () => {
      const unit = this.requireUnit(actor.orgId, unitId, 'Unit');
      const subtree = this.unitSubtreeIds(actor.orgId, unitId);
      const count = (ids: string[]) =>
        (
          this.db
            .prepare(`SELECT COUNT(*) AS c FROM users WHERE org_id = ? AND unit_id IN (${ids.map(() => '?').join(',')})`)
            .get(actor.orgId, ...ids) as { c: number }
        ).c;
      return {
        ...unit,
        lead: unit.leadId ? (this.summaries(actor.orgId, [unit.leadId])[0] ?? null) : null,
        path: this.unitPath(actor.orgId, unitId),
        memberCount: count([unitId]),
        totalMembers: count(subtree),
      };
    });
  }

  /** Searches and filters people, sorted by name, one page at a time. */
  searchPeople(actor: Principal, query: PeopleQuery): { items: PersonSummaryDto[]; total: number } {
    return transaction(this.db, () => {
      const where = ['org_id = ?'];
      const params: (string | number)[] = [actor.orgId];
      if (query.q) {
        const like = containsPattern(query.q);
        where.push(likeAny(['name', 'email', 'title']));
        params.push(like, like, like);
      }
      if (query.unitId) {
        this.requireUnit(actor.orgId, query.unitId, 'Unit');
        const units = query.includeSubunits ? this.unitSubtreeIds(actor.orgId, query.unitId) : [query.unitId];
        where.push(`unit_id IN (${units.map(() => '?').join(',')})`);
        params.push(...units);
      }
      if (query.unassigned) where.push('unit_id IS NULL');
      if (query.managerId) {
        this.requirePerson(actor.orgId, query.managerId, 'Manager');
        where.push('manager_id = ?');
        params.push(query.managerId);
      }
      const clause = where.join(' AND ');
      const { c: total } = this.db.prepare(`SELECT COUNT(*) AS c FROM users WHERE ${clause}`).get(...params) as { c: number };
      const rows = this.db
        .prepare(`SELECT ${PERSON_COLUMNS} FROM users WHERE ${clause} ORDER BY name COLLATE NOCASE, email, id LIMIT ? OFFSET ?`)
        .all(...params, query.limit, query.offset) as unknown as PersonRow[];
      const items = this.summarize(actor.orgId, rows);
      const managerIds = [...new Set(items.map((p) => p.managerId).filter((m): m is string => !!m))];
      const managerNames = new Map(this.rowsByIds(actor.orgId, managerIds).map((r) => [r.id, r.name]));
      for (const item of items) item.managerName = item.managerId ? (managerNames.get(item.managerId) ?? null) : null;
      if (query.forManagerOf?.length) {
        const h = this.hierarchyOf(actor.orgId);
        const subjects = new Set(query.forManagerOf);
        for (const item of items) {
          // Loops if the candidate is one of them or (indirectly) reports to one of them.
          item.canManage = !subjects.has(item.id) && !this.chainFrom(h, item.id).some((m) => subjects.has(m));
        }
      }
      return { items, total };
    });
  }

  /** One member with their unit path, management chain, first direct reports and the units they lead. */
  getPerson(actor: Principal, userId: string): PersonDetailDto {
    return transaction(this.db, () => {
      const person = this.summaries(actor.orgId, [userId])[0];
      if (!person) throw notFound('Member');
      return {
        person,
        unitPath: person.unitId ? this.unitPath(actor.orgId, person.unitId) : [],
        managers: this.summaries(actor.orgId, this.managerChain(actor.orgId, userId)),
        directReports: this.summarize(
          actor.orgId,
          this.db
            .prepare(`SELECT ${PERSON_COLUMNS} FROM users WHERE org_id = ? AND manager_id = ? ORDER BY name COLLATE NOCASE, email LIMIT ?`)
            .all(actor.orgId, userId, DETAIL_REPORTS) as unknown as PersonRow[],
        ),
        leads: this.db
          .prepare('SELECT id, name FROM org_units WHERE org_id = ? AND lead_user_id = ? ORDER BY name COLLATE NOCASE')
          .all(actor.orgId, userId) as { id: string; name: string }[],
      };
    });
  }

  /**
   * The part of the reporting lines the org chart shows: the starting people
   * and a few levels of reports, never more than `limit` people. The chart
   * asks for more as people are expanded.
   */
  chart(actor: Principal, query: ChartQuery): ChartDto {
    return transaction(this.db, () => {
      const h = this.hierarchyOf(actor.orgId);
      let roots: string[];
      if (query.rootId) {
        this.requirePerson(actor.orgId, query.rootId, 'Member');
        roots = [query.rootId];
      } else {
        // Tops of the reporting lines that have a team, biggest first.
        roots = [...h.manager].filter(([id, m]) => m === null && (h.direct.get(id) ?? 0) > 0).map(([id]) => id);
      }
      const nodes = new Map<string, PersonSummaryDto>();
      for (const p of this.summaries(actor.orgId, roots)) nodes.set(p.id, p);
      roots = roots.filter((id) => nodes.has(id));
      if (!query.rootId) {
        roots.sort((a, b) => (h.total.get(b) ?? 0) - (h.total.get(a) ?? 0) || nodes.get(a)!.name.localeCompare(nodes.get(b)!.name));
      }

      let truncated = false;
      let frontier = roots.filter((id) => (h.direct.get(id) ?? 0) > 0);
      for (let level = 0; level < query.depth && frontier.length; level++) {
        const size = frontier.reduce((n, id) => n + (h.direct.get(id) ?? 0), 0);
        if (nodes.size + size > query.limit) {
          truncated = true;
          break;
        }
        const next = this.reportsOf(actor.orgId, frontier);
        for (const p of next) nodes.set(p.id, p);
        frontier = next.filter((p) => p.directReports > 0).map((p) => p.id);
      }

      if (query.reveal) {
        this.requirePerson(actor.orgId, query.reveal, 'Member');
        const chain = this.chainFrom(h, query.reveal);
        for (const p of this.summaries(actor.orgId, [query.reveal, ...chain])) nodes.set(p.id, p);
        for (const p of this.reportsOf(actor.orgId, chain)) nodes.set(p.id, p);
      }

      let loose: ChartDto['loose'] = null;
      if (!query.rootId) {
        const looseIds = [...h.manager].filter(([id, m]) => m === null && !(h.direct.get(id) ?? 0)).map(([id]) => id);
        const items = looseIds.length
          ? this.summarize(
              actor.orgId,
              this.db
                .prepare(
                  `SELECT ${PERSON_COLUMNS} FROM users u WHERE org_id = ? AND manager_id IS NULL
                     AND NOT EXISTS (SELECT 1 FROM users r WHERE r.manager_id = u.id)
                   ORDER BY name COLLATE NOCASE, email LIMIT ?`,
                )
                .all(actor.orgId, CHART_LOOSE) as unknown as PersonRow[],
            )
          : [];
        loose = { items, total: looseIds.length };
      }
      const managers = [...h.direct.values()].filter((n) => n > 0).length;
      return { roots, nodes: [...nodes.values()], truncated, loose, stats: { people: h.manager.size, managers } };
    });
  }

  // ------------------------------------------------------------ query helpers

  /** Units from the top level down to `unitId` (inclusive); empty if it is not in the organization. */
  unitPath(orgId: string, unitId: string): { id: string; name: string }[] {
    return this.db
      .prepare(
        `WITH RECURSIVE up(id, parent_id, name, depth) AS (
           SELECT id, parent_id, name, 0 FROM org_units WHERE id = ? AND org_id = ?
           UNION ALL
           SELECT u.id, u.parent_id, u.name, up.depth + 1
             FROM org_units u JOIN up ON u.id = up.parent_id
            WHERE up.depth < ?
         )
         SELECT id, name FROM up ORDER BY depth DESC`,
      )
      .all(unitId, orgId, MAX_UNIT_DEPTH) as { id: string; name: string }[];
  }

  /** `unitId` and every unit below it; empty if it is not in the organization. */
  unitSubtreeIds(orgId: string, unitId: string): string[] {
    return (
      this.db
        .prepare(
          `WITH RECURSIVE down(id, depth) AS (
             SELECT id, 0 FROM org_units WHERE id = ? AND org_id = ?
             UNION ALL
             SELECT u.id, down.depth + 1 FROM org_units u JOIN down ON u.parent_id = down.id WHERE down.depth < ?
           )
           SELECT id FROM down`,
        )
        .all(unitId, orgId, MAX_UNIT_DEPTH) as { id: string }[]
    ).map((r) => r.id);
  }

  /** Members assigned to the unit, optionally including everyone in its sub-units. */
  unitMemberIds(orgId: string, unitId: string, opts: { includeSubunits?: boolean } = {}): string[] {
    const units = opts.includeSubunits ? this.unitSubtreeIds(orgId, unitId) : [unitId];
    if (!units.length) return [];
    return (
      this.db
        .prepare(`SELECT id FROM users WHERE org_id = ? AND unit_id IN (${units.map(() => '?').join(',')}) ORDER BY id`)
        .all(orgId, ...units) as { id: string }[]
    ).map((r) => r.id);
  }

  /** The member's manager, their manager, and so on; nearest first. */
  managerChain(orgId: string, userId: string): string[] {
    // Loops are prevented on write; the depth bound and de-duplication only
    // make sure a read could never run away if one ever slipped in.
    const rows = this.db
      .prepare(
        `WITH RECURSIVE chain(id, depth) AS (
           SELECT manager_id, 1 FROM users WHERE id = ? AND org_id = ? AND manager_id IS NOT NULL
           UNION ALL
           SELECT u.manager_id, c.depth + 1 FROM users u JOIN chain c ON u.id = c.id
            WHERE u.manager_id IS NOT NULL AND c.depth < ?
         )
         SELECT id FROM chain ORDER BY depth`,
      )
      .all(userId, orgId, MAX_CHAIN_LENGTH) as { id: string }[];
    return [...new Set(rows.map((r) => r.id))];
  }

  /** Members who report to `userId`, directly or (with `indirect`) through others. */
  reportIds(orgId: string, userId: string, opts: { indirect?: boolean } = {}): string[] {
    if (!opts.indirect) {
      return (
        this.db.prepare('SELECT id FROM users WHERE org_id = ? AND manager_id = ? ORDER BY id').all(orgId, userId) as {
          id: string;
        }[]
      ).map((r) => r.id);
    }
    return (
      this.db
        .prepare(
          `WITH RECURSIVE down(id) AS (
             SELECT id FROM users WHERE org_id = ? AND manager_id = ?
             UNION
             SELECT u.id FROM users u JOIN down d ON u.manager_id = d.id WHERE u.id <> ?
           )
           SELECT id FROM down ORDER BY id`,
        )
        .all(orgId, userId, userId) as { id: string }[]
    ).map((r) => r.id);
  }

  // ------------------------------------------------------------ units

  createUnit(actor: Principal, input: CreateUnitInput): UnitDto {
    this.requireAdmin(actor);
    const name = normalizeLabel(input.name, 'Unit name', MAX_UNIT_NAME);
    const description = normalizeOptional(input.description, 'Description', MAX_UNIT_DESCRIPTION) ?? '';
    const parentId = input.parentId ?? null;
    const leadId = input.leadId ?? null;
    const id = randomUUID();
    transaction(this.db, () => {
      const { c } = this.db.prepare('SELECT COUNT(*) AS c FROM org_units WHERE org_id = ?').get(actor.orgId) as { c: number };
      if (c >= MAX_UNITS_PER_ORG) {
        throw conflict('UNIT_LIMIT', `An organization can have at most ${MAX_UNITS_PER_ORG} units`);
      }
      if (parentId) {
        this.requireUnit(actor.orgId, parentId, 'Parent unit');
        this.assertDepth(actor.orgId, parentId, 1);
      }
      if (leadId) this.requirePerson(actor.orgId, leadId, 'Unit lead');
      const now = this.now();
      this.guardSiblingName(name, () =>
        this.db
          .prepare(
            `INSERT INTO org_units (id, org_id, parent_id, name, description, lead_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, actor.orgId, parentId, name, description, leadId, now, now),
      );
    });
    this.logger.info('org.unit_created', { orgId: actor.orgId, unitId: id, parentId, by: actor.id });
    return this.unitDto(actor.orgId, id);
  }

  /** Renames, re-describes, re-parents (moves, with everything below it) or changes the lead of a unit. */
  updateUnit(actor: Principal, unitId: string, input: UpdateUnitInput): UnitDto {
    this.requireAdmin(actor);
    const name = input.name === undefined ? undefined : normalizeLabel(input.name, 'Unit name', MAX_UNIT_NAME);
    const description = normalizeOptional(input.description, 'Description', MAX_UNIT_DESCRIPTION);
    let moved = false;
    transaction(this.db, () => {
      const unit = this.requireUnit(actor.orgId, unitId, 'Unit');
      const parentId = input.parentId === undefined ? unit.parentId : input.parentId;
      if (parentId !== unit.parentId) {
        moved = true;
        if (parentId !== null) {
          this.requireUnit(actor.orgId, parentId, 'Parent unit');
          if (this.unitPath(actor.orgId, parentId).some((u) => u.id === unitId)) {
            throw conflict('UNIT_CYCLE', 'A unit cannot be moved into itself or one of its own sub-units');
          }
          this.assertDepth(actor.orgId, parentId, this.subtreeHeight(actor.orgId, unitId));
        }
      }
      const leadId = input.leadId === undefined ? unit.leadId : input.leadId;
      if (leadId && leadId !== unit.leadId) this.requirePerson(actor.orgId, leadId, 'Unit lead');
      const finalName = name ?? unit.name;
      this.guardSiblingName(finalName, () =>
        this.db
          .prepare(
            `UPDATE org_units SET name = ?, description = ?, parent_id = ?, lead_user_id = ?, updated_at = ?
              WHERE id = ? AND org_id = ?`,
          )
          .run(
            finalName,
            description === undefined ? unit.description : (description ?? ''),
            parentId,
            leadId,
            this.now(),
            unitId,
            actor.orgId,
          ),
      );
    });
    this.logger.info('org.unit_updated', {
      orgId: actor.orgId,
      unitId,
      by: actor.id,
      fields: Object.keys(input).filter((k) => input[k as keyof UpdateUnitInput] !== undefined),
      moved,
    });
    return this.unitDto(actor.orgId, unitId);
  }

  /**
   * Deletes a unit. Nothing below it is lost: its sub-units and members move
   * up to its parent (or to the top level / unassigned). Idempotent.
   */
  deleteUnit(actor: Principal, unitId: string): void {
    this.requireAdmin(actor);
    const result = transaction(this.db, () => {
      const unit = this.findUnit(actor.orgId, unitId);
      if (!unit) return null;
      const clash = this.db
        .prepare(
          `SELECT c.name FROM org_units c
             JOIN org_units s ON s.org_id = c.org_id AND s.id <> ? AND s.name = c.name COLLATE NOCASE
                             AND COALESCE(s.parent_id, '') = COALESCE(?, '')
            WHERE c.org_id = ? AND c.parent_id = ?
            LIMIT 1`,
        )
        .get(unitId, unit.parentId, actor.orgId, unitId) as { name: string } | undefined;
      if (clash) {
        throw conflict(
          'NAME_CONFLICT',
          `Cannot delete "${unit.name}": its sub-unit "${clash.name}" would clash with a unit of the same name one level up. Rename or move it first.`,
          { name: clash.name },
        );
      }
      const now = this.now();
      const units = this.db
        .prepare('UPDATE org_units SET parent_id = ?, updated_at = ? WHERE org_id = ? AND parent_id = ?')
        .run(unit.parentId, now, actor.orgId, unitId).changes;
      const people = this.db
        .prepare('UPDATE users SET unit_id = ?, updated_at = ? WHERE org_id = ? AND unit_id = ?')
        .run(unit.parentId, now, actor.orgId, unitId).changes;
      this.db.prepare('DELETE FROM org_units WHERE id = ? AND org_id = ?').run(unitId, actor.orgId);
      return { units: Number(units), people: Number(people), parentId: unit.parentId };
    });
    if (result) {
      this.logger.info('org.unit_deleted', {
        orgId: actor.orgId,
        unitId,
        by: actor.id,
        movedUnits: result.units,
        movedPeople: result.people,
        movedTo: result.parentId,
      });
    }
  }

  // ------------------------------------------------------------ positions

  /** Changes one member's title, unit and/or manager. */
  updatePosition(actor: Principal, userId: string, change: PositionChange): PersonSummaryDto {
    const [person] = this.applyPositions(actor, [userId], change);
    return this.summaries(actor.orgId, [person!.id])[0]!;
  }

  /** Puts several members in a unit and/or under a manager, all or nothing. */
  assign(actor: Principal, userIds: string[], change: Omit<PositionChange, 'title'>): PersonDto[] {
    return this.applyPositions(actor, userIds, { unitId: change.unitId, managerId: change.managerId });
  }

  /**
   * Before a member is deleted, their direct reports move to the member's own
   * manager so reporting lines stay connected. (Units they lead lose their
   * lead through the foreign key.) Must run inside the caller's transaction.
   */
  detachMemberInTransaction(orgId: string, userId: string): void {
    this.db
      .prepare(
        `UPDATE users SET manager_id = (SELECT manager_id FROM users WHERE id = ? AND org_id = ?), updated_at = ?
          WHERE org_id = ? AND manager_id = ?`,
      )
      .run(userId, orgId, this.now(), orgId, userId);
    this.invalidateHierarchy(orgId);
  }

  // ------------------------------------------------------------ helpers

  private applyPositions(actor: Principal, rawIds: string[], change: PositionChange): PersonDto[] {
    this.requireAdmin(actor);
    const userIds = [...new Set(rawIds)];
    const title = normalizeOptional(change.title, 'Title', MAX_TITLE);
    const { unitId, managerId } = change;
    const people = transaction(this.db, () => {
      const people = userIds.map((id) => this.requirePerson(actor.orgId, id, 'Member'));
      if (unitId) this.requireUnit(actor.orgId, unitId, 'Unit');
      if (managerId) {
        const manager = this.requirePerson(actor.orgId, managerId, 'Manager');
        // Assigning everyone the same manager loops only if the manager
        // already reports, directly or not, to one of them (or is one of them).
        const above = new Set([managerId, ...this.managerChain(actor.orgId, managerId)]);
        const looped = people.find((p) => above.has(p.id));
        if (looped) {
          throw conflict(
            'MANAGER_CYCLE',
            looped.id === managerId
              ? `${looped.name} cannot be their own manager`
              : `${looped.name} cannot report to ${manager.name}, who already reports to them`,
            { userId: looped.id, managerId },
          );
        }
      }
      const update = this.db.prepare(
        `UPDATE users SET title = CASE WHEN ? THEN ? ELSE title END,
                          unit_id = CASE WHEN ? THEN ? ELSE unit_id END,
                          manager_id = CASE WHEN ? THEN ? ELSE manager_id END,
                          updated_at = ?
          WHERE id = ? AND org_id = ?`,
      );
      const now = this.now();
      for (const p of people) {
        update.run(
          title !== undefined ? 1 : 0,
          title ?? null,
          unitId !== undefined ? 1 : 0,
          unitId ?? null,
          managerId !== undefined ? 1 : 0,
          managerId ?? null,
          now,
          p.id,
          actor.orgId,
        );
      }
      if (managerId !== undefined) this.invalidateHierarchy(actor.orgId);
      return userIds.map((id) => this.requirePerson(actor.orgId, id, 'Member'));
    });
    this.logger.info('org.positions_updated', {
      orgId: actor.orgId,
      by: actor.id,
      userIds,
      fields: (['title', 'unitId', 'managerId'] as const).filter((k) => change[k] !== undefined),
    });
    return people;
  }

  /** Reporting hierarchy of an organization, built once and kept until reporting lines change. */
  private hierarchyOf(orgId: string): Hierarchy {
    const cached = this.hierarchies.get(orgId);
    if (cached) return cached;
    const rows = this.db.prepare('SELECT id, manager_id FROM users WHERE org_id = ?').all(orgId) as {
      id: string;
      manager_id: string | null;
    }[];
    const manager = new Map(rows.map((r) => [r.id, r.manager_id]));
    const children = new Map<string, string[]>();
    const direct = new Map<string, number>();
    for (const [id, m] of manager) {
      if (!m || !manager.has(m)) continue;
      const list = children.get(m);
      if (list) list.push(id);
      else children.set(m, [id]);
      direct.set(m, (direct.get(m) ?? 0) + 1);
    }
    // Pre-order walk from the tops; in reverse, every child comes before its manager.
    const order: string[] = [];
    const stack = [...manager].filter(([, m]) => !m || !manager.has(m)).map(([id]) => id);
    while (stack.length) {
      const id = stack.pop()!;
      order.push(id);
      for (const c of children.get(id) ?? []) stack.push(c);
    }
    const total = new Map<string, number>();
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i]!;
      const sum = (children.get(id) ?? []).reduce((n, c) => n + 1 + (total.get(c) ?? 0), 0);
      if (sum) total.set(id, sum);
    }
    const h = { manager, direct, total };
    if (this.hierarchies.size >= HIERARCHY_CACHE_SIZE) this.hierarchies.delete(this.hierarchies.keys().next().value!);
    this.hierarchies.set(orgId, h);
    return h;
  }

  private invalidateHierarchy(orgId: string): void {
    this.hierarchies.delete(orgId);
  }

  /** Managers above `userId`, nearest first, from the cached hierarchy. */
  private chainFrom(h: Hierarchy, userId: string): string[] {
    const chain: string[] = [];
    const seen = new Set([userId]);
    let cur = h.manager.get(userId);
    while (cur && !seen.has(cur) && chain.length < MAX_CHAIN_LENGTH) {
      seen.add(cur);
      chain.push(cur);
      cur = h.manager.get(cur);
    }
    return chain;
  }

  private summarize(orgId: string, rows: PersonRow[]): PersonSummaryDto[] {
    const h = this.hierarchyOf(orgId);
    return rows.map((r) => ({ ...toPerson(r), directReports: h.direct.get(r.id) ?? 0, totalReports: h.total.get(r.id) ?? 0 }));
  }

  /** Summaries of these people, in the order given (unknown ids are skipped). */
  private summaries(orgId: string, ids: string[]): PersonSummaryDto[] {
    const rows = this.rowsByIds(orgId, ids);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return this.summarize(
      orgId,
      ids.map((id) => byId.get(id)).filter((r): r is PersonRow => !!r),
    );
  }

  /** Direct reports of these managers, by name. */
  private reportsOf(orgId: string, managerIds: string[]): PersonSummaryDto[] {
    const out: PersonRow[] = [];
    for (let i = 0; i < managerIds.length; i += 500) {
      const chunk = managerIds.slice(i, i + 500);
      out.push(
        ...(this.db
          .prepare(
            `SELECT ${PERSON_COLUMNS} FROM users WHERE org_id = ? AND manager_id IN (${chunk.map(() => '?').join(',')})
             ORDER BY name COLLATE NOCASE, email`,
          )
          .all(orgId, ...chunk) as unknown as PersonRow[]),
      );
    }
    return this.summarize(orgId, out);
  }

  private rowsByIds(orgId: string, ids: string[]): PersonRow[] {
    const out: PersonRow[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      out.push(
        ...(this.db
          .prepare(`SELECT ${PERSON_COLUMNS} FROM users WHERE org_id = ? AND id IN (${chunk.map(() => '?').join(',')})`)
          .all(orgId, ...chunk) as unknown as PersonRow[]),
      );
    }
    return out;
  }

  private unitDto(orgId: string, unitId: string): UnitDto {
    const row = this.db.prepare(`SELECT ${UNIT_COLUMNS} FROM org_units WHERE id = ? AND org_id = ?`).get(unitId, orgId) as
      | UnitRow
      | undefined;
    if (!row) throw notFound('Unit');
    return toUnit(row);
  }

  private findUnit(orgId: string, unitId: string): UnitDto | null {
    const row = this.db.prepare(`SELECT ${UNIT_COLUMNS} FROM org_units WHERE id = ? AND org_id = ?`).get(unitId, orgId) as
      | UnitRow
      | undefined;
    return row ? toUnit(row) : null;
  }

  private requireUnit(orgId: string, unitId: string, what: string): UnitDto {
    const unit = this.findUnit(orgId, unitId);
    if (!unit) throw notFound(what);
    return unit;
  }

  private requirePerson(orgId: string, userId: string, what: string): PersonDto {
    const row = this.db.prepare(`SELECT ${PERSON_COLUMNS} FROM users WHERE id = ? AND org_id = ?`).get(userId, orgId) as
      | PersonRow
      | undefined;
    if (!row) throw notFound(what);
    return toPerson(row);
  }

  /** Levels in the subtree rooted at `unitId`, counting itself (a unit with no sub-units is 1). */
  private subtreeHeight(orgId: string, unitId: string): number {
    const { h } = this.db
      .prepare(
        `WITH RECURSIVE down(id, depth) AS (
           SELECT id, 1 FROM org_units WHERE id = ? AND org_id = ?
           UNION ALL
           SELECT u.id, down.depth + 1 FROM org_units u JOIN down ON u.parent_id = down.id WHERE down.depth <= ?
         )
         SELECT MAX(depth) AS h FROM down`,
      )
      .get(unitId, orgId, MAX_UNIT_DEPTH) as { h: number | null };
    return h ?? 1;
  }

  /** Placing `height` levels under `parentId` must not exceed MAX_UNIT_DEPTH. */
  private assertDepth(orgId: string, parentId: string, height: number): void {
    if (this.unitPath(orgId, parentId).length + height > MAX_UNIT_DEPTH) {
      throw conflict('DEPTH_LIMIT', `Units can be nested at most ${MAX_UNIT_DEPTH} levels deep`, { max: MAX_UNIT_DEPTH });
    }
  }

  private requireAdmin(actor: Principal): void {
    if (actor.role !== 'admin') throw forbidden();
  }

  private guardSiblingName<T>(name: string, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw conflict('NAME_CONFLICT', `There is already a unit named "${name}" here`, { name });
      }
      throw err;
    }
  }
}
