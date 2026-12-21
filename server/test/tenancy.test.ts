import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createServices } from '../src/container.js';
import { migrate } from '../src/db/migrations.js';
import { hashPassword } from '../src/lib/password.js';
import { silentLogger } from '../src/logger.js';
import {
  binary,
  invitedAgent,
  setup,
  signedInAgent,
  spacesOf,
  uploadFile,
  type Agent,
  type TestContext,
} from './helpers.js';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.cleanup();
});

const names = (body: { items: { name: string }[] }) => body.items.map((n) => n.name).sort();
const mkdir = async (agent: Agent, loc: { spaceId?: string; parentId?: string }, name: string) =>
  (await agent.post('/api/folders').send({ ...loc, name }).expect(201)).body;
const blobGcCount = () => (ctx.services.db.prepare('SELECT COUNT(*) AS c FROM blob_gc').get() as { c: number }).c;

describe('spaces', () => {
  it('gives every user a personal space and the organization space', async () => {
    const { all } = await spacesOf(ctx.api);
    expect(all.map((s) => [s.kind, s.name])).toEqual([
      ['personal', 'My files'],
      ['organization', 'example.com org'],
    ]);
  });

  it('requires a space or folder for top-level operations', async () => {
    const res = await ctx.api.post('/api/folders').send({ name: 'x' }).expect(400);
    expect(res.body.error.message).toMatch(/spaceId/);
    await ctx.api.get('/api/nodes').expect(400);
    await ctx.api.post('/api/uploads').send({ fileName: 'a', size: 1 }).expect(400);
  });

  it('rejects a parent folder that is not in the given space', async () => {
    const folder = await mkdir(ctx.api, { spaceId: ctx.space }, 'mine');
    await ctx.api.post('/api/folders').send({ spaceId: ctx.orgSpace, parentId: folder.id, name: 'x' }).expect(400);
  });

  it('allows the same names in different spaces', async () => {
    await mkdir(ctx.api, { spaceId: ctx.space }, 'Reports');
    await mkdir(ctx.api, { spaceId: ctx.orgSpace }, 'Reports');
  });
});

