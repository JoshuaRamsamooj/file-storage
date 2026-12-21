import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrations.js';
import { MAX_UNIT_DEPTH } from '../src/services/OrgStructureService.js';
import { invitedAgent, setup, signedInAgent, type Agent, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.cleanup();
});

interface Unit {
  id: string;
  parentId: string | null;
  name: string;
  description: string;
  leadId: string | null;
}
interface Person {
  id: string;
  name: string;
  email: string;
  title: string | null;
  unitId: string | null;
  managerId: string | null;
}

/** The unit tree and the first page of people (enough for these small organizations). */
const structure = async (agent: Agent = ctx.api) => ({
  units: (await agent.get('/api/org/units').expect(200)).body.items as Unit[],
  people: (await agent.get('/api/org/people').query({ limit: 200 }).expect(200)).body.items as Person[],
});
const createUnit = async (body: Record<string, unknown>, agent: Agent = ctx.api) =>
  (await agent.post('/api/org/units').send(body).expect(201)).body as Unit;
const meId = async (agent: Agent = ctx.api) => (await agent.get('/api/auth/me').expect(200)).body.user.id as string;
const person = (s: { people: Person[] }, id: string) => s.people.find((p) => p.id === id)!;
const MISSING = '00000000-0000-4000-8000-000000000000';

/** Admin plus three invited members; returns their ids. */
async function team() {
  const alice = await invitedAgent(ctx.app, ctx.api, 'alice@example.com');
  const bob = await invitedAgent(ctx.app, ctx.api, 'bob@example.com');
  const carol = await invitedAgent(ctx.app, ctx.api, 'carol@example.com');
  return {
    owner: await meId(),
    alice: await meId(alice),
    bob: await meId(bob),
    carol: await meId(carol),
    aliceAgent: alice,
  };
}