describe('isolation between organizations', () => {
  let rival: Agent;
  let secretFolder: { id: string };
  let secretFile: { id: string };

  beforeEach(async () => {
    secretFolder = await mkdir(ctx.api, { spaceId: ctx.orgSpace }, 'Secret plans');
    secretFile = await uploadFile(ctx, 'plan.txt', Buffer.from('top secret'), { parentId: secretFolder.id });
    rival = await signedInAgent(ctx.app, 'eve@rival.example');
  });

  it("never exposes another organization's spaces or files", async () => {
    const rivalSpaces = await spacesOf(rival);
    expect(rivalSpaces.all.map((s) => s.id)).not.toContain(ctx.orgSpace);
    expect(rivalSpaces.all.map((s) => s.id)).not.toContain(ctx.space);

    await rival.get('/api/nodes').query({ spaceId: ctx.orgSpace }).expect(404);
    await rival.get('/api/nodes').query({ spaceId: ctx.space }).expect(404);
    await rival.get('/api/nodes').query({ parentId: secretFolder.id }).expect(404);
    await rival.get(`/api/nodes/${secretFolder.id}`).expect(404);
    await rival.get(`/api/nodes/${secretFile.id}`).expect(404);
    await rival.get(`/api/files/${secretFile.id}/content`).expect(404);
    // Search across "all" spaces only covers the rival's own.
    const found = await rival.get('/api/nodes').query({ recursive: true, q: 'plan' }).expect(200);
    expect(found.body.total).toBe(0);
  });

  it("cannot modify another organization's files", async () => {
    const rivalSpace = (await spacesOf(rival)).organization;
    await rival.patch(`/api/nodes/${secretFile.id}`).send({ name: 'pwned.txt' }).expect(404);
    await rival.post('/api/nodes/move').send({ ids: [secretFile.id], targetSpaceId: rivalSpace }).expect(404);
    await rival.post('/api/folders').send({ parentId: secretFolder.id, name: 'x' }).expect(404);
    await rival.post('/api/folders').send({ spaceId: ctx.orgSpace, name: 'x' }).expect(404);
    await rival.post('/api/folders/ensure-path').send({ spaceId: ctx.orgSpace, path: ['x'] }).expect(404);
    await rival.post('/api/uploads').send({ spaceId: ctx.orgSpace, fileName: 'x', size: 1 }).expect(404);
    await rival.post('/api/uploads').send({ parentId: secretFolder.id, fileName: 'x', size: 1 }).expect(404);
    // Deletion is idempotent and silently skips what the caller cannot see.
    const del = await rival.post('/api/nodes/delete').send({ ids: [secretFolder.id, secretFile.id] }).expect(200);
    expect(del.body.deleted).toBe(0);
    await rival.delete(`/api/nodes/${secretFile.id}`).expect(204);

    // Moving our own file into their folder is rejected too.
    const own = await uploadFile(ctx, 'mine.txt', Buffer.from('x'), { agent: rival, spaceId: rivalSpace });
    await rival.post('/api/nodes/move').send({ ids: [own.id], targetParentId: secretFolder.id }).expect(404);

    const intact = await ctx.api.get(`/api/files/${secretFile.id}/content`).buffer(true).parse(binary).expect(200);
    expect(intact.body.toString()).toBe('top secret');
  });

  it('cannot administer another organization', async () => {
    const { body: members } = await ctx.api.get('/api/org/members').expect(200);
    const ownerId = members.items[0].id;
    await rival.patch(`/api/org/members/${ownerId}`).send({ role: 'member' }).expect(404);
    await rival.delete(`/api/org/members/${ownerId}`).expect(404);
    const { body: group } = await ctx.api.post('/api/org/groups').send({ name: 'Board' }).expect(201);
    await rival.put(`/api/org/groups/${group.id}/members/${ownerId}`).expect(404);
    await rival.delete(`/api/org/groups/${group.id}`).expect(204); // idempotent no-op
    expect((await ctx.api.get('/api/org/groups').expect(200)).body.items).toHaveLength(1);

    // Nor pull someone from another organization into one of theirs.
    const { body: rivalGroup } = await rival.post('/api/org/groups').send({ name: 'Spies' }).expect(201);
    await rival.put(`/api/org/groups/${rivalGroup.id}/members/${ownerId}`).expect(404);
    await rival.post('/api/org/groups').send({ name: 'Spies 2', memberIds: [ownerId] }).expect(404);
  });
});

describe('sharing within an organization', () => {
  let colleague: Agent;
  beforeEach(async () => {
    colleague = await invitedAgent(ctx.app, ctx.api, 'bob@example.com');
  });

  it('shares the organization space with every member', async () => {
    await mkdir(ctx.api, { spaceId: ctx.orgSpace }, 'Handbook');
    const theirs = await spacesOf(colleague);
    expect(theirs.organization).toBe(ctx.orgSpace);
    const res = await colleague.get('/api/nodes').query({ spaceId: ctx.orgSpace }).expect(200);
    expect(names(res.body)).toEqual(['Handbook']);
  });

  it('keeps personal spaces private, even from admins', async () => {
    const diary = await uploadFile(ctx, 'diary.txt', Buffer.from('dear diary'));
    const theirs = await spacesOf(colleague);
    expect(theirs.personal).not.toBe(ctx.space);
    await colleague.get('/api/nodes').query({ spaceId: ctx.space }).expect(404);
    await colleague.get(`/api/files/${diary.id}/content`).expect(404);

    const note = await uploadFile(ctx, 'note.txt', Buffer.from('x'), { agent: colleague, spaceId: theirs.personal });
    await ctx.api.get(`/api/nodes/${note.id}`).expect(404); // the admin is the colleague here
  });

  it('searches across all of a user’s spaces, and only theirs', async () => {
    const theirs = await spacesOf(colleague);
    await uploadFile(ctx, 'budget-admin-private.xlsx', Buffer.from('1'));
    await uploadFile(ctx, 'budget-shared.xlsx', Buffer.from('2'), { spaceId: ctx.orgSpace });
    await uploadFile(ctx, 'budget-bob.xlsx', Buffer.from('3'), { agent: colleague, spaceId: theirs.personal });

    const res = await colleague.get('/api/nodes').query({ recursive: true, q: 'budget' }).expect(200);
    expect(names(res.body)).toEqual(['budget-bob.xlsx', 'budget-shared.xlsx']);
    expect(res.body.items.every((n: { spaceId: string }) => [theirs.personal, ctx.orgSpace].includes(n.spaceId))).toBe(true);
  });
});