describe('units', () => {
  it('starts empty with every member unassigned', async () => {
    const s = await structure();
    expect(s.units).toEqual([]);
    expect(s.people).toHaveLength(1);
    expect(s.people[0]).toMatchObject({ email: 'owner@example.com', title: null, unitId: null, managerId: null });
  });

  it('creates nested units with a description and a lead', async () => {
    const owner = await meId();
    const eng = await createUnit({ name: '  Engineering ', description: 'Builds things', leadId: owner });
    expect(eng).toMatchObject({ name: 'Engineering', parentId: null, description: 'Builds things', leadId: owner });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    expect(platform.parentId).toBe(eng.id);
    expect(platform.description).toBe('');
    const s = await structure();
    expect(s.units.map((u) => u.name)).toEqual(['Engineering', 'Platform']);
  });

  it('keeps sibling names unique, case-insensitively, but allows them elsewhere', async () => {
    const eng = await createUnit({ name: 'Engineering' });
    const sales = await createUnit({ name: 'Sales' });
    const res = await ctx.api.post('/api/org/units').send({ name: 'engineering' }).expect(409);
    expect(res.body.error.code).toBe('NAME_CONFLICT');
    await createUnit({ name: 'Operations', parentId: eng.id });
    await createUnit({ name: 'Operations', parentId: sales.id });
    await ctx.api.post('/api/org/units').send({ name: 'OPERATIONS', parentId: eng.id }).expect(409);
    // Renaming into a clash is rejected too.
    await ctx.api.patch(`/api/org/units/${sales.id}`).send({ name: 'ENGINEERING' }).expect(409);
  });

  it('validates input', async () => {
    await ctx.api.post('/api/org/units').send({ name: '   ' }).expect(400);
    await ctx.api.post('/api/org/units').send({ name: 'x'.repeat(101) }).expect(400);
    await ctx.api.post('/api/org/units').send({ name: 'a\u0007b' }).expect(400);
    await ctx.api.post('/api/org/units').send({ name: 'Ok', description: 'd'.repeat(501) }).expect(400);
    await ctx.api.post('/api/org/units').send({ name: 'Ok', parentId: 'nope' }).expect(400);
    await ctx.api.post('/api/org/units').send({ name: 'Ok', parentId: MISSING }).expect(404);
    await ctx.api.post('/api/org/units').send({ name: 'Ok', leadId: MISSING }).expect(404);
    const unit = await createUnit({ name: 'Ok' });
    await ctx.api.patch(`/api/org/units/${unit.id}`).send({}).expect(400);
  });

  it('renames, re-describes, changes and clears the lead', async () => {
    const { alice } = await team();
    const unit = await createUnit({ name: 'Eng', description: 'old' });
    let res = await ctx.api.patch(`/api/org/units/${unit.id}`).send({ name: 'Engineering', leadId: alice }).expect(200);
    expect(res.body).toMatchObject({ name: 'Engineering', description: 'old', leadId: alice });
    res = await ctx.api.patch(`/api/org/units/${unit.id}`).send({ description: '', leadId: null }).expect(200);
    expect(res.body).toMatchObject({ name: 'Engineering', description: '', leadId: null });
  });

  it('moves a unit with everything below it, and back to the top level', async () => {
    const eng = await createUnit({ name: 'Engineering' });
    const product = await createUnit({ name: 'Product' });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    const infra = await createUnit({ name: 'Infra', parentId: platform.id });
    await ctx.api.patch(`/api/org/units/${platform.id}`).send({ parentId: product.id }).expect(200);
    const s = await structure();
    expect(s.units.find((u) => u.id === platform.id)!.parentId).toBe(product.id);
    expect(s.units.find((u) => u.id === infra.id)!.parentId).toBe(platform.id);
    const res = await ctx.api.patch(`/api/org/units/${platform.id}`).send({ parentId: null }).expect(200);
    expect(res.body.parentId).toBeNull();
  });

  it('rejects moving a unit into itself or below itself', async () => {
    const eng = await createUnit({ name: 'Engineering' });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    const infra = await createUnit({ name: 'Infra', parentId: platform.id });
    for (const target of [eng.id, platform.id, infra.id]) {
      const res = await ctx.api.patch(`/api/org/units/${eng.id}`).send({ parentId: target }).expect(409);
      expect(res.body.error.code).toBe('UNIT_CYCLE');
    }
    expect((await structure()).units.find((u) => u.id === eng.id)!.parentId).toBeNull();
  });

  it(`limits nesting to ${MAX_UNIT_DEPTH} levels, including when moving a subtree`, async () => {
    let parentId: string | null = null;
    const chain: Unit[] = [];
    for (let i = 1; i <= MAX_UNIT_DEPTH; i++) {
      const unit: Unit = await createUnit({ name: `L${i}`, parentId });
      chain.push(unit);
      parentId = unit.id;
    }
    const res = await ctx.api.post('/api/org/units').send({ name: 'Too deep', parentId }).expect(409);
    expect(res.body.error.code).toBe('DEPTH_LIMIT');

    // A two-level subtree fits under level MAX-2 but not under MAX-1.
    const top = await createUnit({ name: 'Side' });
    await createUnit({ name: 'Child', parentId: top.id });
    await ctx.api.patch(`/api/org/units/${top.id}`).send({ parentId: chain[MAX_UNIT_DEPTH - 2]!.id }).expect(409);
    await ctx.api.patch(`/api/org/units/${top.id}`).send({ parentId: chain[MAX_UNIT_DEPTH - 3]!.id }).expect(200);
  });

  it('deleting a unit moves its sub-units and members up to its parent', async () => {
    const { alice, bob } = await team();
    const eng = await createUnit({ name: 'Engineering' });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    const infra = await createUnit({ name: 'Infra', parentId: platform.id });
    await ctx.api.patch(`/api/org/people/${alice}`).send({ unitId: platform.id }).expect(200);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ unitId: infra.id }).expect(200);

    await ctx.api.delete(`/api/org/units/${platform.id}`).expect(204);
    let s = await structure();
    expect(s.units.map((u) => u.name)).toEqual(['Engineering', 'Infra']);
    expect(s.units.find((u) => u.id === infra.id)!.parentId).toBe(eng.id);
    expect(person(s, alice).unitId).toBe(eng.id);
    expect(person(s, bob).unitId).toBe(infra.id);

    // Deleting a top-level unit leaves its members unassigned.
    await ctx.api.delete(`/api/org/units/${eng.id}`).expect(204);
    s = await structure();
    expect(s.units.find((u) => u.id === infra.id)!.parentId).toBeNull();
    expect(person(s, alice).unitId).toBeNull();

    // Idempotent.
    await ctx.api.delete(`/api/org/units/${eng.id}`).expect(204);
  });

  it('refuses a delete whose sub-units would clash with names one level up, changing nothing', async () => {
    const eng = await createUnit({ name: 'Engineering' });
    await createUnit({ name: 'Operations' });
    const ops = await createUnit({ name: 'operations', parentId: eng.id });
    const res = await ctx.api.delete(`/api/org/units/${eng.id}`).expect(409);
    expect(res.body.error.code).toBe('NAME_CONFLICT');
    expect(res.body.error.message).toMatch(/operations/);
    const s = await structure();
    expect(s.units).toHaveLength(3);
    expect(s.units.find((u) => u.id === ops.id)!.parentId).toBe(eng.id);
  });
});

describe('positions', () => {
  it('sets and clears title, unit and manager', async () => {
    const { owner, alice } = await team();
    const eng = await createUnit({ name: 'Engineering' });
    let res = await ctx.api
      .patch(`/api/org/people/${alice}`)
      .send({ title: ' Staff Engineer ', unitId: eng.id, managerId: owner })
      .expect(200);
    expect(res.body).toMatchObject({ id: alice, title: 'Staff Engineer', unitId: eng.id, managerId: owner });
    // Omitted fields stay as they are.
    res = await ctx.api.patch(`/api/org/people/${alice}`).send({ title: 'Principal Engineer' }).expect(200);
    expect(res.body).toMatchObject({ title: 'Principal Engineer', unitId: eng.id, managerId: owner });
    res = await ctx.api.patch(`/api/org/people/${alice}`).send({ title: '', unitId: null, managerId: null }).expect(200);
    expect(res.body).toMatchObject({ title: null, unitId: null, managerId: null });
  });

  it('validates input', async () => {
    const { alice } = await team();
    await ctx.api.patch(`/api/org/people/${alice}`).send({}).expect(400);
    await ctx.api.patch(`/api/org/people/${alice}`).send({ title: 't'.repeat(101) }).expect(400);
    await ctx.api.patch(`/api/org/people/${alice}`).send({ unitId: MISSING }).expect(404);
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: MISSING }).expect(404);
    await ctx.api.patch(`/api/org/people/${MISSING}`).send({ title: 'x' }).expect(404);
  });

  it('never lets reporting lines loop', async () => {
    const { owner, alice, bob, carol } = await team();
    let res = await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: alice }).expect(409);
    expect(res.body.error.code).toBe('MANAGER_CYCLE');
    // owner <- alice <- bob <- carol
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: owner }).expect(200);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ managerId: alice }).expect(200);
    await ctx.api.patch(`/api/org/people/${carol}`).send({ managerId: bob }).expect(200);
    res = await ctx.api.patch(`/api/org/people/${owner}`).send({ managerId: carol }).expect(409);
    expect(res.body.error.code).toBe('MANAGER_CYCLE');
    expect(res.body.error.message).toMatch(/already reports to/);
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: bob }).expect(409);
    expect(person(await structure(), owner).managerId).toBeNull();
    // Re-pointing within the tree is fine.
    await ctx.api.patch(`/api/org/people/${carol}`).send({ managerId: owner }).expect(200);
  });

  it('assigns several people at once, all or nothing', async () => {
    const { owner, alice, bob, carol } = await team();
    const eng = await createUnit({ name: 'Engineering' });
    const res = await ctx.api
      .post('/api/org/people/assign')
      .send({ userIds: [alice, bob, alice], unitId: eng.id, managerId: owner })
      .expect(200);
    expect(res.body.items.map((p: Person) => p.id)).toEqual([alice, bob]);
    let s = await structure();
    expect([alice, bob].map((id) => person(s, id))).toMatchObject([
      { unitId: eng.id, managerId: owner },
      { unitId: eng.id, managerId: owner },
    ]);

    // carol <- bob; putting bob and carol under carol fails as a whole.
    await ctx.api.patch(`/api/org/people/${carol}`).send({ managerId: bob }).expect(200);
    await ctx.api.post('/api/org/people/assign').send({ userIds: [owner, bob], managerId: carol }).expect(409);
    // One unknown id fails the whole batch.
    const sales = await createUnit({ name: 'Sales' });
    await ctx.api.post('/api/org/people/assign').send({ userIds: [alice, MISSING], unitId: sales.id }).expect(404);
    s = await structure();
    expect(person(s, alice).unitId).toBe(eng.id);
    expect(person(s, owner).managerId).toBeNull();

    await ctx.api.post('/api/org/people/assign').send({ userIds: [alice] }).expect(400);
    await ctx.api.post('/api/org/people/assign').send({ userIds: [], unitId: null }).expect(400);
  });

  it('returns a person with their unit path, management chain and direct reports', async () => {
    const { owner, alice, bob, carol, aliceAgent } = await team();
    const eng = await createUnit({ name: 'Engineering' });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: owner, unitId: platform.id }).expect(200);
    await ctx.api.post('/api/org/people/assign').send({ userIds: [bob, carol], managerId: alice }).expect(200);

    // Any member can look people up.
    const { body } = await aliceAgent.get(`/api/org/people/${alice}`).expect(200);
    expect(body.person).toMatchObject({ id: alice, unitId: platform.id, managerId: owner });
    expect(body.unitPath.map((u: Unit) => u.name)).toEqual(['Engineering', 'Platform']);
    expect(body.managers.map((p: Person) => p.id)).toEqual([owner]);
    expect(body.directReports.map((p: Person) => p.id).sort()).toEqual([bob, carol].sort());

    const bobDetail = (await aliceAgent.get(`/api/org/people/${bob}`).expect(200)).body;
    expect(bobDetail.managers.map((p: Person) => p.id)).toEqual([alice, owner]);
    expect(bobDetail.unitPath).toEqual([]);
    await aliceAgent.get(`/api/org/people/${MISSING}`).expect(404);
  });

  it("removing a member hands their reports to their own manager and clears units they lead", async () => {
    const { owner, alice, bob, carol } = await team();
    const eng = await createUnit({ name: 'Engineering', leadId: alice });
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: owner }).expect(200);
    await ctx.api.post('/api/org/people/assign').send({ userIds: [bob, carol], managerId: alice }).expect(200);
    await ctx.api.delete(`/api/org/members/${alice}`).expect(204);
    const s = await structure();
    expect(person(s, bob).managerId).toBe(owner);
    expect(person(s, carol).managerId).toBe(owner);
    expect(s.units.find((u) => u.id === eng.id)!.leadId).toBeNull();
  });
});