describe('groups', () => {
  let alice: Agent;
  let bob: Agent;
  let aliceId: string;
  let group: { id: string; spaceId: string };

  beforeEach(async () => {
    alice = await invitedAgent(ctx.app, ctx.api, 'alice@example.com');
    bob = await invitedAgent(ctx.app, ctx.api, 'bob@example.com');
    aliceId = (await alice.get('/api/auth/me').expect(200)).body.user.id;
    group = (await ctx.api.post('/api/org/groups').send({ name: 'Engineering', memberIds: [aliceId] }).expect(201)).body;
  });

  it('gives group members a shared space that others cannot see', async () => {
    expect((await spacesOf(alice)).groups).toEqual({ Engineering: group.spaceId });
    expect((await spacesOf(bob)).groups).toEqual({});
    // Admins manage groups but only see group spaces they belong to.
    expect((await spacesOf(ctx.api)).groups).toEqual({});

    await mkdir(alice, { spaceId: group.spaceId }, 'Designs');
    await bob.get('/api/nodes').query({ spaceId: group.spaceId }).expect(404);
    await ctx.api.get('/api/nodes').query({ spaceId: group.spaceId }).expect(404);
  });

  it('grants and revokes access immediately as membership changes', async () => {
    const doc = await uploadFile(ctx, 'spec.md', Buffer.from('# spec'), { agent: alice, spaceId: group.spaceId });
    const bobId = (await bob.get('/api/auth/me').expect(200)).body.user.id;

    await ctx.api.put(`/api/org/groups/${group.id}/members/${bobId}`).expect(200);
    await ctx.api.put(`/api/org/groups/${group.id}/members/${bobId}`).expect(200); // idempotent
    await bob.get(`/api/files/${doc.id}/content`).expect(200);

    const { body } = await ctx.api.delete(`/api/org/groups/${group.id}/members/${bobId}`).expect(200);
    expect(body.memberCount).toBe(1);
    expect(body.preview.map((m: { id: string }) => m.id)).toEqual([aliceId]);
    await bob.get(`/api/files/${doc.id}/content`).expect(404);
  });

  it('rejects completing an upload after access to its space was revoked', async () => {
    const { body: s } = await alice.post('/api/uploads').send({ spaceId: group.spaceId, fileName: 'late.bin', size: 4 }).expect(201);
    await alice
      .put(`/api/uploads/${s.id}/chunks/0`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('data'))
      .expect(200);
    await ctx.api.delete(`/api/org/groups/${group.id}/members/${aliceId}`).expect(200);
    await alice.post(`/api/uploads/${s.id}/complete`).send({}).expect(404);
    expect(ctx.services.db.prepare('SELECT COUNT(*) AS c FROM nodes').get()).toEqual({ c: 0 });
  });

  it('deleting a group deletes its space and queues its blobs for deletion', async () => {
    const folder = await mkdir(alice, { spaceId: group.spaceId }, 'Deep');
    await uploadFile(ctx, 'a.bin', Buffer.from('a'), { agent: alice, parentId: folder.id });
    await uploadFile(ctx, 'b.bin', Buffer.from('b'), { agent: alice, spaceId: group.spaceId });
    const before = blobGcCount();

    await ctx.api.delete(`/api/org/groups/${group.id}`).expect(204);
    expect(blobGcCount() - before).toBe(2);
    expect(ctx.services.db.prepare('SELECT COUNT(*) AS c FROM nodes').get()).toEqual({ c: 0 });
    expect(await ctx.services.nodes.drainBlobDeletions()).toBe(2);
    expect((await spacesOf(alice)).groups).toEqual({});
  });

  it('validates group names and keeps them unique per organization', async () => {
    const res = await ctx.api.post('/api/org/groups').send({ name: 'engineering' }).expect(409);
    expect(res.body.error.code).toBe('NAME_CONFLICT');
    await ctx.api.post('/api/org/groups').send({ name: '  ' }).expect(400);
    const renamed = await ctx.api.patch(`/api/org/groups/${group.id}`).send({ name: 'R&D' }).expect(200);
    expect(renamed.body.name).toBe('R&D');
    expect((await spacesOf(alice)).groups).toEqual({ 'R&D': group.spaceId });
    // Another organization may use the same name.
    const other = await signedInAgent(ctx.app, 'x@other.example');
    await other.post('/api/org/groups').send({ name: 'R&D' }).expect(201);
  });

  it('is managed by admins only', async () => {
    await alice.get('/api/org/groups').expect(403);
    await alice.post('/api/org/groups').send({ name: 'Mine' }).expect(403);
    const res = await alice.delete(`/api/org/groups/${group.id}`).expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    await alice.put(`/api/org/groups/${group.id}/members/${aliceId}`).expect(403);
  });
});