describe('access', () => {
  it('lets members read the structure but only admins change it', async () => {
    const { alice, aliceAgent } = await team();
    const eng = await createUnit({ name: 'Engineering' });
    const s = await structure(aliceAgent);
    expect(s.units.map((u) => u.name)).toEqual(['Engineering']);
    expect(s.people).toHaveLength(4);

    const denied = [
      aliceAgent.post('/api/org/units').send({ name: 'Mine' }),
      aliceAgent.patch(`/api/org/units/${eng.id}`).send({ name: 'Mine' }),
      aliceAgent.delete(`/api/org/units/${eng.id}`),
      aliceAgent.patch(`/api/org/people/${alice}`).send({ title: 'CEO' }),
      aliceAgent.post('/api/org/people/assign').send({ userIds: [alice], unitId: eng.id }),
    ];
    for (const res of await Promise.all(denied)) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect((await structure()).units).toHaveLength(1);
  });

  it('requires sign-in', async () => {
    await ctx.anon.get('/api/org/units').expect(401);
    await ctx.anon.get('/api/org/people').expect(401);
    await ctx.anon.get('/api/org/chart').expect(401);
    await ctx.anon.post('/api/org/units').send({ name: 'x' }).expect(401);
  });

  it('applies a role change on the next request', async () => {
    const { alice, aliceAgent } = await team();
    await aliceAgent.post('/api/org/units').send({ name: 'Mine' }).expect(403);
    await ctx.api.patch(`/api/org/members/${alice}`).send({ role: 'admin' }).expect(200);
    await aliceAgent.post('/api/org/units').send({ name: 'Mine' }).expect(201);
  });
});

describe('isolation between organizations', () => {
  let rival: Agent;
  let rivalId: string;
  let rivalUnit: Unit;
  let ownUnit: Unit;
  let alice: string;

  beforeEach(async () => {
    ({ alice } = await team());
    ownUnit = await createUnit({ name: 'Engineering' });
    rival = await signedInAgent(ctx.app, 'eve@rival.example');
    rivalId = await meId(rival);
    rivalUnit = await createUnit({ name: 'Rival unit' }, rival);
  });

  it("never shows another organization's units or people", async () => {
    const mine = await structure();
    expect(mine.units.map((u) => u.id)).toEqual([ownUnit.id]);
    expect(mine.people.map((p) => p.id)).not.toContain(rivalId);
    const theirs = await structure(rival);
    expect(theirs.units.map((u) => u.id)).toEqual([rivalUnit.id]);
    expect(theirs.people.map((p) => p.id)).toEqual([rivalId]);
    await rival.get(`/api/org/people/${alice}`).expect(404);
  });

  it("treats another organization's ids exactly like ids that don't exist", async () => {
    // Their units cannot be read, changed, deleted, used as a parent or assigned.
    await ctx.api.patch(`/api/org/units/${rivalUnit.id}`).send({ name: 'Mine now' }).expect(404);
    await ctx.api.post('/api/org/units').send({ name: 'Child', parentId: rivalUnit.id }).expect(404);
    await ctx.api.patch(`/api/org/units/${ownUnit.id}`).send({ parentId: rivalUnit.id }).expect(404);
    await ctx.api.patch(`/api/org/people/${alice}`).send({ unitId: rivalUnit.id }).expect(404);
    await ctx.api.delete(`/api/org/units/${rivalUnit.id}`).expect(204);
    // Their people cannot be leads, managers or reports.
    await ctx.api.post('/api/org/units').send({ name: 'Led', leadId: rivalId }).expect(404);
    await ctx.api.patch(`/api/org/units/${ownUnit.id}`).send({ leadId: rivalId }).expect(404);
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: rivalId }).expect(404);
    await ctx.api.patch(`/api/org/people/${rivalId}`).send({ title: 'Spy' }).expect(404);
    await ctx.api.post('/api/org/people/assign').send({ userIds: [rivalId], unitId: ownUnit.id }).expect(404);

    const theirs = await structure(rival);
    expect(theirs.units).toEqual([expect.objectContaining({ id: rivalUnit.id, name: 'Rival unit', parentId: null })]);
    expect(theirs.people[0]).toMatchObject({ title: null, unitId: null, managerId: null });
  });

  it('is also enforced by the database', () => {
    const db = ctx.services.db;
    const tryRun = (sql: string, ...params: string[]) => () => db.prepare(sql).run(...params);
    expect(tryRun('UPDATE users SET manager_id = ? WHERE id = ?', rivalId, alice)).toThrow(/same organization/);
    expect(tryRun('UPDATE users SET unit_id = ? WHERE id = ?', rivalUnit.id, alice)).toThrow(/same organization/);
    expect(tryRun('UPDATE users SET manager_id = id WHERE id = ?', alice)).toThrow(/themselves/);
    expect(tryRun('UPDATE org_units SET lead_user_id = ? WHERE id = ?', rivalId, ownUnit.id)).toThrow(/same organization/);
    expect(tryRun('UPDATE org_units SET parent_id = ? WHERE id = ?', rivalUnit.id, ownUnit.id)).toThrow(/FOREIGN KEY/);
  });
});

describe('query helpers', () => {
  it('walk units and reporting lines within one organization', async () => {
    const { owner, alice, bob, carol } = await team();
    const eng = await createUnit({ name: 'Engineering' });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    const infra = await createUnit({ name: 'Infra', parentId: platform.id });
    await ctx.api.patch(`/api/org/people/${owner}`).send({ unitId: eng.id }).expect(200);
    await ctx.api.patch(`/api/org/people/${alice}`).send({ unitId: platform.id, managerId: owner }).expect(200);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ unitId: infra.id, managerId: alice }).expect(200);
    await ctx.api.patch(`/api/org/people/${carol}`).send({ managerId: bob }).expect(200);

    const s = ctx.services.structure;
    const orgId = (ctx.services.db.prepare('SELECT org_id FROM users WHERE id = ?').get(owner) as { org_id: string }).org_id;
    expect(s.unitPath(orgId, infra.id).map((u) => u.name)).toEqual(['Engineering', 'Platform', 'Infra']);
    expect(s.unitSubtreeIds(orgId, platform.id).sort()).toEqual([platform.id, infra.id].sort());
    expect(s.unitMemberIds(orgId, eng.id)).toEqual([owner]);
    expect(s.unitMemberIds(orgId, eng.id, { includeSubunits: true }).sort()).toEqual([owner, alice, bob].sort());
    expect(s.managerChain(orgId, carol)).toEqual([bob, alice, owner]);
    expect(s.reportIds(orgId, owner)).toEqual([alice]);
    expect(s.reportIds(orgId, owner, { indirect: true }).sort()).toEqual([alice, bob, carol].sort());

    // Another organization's id resolves to nothing.
    const rival = await signedInAgent(ctx.app, 'eve@rival.example');
    const rivalOrg = (await rival.get('/api/auth/me').expect(200)).body.user.organization.id as string;
    expect(s.unitPath(rivalOrg, infra.id)).toEqual([]);
    expect(s.unitMemberIds(rivalOrg, eng.id, { includeSubunits: true })).toEqual([]);
    expect(s.managerChain(rivalOrg, carol)).toEqual([]);
    expect(s.reportIds(rivalOrg, owner, { indirect: true })).toEqual([]);
  });
});