describe('moving between spaces', () => {
  let groupSpace: string;
  beforeEach(async () => {
    const me = (await ctx.api.get('/api/auth/me').expect(200)).body.user.id;
    groupSpace = (await ctx.api.post('/api/org/groups').send({ name: 'Team', memberIds: [me] }).expect(201)).body.spaceId;
  });

  it('moves a folder with its whole subtree into another space', async () => {
    const proj = await mkdir(ctx.api, { spaceId: ctx.space }, 'Project');
    const sub = await mkdir(ctx.api, { parentId: proj.id }, 'src');
    const file = await uploadFile(ctx, 'main.ts', Buffer.from('code'), { parentId: sub.id });
    const dest = await mkdir(ctx.api, { spaceId: groupSpace }, 'Shared');

    const res = await ctx.api.post('/api/nodes/move').send({ ids: [proj.id], targetParentId: dest.id }).expect(200);
    expect(res.body.items[0]).toMatchObject({ spaceId: groupSpace, parentId: dest.id });

    for (const id of [proj.id, sub.id, file.id]) {
      expect((await ctx.api.get(`/api/nodes/${id}`).expect(200)).body.node.spaceId).toBe(groupSpace);
    }
    const crumbs = (await ctx.api.get(`/api/nodes/${file.id}`).expect(200)).body.path.map((p: { name: string }) => p.name);
    expect(crumbs).toEqual(['Shared', 'Project', 'src', 'main.ts']);
    expect((await ctx.api.get('/api/nodes').query({ spaceId: ctx.space }).expect(200)).body.total).toBe(0);
    await ctx.api.get(`/api/files/${file.id}/content`).expect(200);

    // And back to the top of the personal space.
    await ctx.api.post('/api/nodes/move').send({ ids: [proj.id], targetSpaceId: ctx.space, targetParentId: null }).expect(200);
    expect((await ctx.api.get(`/api/nodes/${file.id}`).expect(200)).body.node.spaceId).toBe(ctx.space);
  });

  it('checks for name conflicts in the target space', async () => {
    await mkdir(ctx.api, { spaceId: groupSpace }, 'Notes');
    const mine = await mkdir(ctx.api, { spaceId: ctx.space }, 'notes');
    const res = await ctx.api.post('/api/nodes/move').send({ ids: [mine.id], targetSpaceId: groupSpace }).expect(409);
    expect(res.body.error.code).toBe('NAME_CONFLICT');
  });

  it('lets uploads follow a destination folder that moved to another space', async () => {
    const folder = await mkdir(ctx.api, { spaceId: ctx.space }, 'Inbox');
    const { body: s } = await ctx.api.post('/api/uploads').send({ parentId: folder.id, fileName: 'a.txt', size: 1 }).expect(201);
    await ctx.api.post('/api/nodes/move').send({ ids: [folder.id], targetSpaceId: groupSpace }).expect(200);
    await ctx.api.put(`/api/uploads/${s.id}/chunks/0`).set('Content-Type', 'application/octet-stream').send(Buffer.from('a')).expect(200);
    const done = await ctx.api.post(`/api/uploads/${s.id}/complete`).send({}).expect(200);
    expect(done.body).toMatchObject({ spaceId: groupSpace, parentId: folder.id });
  });
});