describe('upgrade', () => {
  it('adds the structure to an existing installation with everyone unassigned', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fss-structure-'));
    try {
      const db = new DatabaseSync(path.join(dir, 'metadata.db'));
      db.exec('PRAGMA foreign_keys = ON');
      migrate(db, 4);
      const now = Date.now();
      db.prepare('INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('o1', 'Acme', now, now);
      db.prepare(
        `INSERT INTO users (id, org_id, role, email, name, password_hash, created_at, updated_at)
         VALUES ('u1', 'o1', 'admin', 'a@acme.test', 'A', 'x', ?, ?)`,
      ).run(now, now);
      migrate(db);
      expect(db.prepare('SELECT title, unit_id, manager_id FROM users').all()).toEqual([
        { title: null, unit_id: null, manager_id: null },
      ]);
      expect(db.prepare('SELECT COUNT(*) AS c FROM org_units').get()).toEqual({ c: 0 });
      db.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- scale: paged and bounded reads

describe('people search', () => {
  it('searches name, email and title case-insensitively, treating LIKE wildcards literally', async () => {
    const { alice, bob } = await team();
    await ctx.api.patch(`/api/org/people/${alice}`).send({ title: 'Staff Engineer' }).expect(200);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ title: '100% Sales_Lead' }).expect(200);
    const ids = async (q: string) =>
      ((await ctx.api.get('/api/org/people').query({ q }).expect(200)).body.items as Person[]).map((p) => p.id);
    expect(await ids('ALICE')).toEqual([alice]);
    expect(await ids('bob@EXAMPLE')).toEqual([bob]);
    expect(await ids('engineer')).toEqual([alice]);
    expect(await ids('%')).toEqual([bob]);
    expect(await ids('f_e')).toEqual([]); // would match "Staff Engineer" if _ were a wildcard
    expect(await ids('sales_lead')).toEqual([bob]);
  });

  it('filters by unit (optionally with sub-units), unassigned and manager', async () => {
    const { owner, alice, bob, carol } = await team();
    const eng = await createUnit({ name: 'Engineering' });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    await ctx.api.patch(`/api/org/people/${alice}`).send({ unitId: eng.id, managerId: owner }).expect(200);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ unitId: platform.id, managerId: alice }).expect(200);
    const ids = async (query: Record<string, string>) =>
      ((await ctx.api.get('/api/org/people').query(query).expect(200)).body.items as Person[]).map((p) => p.id).sort();
    expect(await ids({ unitId: eng.id })).toEqual([alice]);
    expect(await ids({ unitId: eng.id, includeSubunits: 'true' })).toEqual([alice, bob].sort());
    expect(await ids({ unassigned: 'true' })).toEqual([owner, carol].sort());
    expect(await ids({ managerId: alice })).toEqual([bob]);
    await ctx.api.get('/api/org/people').query({ unitId: MISSING }).expect(404);
    await ctx.api.get('/api/org/people').query({ managerId: MISSING }).expect(404);
  });

  it('pages by name with a total, and counts direct and total reports', async () => {
    const { owner, alice, bob, carol } = await team();
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: owner }).expect(200);
    await ctx.api.post('/api/org/people/assign').send({ userIds: [bob, carol], managerId: alice }).expect(200);
    const page1 = (await ctx.api.get('/api/org/people').query({ limit: 2 }).expect(200)).body;
    const page2 = (await ctx.api.get('/api/org/people').query({ limit: 2, offset: 2 }).expect(200)).body;
    expect(page1.total).toBe(4);
    expect([...page1.items, ...page2.items].map((p: Person) => p.name)).toEqual(['alice', 'bob', 'carol', 'owner']);
    const byId = new Map([...page1.items, ...page2.items].map((p) => [p.id, p]));
    expect(byId.get(owner)).toMatchObject({ directReports: 1, totalReports: 3 });
    expect(byId.get(alice)).toMatchObject({ directReports: 2, totalReports: 2 });
    expect(byId.get(bob)).toMatchObject({ directReports: 0, totalReports: 0 });
    await ctx.api.get('/api/org/people').query({ limit: 201 }).expect(400);
    await ctx.api.get('/api/org/people').query({ forManagerOf: 'nope' }).expect(400);
  });

  it('flags who could manage the given people without creating a loop', async () => {
    const { owner, alice, bob, carol } = await team();
    // owner <- alice <- bob
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: owner }).expect(200);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ managerId: alice }).expect(200);
    const { items } = (await ctx.api.get('/api/org/people').query({ forManagerOf: alice }).expect(200)).body;
    const canManage = Object.fromEntries((items as (Person & { canManage: boolean })[]).map((p) => [p.id, p.canManage]));
    expect(canManage).toEqual({ [owner]: true, [alice]: false, [bob]: false, [carol]: true });
    // Without the parameter there is no flag.
    expect((await ctx.api.get('/api/org/people').expect(200)).body.items[0].canManage).toBeUndefined();
  });

  it('keeps team sizes current after reporting lines change or a member is removed', async () => {
    const { owner, alice, bob } = await team();
    const sizeOf = async (id: string) =>
      ((await ctx.api.get(`/api/org/people/${id}`).expect(200)).body.person as { totalReports: number }).totalReports;
    await ctx.api.patch(`/api/org/people/${alice}`).send({ managerId: owner }).expect(200);
    expect(await sizeOf(owner)).toBe(1);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ managerId: alice }).expect(200);
    expect(await sizeOf(owner)).toBe(2);
    await ctx.api.delete(`/api/org/members/${alice}`).expect(204);
    expect(await sizeOf(owner)).toBe(1); // bob moved up to owner
  });
});

describe('unit tree and unit details', () => {
  it('counts members per unit, including sub-units, and organization-wide', async () => {
    const { owner, alice, bob } = await team();
    const eng = await createUnit({ name: 'Engineering', description: 'Builds', leadId: owner });
    const platform = await createUnit({ name: 'Platform', parentId: eng.id });
    await ctx.api.patch(`/api/org/people/${alice}`).send({ unitId: eng.id }).expect(200);
    await ctx.api.patch(`/api/org/people/${bob}`).send({ unitId: platform.id }).expect(200);
    const { items, stats } = (await ctx.api.get('/api/org/units').expect(200)).body;
    expect(stats).toEqual({ people: 4, unassigned: 2 });
    expect(items).toEqual([
      { id: eng.id, parentId: null, name: 'Engineering', leadId: owner, memberCount: 1, totalMembers: 2 },
      { id: platform.id, parentId: eng.id, name: 'Platform', leadId: null, memberCount: 1, totalMembers: 1 },
    ]);
    const detail = (await ctx.api.get(`/api/org/units/${platform.id}`).expect(200)).body;
    expect(detail).toMatchObject({ name: 'Platform', memberCount: 1, totalMembers: 1, lead: null });
    expect(detail.path.map((u: Unit) => u.name)).toEqual(['Engineering', 'Platform']);
    const engDetail = (await ctx.api.get(`/api/org/units/${eng.id}`).expect(200)).body;
    expect(engDetail).toMatchObject({ description: 'Builds', totalMembers: 2, lead: { id: owner, name: 'owner' } });
    await ctx.api.get(`/api/org/units/${MISSING}`).expect(404);
  });

  it('includes the units a person leads in their details', async () => {
    const { owner } = await team();
    await createUnit({ name: 'Sales', leadId: owner });
    await createUnit({ name: 'Engineering', leadId: owner });
    const body = (await ctx.api.get(`/api/org/people/${owner}`).expect(200)).body;
    expect(body.leads.map((u: Unit) => u.name)).toEqual(['Engineering', 'Sales']);
  });
});