describe('invitations', () => {
  const invite = (email: string, role?: string) => ctx.api.post('/api/org/invitations').send({ email, role });

  it('lets an invited person join the organization with the invited email and role', async () => {
    const { body } = await invite('New.Hire@Example.com', 'admin').expect(201);
    expect(body.invitation).toMatchObject({ email: 'new.hire@example.com', role: 'admin' });
    expect(body.token).toMatch(/^[\w-]{40,}$/);

    const preview = await ctx.anon.get(`/api/auth/invitations/${body.token}`).expect(200);
    expect(preview.body.invitation).toMatchObject({ organizationName: 'example.com org', email: 'new.hire@example.com', role: 'admin' });

    const agent = request.agent(ctx.app);
    const res = await agent.post(`/api/auth/invitations/${body.token}/accept`).send({ name: 'New Hire', password: 'welcome-aboard' }).expect(201);
    expect(res.body.user).toMatchObject({ email: 'new.hire@example.com', role: 'admin', organization: { name: 'example.com org' } });
    expect((await spacesOf(agent)).organization).toBe(ctx.orgSpace);
    await agent.get('/api/org/members').expect(200); // admin rights

    // Single use; and it no longer shows as pending.
    await ctx.anon.get(`/api/auth/invitations/${body.token}`).expect(404);
    await request(ctx.app).post(`/api/auth/invitations/${body.token}/accept`).send({ name: 'Again', password: 'welcome-aboard' }).expect(404);
    expect((await ctx.api.get('/api/org/invitations').expect(200)).body.items).toEqual([]);
    // They sign in like anyone else.
    await request(ctx.app).post('/api/auth/signin').send({ email: 'new.hire@example.com', password: 'welcome-aboard' }).expect(200);
  });

  it('never stores the raw token', async () => {
    const { body } = await invite('a@example.com').expect(201);
    const rows = ctx.services.db.prepare('SELECT token_hash FROM invitations').all() as { token_hash: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toBe(body.token);
  });

  it('rejects revoked, replaced and expired invitations', async () => {
    const first = (await invite('a@example.com').expect(201)).body;
    const second = (await invite('a@example.com').expect(201)).body; // re-invite replaces the first link
    await ctx.anon.get(`/api/auth/invitations/${first.token}`).expect(404);
    expect((await ctx.api.get('/api/org/invitations').expect(200)).body.items).toHaveLength(1);

    await ctx.api.delete(`/api/org/invitations/${second.invitation.id}`).expect(204);
    const res = await ctx.anon.post(`/api/auth/invitations/${second.token}/accept`).send({ name: 'A', password: 'long-enough' }).expect(404);
    expect(res.body.error.code).toBe('INVITATION_INVALID');

    const third = (await invite('a@example.com').expect(201)).body;
    ctx.services.db.prepare('UPDATE invitations SET expires_at = 0').run();
    await ctx.anon.post(`/api/auth/invitations/${third.token}/accept`).send({ name: 'A', password: 'long-enough' }).expect(404);
    expect(ctx.services.orgs.purgeExpiredInvitations()).toBe(1);
  });

  it('rejects inviting an email that already has an account', async () => {
    const res = await invite('OWNER@example.com').expect(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
    await signedInAgent(ctx.app, 'someone@elsewhere.example');
    await invite('someone@elsewhere.example').expect(409);
  });

  it('validates the accept form', async () => {
    const { body } = await invite('a@example.com').expect(201);
    const res = await ctx.anon.post(`/api/auth/invitations/${body.token}/accept`).send({ name: 'A', password: 'short' }).expect(400);
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toEqual(['password']);
  });

  it('can only be issued by admins', async () => {
    const member = await invitedAgent(ctx.app, ctx.api, 'm@example.com');
    await member.post('/api/org/invitations').send({ email: 'x@example.com' }).expect(403);
    await member.get('/api/org/invitations').expect(403);
  });
});

describe('member administration', () => {
  let member: Agent;
  let memberId: string;
  let ownerId: string;
  beforeEach(async () => {
    member = await invitedAgent(ctx.app, ctx.api, 'm@example.com');
    memberId = (await member.get('/api/auth/me').expect(200)).body.user.id;
    ownerId = (await ctx.api.get('/api/auth/me').expect(200)).body.user.id;
  });

  it('lists members and changes roles, effective immediately', async () => {
    const { body } = await ctx.api.get('/api/org/members').expect(200);
    expect(body.items.map((m: { email: string; role: string }) => [m.email, m.role])).toEqual([
      ['m@example.com', 'member'],
      ['owner@example.com', 'admin'],
    ]);
    await member.get('/api/org/members').expect(403);
    await ctx.api.patch(`/api/org/members/${memberId}`).send({ role: 'admin' }).expect(200);
    await member.get('/api/org/members').expect(200);
    expect((await member.get('/api/auth/me').expect(200)).body.user.role).toBe('admin');
  });

  it('always keeps at least one admin', async () => {
    const res = await ctx.api.patch(`/api/org/members/${ownerId}`).send({ role: 'member' }).expect(409);
    expect(res.body.error.code).toBe('LAST_ADMIN');
    await ctx.api.delete(`/api/org/members/${ownerId}`).expect(400); // not yourself
    await ctx.api.patch(`/api/org/members/${memberId}`).send({ role: 'admin' }).expect(200);
    await ctx.api.patch(`/api/org/members/${ownerId}`).send({ role: 'member' }).expect(200);
  });

  it('removing a member signs them out and deletes their personal space, but keeps shared files', async () => {
    const { personal } = await spacesOf(member);
    await uploadFile(ctx, 'private.txt', Buffer.from('p'), { agent: member, spaceId: personal });
    const shared = await uploadFile(ctx, 'shared.txt', Buffer.from('s'), { agent: member, spaceId: ctx.orgSpace });
    const before = blobGcCount();

    await ctx.api.delete(`/api/org/members/${memberId}`).expect(204);
    await member.get('/api/spaces').expect(401);
    expect(blobGcCount() - before).toBe(1);
    await ctx.api.get(`/api/files/${shared.id}/content`).expect(200);
    expect((await ctx.api.get('/api/org/members').expect(200)).body.items).toHaveLength(1);
  });

  it('lets admins rename the organization', async () => {
    await member.patch('/api/org').send({ name: 'Nope' }).expect(403);
    await ctx.api.patch('/api/org').send({ name: 'Acme Corp' }).expect(200);
    expect((await member.get('/api/org').expect(200)).body.organization.name).toBe('Acme Corp');
    expect((await spacesOf(member)).all.find((s) => s.kind === 'organization')!.name).toBe('Acme Corp');
  });
});

describe('upgrading an existing installation', () => {
  it('moves existing users and files into a default organization without losing access', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fss-migrate-'));
    try {
      // A database as it looked before multi-tenancy (schema version 2).
      const legacy = new DatabaseSync(path.join(dataDir, 'metadata.db'));
      legacy.exec('PRAGMA foreign_keys = ON');
      migrate(legacy, 2);
      const hash = await hashPassword('correct horse battery');
      const insertUser = legacy.prepare('INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
      insertUser.run('11111111-1111-4111-8111-111111111111', 'first@example.com', 'First', hash, 1, 1);
      insertUser.run('22222222-2222-4222-8222-222222222222', 'second@example.com', 'Second', hash, 2, 2);
      legacy
        .prepare(`INSERT INTO nodes (id, parent_id, type, name, size, created_at, updated_at) VALUES (?, NULL, 'folder', 'Team docs', 0, 1, 1)`)
        .run('33333333-3333-4333-8333-333333333333');
      legacy.close();

      const services = await createServices({ ...loadConfig({}), dataDir }, silentLogger);
      try {
        const app = createApp(services);
        const first = request.agent(app);
        const me = await first.post('/api/auth/signin').send({ email: 'first@example.com', password: 'correct horse battery' }).expect(200);
        expect(me.body.user).toMatchObject({ role: 'admin', organization: { name: 'Default organization' } });
        const second = request.agent(app);
        const me2 = await second.post('/api/auth/signin').send({ email: 'second@example.com', password: 'correct horse battery' }).expect(200);
        expect(me2.body.user.role).toBe('member');

        for (const agent of [first, second]) {
          const { organization, personal } = await spacesOf(agent);
          const res = await agent.get('/api/nodes').query({ spaceId: organization }).expect(200);
          expect(names(res.body)).toEqual(['Team docs']);
          expect((await agent.get('/api/nodes').query({ spaceId: personal }).expect(200)).body.total).toBe(0);
        }
      } finally {
        services.close();
      }
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