describe('org chart slices', () => {
  /** owner <- alice <- bob <- carol, plus dave on his own. */
  async function chain() {
    const t = await team();
    const dave = await meId(await invitedAgent(ctx.app, ctx.api, 'dave@example.com'));
    await ctx.api.patch(`/api/org/people/${t.alice}`).send({ managerId: t.owner }).expect(200);
    await ctx.api.patch(`/api/org/people/${t.bob}`).send({ managerId: t.alice }).expect(200);
    await ctx.api.patch(`/api/org/people/${t.carol}`).send({ managerId: t.bob }).expect(200);
    return { ...t, dave };
  }
  const chartOf = async (query: Record<string, string | number> = {}) => (await ctx.api.get('/api/org/chart').query(query).expect(200)).body;
  const nodeIds = (body: { nodes: Person[] }) => body.nodes.map((p) => p.id);

  it('starts from the tops of the reporting lines, a few levels deep, and lists people on their own', async () => {
    const { owner, alice, bob, carol, dave } = await chain();
    const body = await chartOf({ depth: 2 });
    expect(body.roots).toEqual([owner]);
    expect(nodeIds(body)).toEqual([owner, alice, bob]);
    expect(nodeIds(body)).not.toContain(carol);
    expect(body.truncated).toBe(false);
    expect(body.loose).toEqual({ total: 1, items: [expect.objectContaining({ id: dave })] });
    expect(body.stats).toEqual({ people: 5, managers: 3 });
  });

  it('never returns more than the limit, leaving out a whole level', async () => {
    const { owner, alice } = await chain();
    const body = await chartOf({ depth: 5, limit: 2 });
    expect(nodeIds(body)).toEqual([owner, alice]);
    expect(body.truncated).toBe(true);
  });

  it("starts from one person's team", async () => {
    const { bob, carol } = await chain();
    const body = await chartOf({ rootId: bob, depth: 3 });
    expect(body.roots).toEqual([bob]);
    expect(nodeIds(body)).toEqual([bob, carol]);
    expect(body.loose).toBeNull();
  });

  it('reveals a person with their whole chain and each manager’s reports', async () => {
    const { owner, alice, bob, carol } = await chain();
    const body = await chartOf({ depth: 0, reveal: carol });
    expect(nodeIds(body).sort()).toEqual([owner, alice, bob, carol].sort());
  });

  it("is scoped to the caller's organization", async () => {
    const { carol } = await chain();
    const rival = await signedInAgent(ctx.app, 'eve@rival.example');
    await rival.get('/api/org/chart').query({ rootId: carol }).expect(404);
    await rival.get('/api/org/chart').query({ reveal: carol }).expect(404);
    await rival.get('/api/org/people').query({ managerId: carol }).expect(404);
    const theirs = (await rival.get('/api/org/chart').expect(200)).body;
    expect(theirs.nodes).toEqual([]);
    expect(theirs.stats).toEqual({ people: 1, managers: 0 });
  });
});

describe('response compression', () => {
  it('gzips large JSON responses for clients that accept it', async () => {
    for (let i = 0; i < 12; i++) await createUnit({ name: `Unit number ${i} with a reasonably long name` });
    const gz = await ctx.api.get('/api/org/units').set('Accept-Encoding', 'gzip').expect(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers['vary']).toMatch(/Accept-Encoding/);
    expect(gz.body.items).toHaveLength(12); // supertest decompresses
    const plain = await ctx.api.get('/api/org/units').set('Accept-Encoding', 'identity').expect(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    const small = await ctx.api.get('/api/auth/me').set('Accept-Encoding', 'gzip').expect(200);
    expect(small.headers['content-encoding']).toBeUndefined();
  });
});

describe('members tab paging', () => {
  it('pages and searches members, with each member’s groups', async () => {
    const { alice, bob } = await team();
    const group = (await ctx.api.post('/api/org/groups').send({ name: 'Builders', memberIds: [alice, bob] }).expect(201)).body;
    expect(group).toMatchObject({ memberCount: 2 });
    expect(group.preview.map((m: Person) => m.id).sort()).toEqual([alice, bob].sort());
    const page = (await ctx.api.get('/api/org/members').query({ limit: 2 }).expect(200)).body;
    expect(page.total).toBe(4);
    expect(page.items.map((m: Person) => m.name)).toEqual(['alice', 'bob']);
    expect(page.items[0].groups).toEqual([{ id: group.id, name: 'Builders' }]);
    const found = (await ctx.api.get('/api/org/members').query({ q: 'CAROL' }).expect(200)).body;
    expect(found.items.map((m: Person) => m.name)).toEqual(['carol']);
    const gm = (await ctx.api.get(`/api/org/groups/${group.id}/members`).query({ q: 'bo' }).expect(200)).body;
    expect(gm).toEqual({ total: 1, items: [{ id: bob, name: 'bob', email: 'bob@example.com' }] });
    await ctx.api.get(`/api/org/groups/${MISSING}/members`).expect(404);
    await ctx.api.get('/api/org/members').query({ limit: 501 }).expect(400);
  });
});
