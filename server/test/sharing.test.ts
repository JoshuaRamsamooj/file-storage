import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  binary,
  invitedAgent,
  setup,
  sha256,
  signedInAgent,
  spacesOf,
  uploadFile,
  type Agent,
  type TestContext,
} from './helpers.js';

let ctx: TestContext;
/** A member of the owner's organization. */
let colleague: Agent;
/** The admin of another organization. */
let outsider: Agent;

beforeEach(async () => {
  ctx = await setup();
  colleague = await invitedAgent(ctx.app, ctx.api, 'colleague@example.com');
  outsider = await signedInAgent(ctx.app, 'partner@other.org');
});
afterEach(async () => {
  await ctx.cleanup();
});

const names = (body: { items: { name: string }[] }) => body.items.map((n) => n.name).sort();
const mkdir = async (agent: Agent, loc: { spaceId?: string; parentId?: string }, name: string) =>
  (await agent.post('/api/folders').send({ ...loc, name }).expect(201)).body;
const share = (nodeId: string, email: string, role: 'viewer' | 'editor' = 'viewer', agent: Agent = ctx.api) =>
  agent.post(`/api/nodes/${nodeId}/shares`).send({ email, role });
const download = (agent: Agent | ReturnType<typeof request>, url: string) =>
  agent.get(url).buffer(true).parse(binary);

/** Owner's personal tree: Projects/{Alpha/{plan.txt, Deep/}, Beta/secret.txt} */
async function personalTree() {
  const projects = await mkdir(ctx.api, { spaceId: ctx.space }, 'Projects');
  const alpha = await mkdir(ctx.api, { parentId: projects.id }, 'Alpha');
  const beta = await mkdir(ctx.api, { parentId: projects.id }, 'Beta');
  const deep = await mkdir(ctx.api, { parentId: alpha.id }, 'Deep');
  const plan = await uploadFile(ctx, 'plan.txt', Buffer.from('the plan'), { parentId: alpha.id });
  const secret = await uploadFile(ctx, 'secret.txt', Buffer.from('top secret'), { parentId: beta.id });
  return { projects, alpha, beta, deep, plan, secret };
}

describe('sharing with users', () => {
  it('lets a viewer browse and download the shared folder, and nothing else', async () => {
    const t = await personalTree();
    await share(t.alpha.id, 'colleague@example.com').expect(201);

    const mine = await colleague.get('/api/shared-with-me').expect(200);
    expect(mine.body.items).toHaveLength(1);
    expect(mine.body.items[0].node.name).toBe('Alpha');
    expect(mine.body.items[0].share).toMatchObject({ role: 'viewer', external: false, sharedBy: { email: 'owner@example.com' } });

    const list = await colleague.get(`/api/nodes?parentId=${t.alpha.id}`).expect(200);
    expect(names(list.body)).toEqual(['Deep', 'plan.txt']);
    expect(list.body.permission).toBe('view');
    // Sharing details are for space members only.
    expect(list.body.items[0].shared).toBeUndefined();

    // Paths start at the shared folder: "Projects" is not revealed.
    const deep = await colleague.get(`/api/nodes/${t.deep.id}`).expect(200);
    expect(deep.body.path.map((p: { name: string }) => p.name)).toEqual(['Alpha', 'Deep']);
    expect(deep.body.permission).toBe('view');

    const content = await download(colleague, `/api/files/${t.plan.id}/content`).expect(200);
    expect(content.body.toString()).toBe('the plan');

    // Outside the shared folder: indistinguishable from nonexistent.
    await colleague.get(`/api/nodes/${t.projects.id}`).expect(404);
    await colleague.get(`/api/nodes?parentId=${t.beta.id}`).expect(404);
    await colleague.get(`/api/files/${t.secret.id}/content`).expect(404);
    await colleague.get(`/api/nodes?spaceId=${ctx.space}`).expect(404);
    // Searching "all my spaces" covers the user's own spaces, not shared items.
    const search = await colleague.get('/api/nodes?recursive=true&q=plan').expect(200);
    expect(search.body.items).toHaveLength(0);
  });

  it('keeps viewers read-only', async () => {
    const t = await personalTree();
    await share(t.alpha.id, 'colleague@example.com').expect(201);

    await colleague.post('/api/folders').send({ parentId: t.alpha.id, name: 'x' }).expect(403);
    await colleague.post('/api/uploads').send({ parentId: t.alpha.id, fileName: 'a.txt', size: 1 }).expect(403);
    await colleague.patch(`/api/nodes/${t.plan.id}`).send({ name: 'mine.txt' }).expect(403);
    await colleague.post('/api/nodes/delete').send({ ids: [t.plan.id] }).expect(403);
    await colleague.post('/api/nodes/move').send({ ids: [t.plan.id], targetParentId: t.deep.id }).expect(403);
    // Not a member, so cannot see or change sharing.
    await colleague.get(`/api/nodes/${t.alpha.id}/sharing`).expect(403);
    await share(t.alpha.id, 'partner@other.org', 'viewer', colleague).expect(403);
    await colleague.put(`/api/nodes/${t.alpha.id}/link`).send({}).expect(403);

    const after = await ctx.api.get(`/api/nodes?parentId=${t.alpha.id}`).expect(200);
    expect(names(after.body)).toEqual(['Deep', 'plan.txt']);
  });

  it('lets an editor change what is inside the shared folder, but not the folder itself', async () => {
    const t = await personalTree();
    await share(t.alpha.id, 'colleague@example.com', 'editor').expect(201);

    const made = await mkdir(colleague, { parentId: t.alpha.id }, 'From colleague');
    const up = await uploadFile(ctx, 'report.txt', Buffer.from('r'), { parentId: made.id, agent: colleague });
    expect(up.spaceId).toBe(ctx.space);
    await colleague.patch(`/api/nodes/${t.plan.id}`).send({ name: 'plan-v2.txt' }).expect(200);
    await colleague.post('/api/nodes/move').send({ ids: [up.id], targetParentId: t.deep.id }).expect(200);
    await colleague.post('/api/nodes/delete').send({ ids: [made.id] }).expect(200);

    const list = await colleague.get(`/api/nodes?parentId=${t.alpha.id}`).expect(200);
    expect(list.body.permission).toBe('edit');
    expect(names(list.body)).toEqual(['Deep', 'plan-v2.txt']);

    // The shared folder itself stays where the owner put it.
    const del = await colleague.post('/api/nodes/delete').send({ ids: [t.alpha.id] }).expect(403);
    expect(del.body.error.message).toMatch(/only items inside it/);
    const { personal } = await spacesOf(colleague);
    await colleague.post('/api/nodes/move').send({ ids: [t.alpha.id], targetParentId: t.deep.id }).expect(403);
    // Content cannot be moved out of the owner's space ...
    const out = await colleague.post('/api/nodes/move').send({ ids: [t.plan.id], targetSpaceId: personal }).expect(403);
    expect(out.body.error.message).toMatch(/members of both spaces/);
    // ... and the recipient's own files cannot be moved in (they can upload instead).
    const own = await mkdir(colleague, { spaceId: personal }, 'own');
    await colleague.post('/api/nodes/move').send({ ids: [own.id], targetParentId: t.alpha.id }).expect(403);
    // Nor can things be created next to the shared folder.
    await colleague.post('/api/folders').send({ parentId: t.projects.id, name: 'x' }).expect(404);
  });

  it('applies the strongest of nested shares', async () => {
    const t = await personalTree();
    await share(t.alpha.id, 'colleague@example.com', 'viewer').expect(201);
    await share(t.deep.id, 'colleague@example.com', 'editor').expect(201);

    await colleague.post('/api/folders').send({ parentId: t.alpha.id, name: 'x' }).expect(403);
    await mkdir(colleague, { parentId: t.deep.id }, 'ok');
    const deep = await colleague.get(`/api/nodes/${t.deep.id}`).expect(200);
    expect(deep.body.permission).toBe('edit');
    // The path still starts at the topmost shared folder.
    expect(deep.body.path.map((p: { name: string }) => p.name)).toEqual(['Alpha', 'Deep']);
  });

  it('shares with users of other organizations', async () => {
    const t = await personalTree();
    const res = await share(t.alpha.id, 'PARTNER@other.org', 'editor').expect(201);
    expect(res.body.user).toMatchObject({ email: 'partner@other.org', organizationName: 'other.org org', external: true });
    expect(res.body.active).toBe(true);

    const mine = await outsider.get('/api/shared-with-me').expect(200);
    expect(mine.body.items[0].share).toMatchObject({ organizationName: 'example.com org', external: true, role: 'editor' });
    await uploadFile(ctx, 'from-partner.txt', Buffer.from('p'), { parentId: t.alpha.id, agent: outsider });
    const list = await ctx.api.get(`/api/nodes?parentId=${t.alpha.id}`).expect(200);
    expect(names(list.body)).toContain('from-partner.txt');
  });

  it('reports who an item is shared with, and changes roles', async () => {
    const t = await personalTree();
    const created = await share(t.alpha.id, 'colleague@example.com').expect(201);
    // Sharing again updates the role instead of duplicating.
    const again = await share(t.alpha.id, 'colleague@example.com', 'editor').expect(200);
    expect(again.body.id).toBe(created.body.id);
    expect(again.body.role).toBe('editor');

    const sharing = await ctx.api.get(`/api/nodes/${t.alpha.id}/sharing`).expect(200);
    expect(sharing.body.shares).toHaveLength(1);
    expect(sharing.body.shares[0]).toMatchObject({ role: 'editor', sharedBy: { name: 'owner' }, user: { name: 'colleague' } });
    expect(sharing.body.link).toBeNull();
    expect(sharing.body.policy).toEqual({ publicLinks: true, externalSharing: true });

    await ctx.api.patch(`/api/shares/${created.body.id}`).send({ role: 'viewer' }).expect(200);
    await colleague.post('/api/folders').send({ parentId: t.alpha.id, name: 'x' }).expect(403);
    // Recipients cannot change their own role.
    await colleague.patch(`/api/shares/${created.body.id}`).send({ role: 'editor' }).expect(404);

    const listing = await ctx.api.get(`/api/nodes?parentId=${t.projects.id}`).expect(200);
    expect(Object.fromEntries(listing.body.items.map((n: { name: string; shared: boolean }) => [n.name, n.shared]))).toEqual({
      Alpha: true,
      Beta: false,
    });
  });

  it('revokes access when a share is removed, by the owner or the recipient', async () => {
    const t = await personalTree();
    const s1 = await share(t.alpha.id, 'colleague@example.com').expect(201);
    await ctx.api.delete(`/api/shares/${s1.body.id}`).expect(204);
    await colleague.get(`/api/nodes/${t.alpha.id}`).expect(404);

    const s2 = await share(t.beta.id, 'colleague@example.com').expect(201);
    // Someone else cannot remove it.
    await outsider.delete(`/api/shares/${s2.body.id}`).expect(404);
    await colleague.delete(`/api/shares/${s2.body.id}`).expect(204);
    expect((await colleague.get('/api/shared-with-me').expect(200)).body.items).toHaveLength(0);
    expect((await ctx.api.get(`/api/nodes/${t.beta.id}/sharing`).expect(200)).body.shares).toHaveLength(0);
  });

  it('rejects unknown recipients and sharing with oneself', async () => {
    const t = await personalTree();
    const unknown = await share(t.alpha.id, 'nobody@example.com').expect(404);
    expect(unknown.body.error.code).toBe('USER_NOT_FOUND');
    await share(t.alpha.id, 'owner@example.com').expect(400);
    await share(t.alpha.id, 'not-an-email').expect(400);
    // Items of other organizations are invisible.
    await share(t.alpha.id, 'owner@example.com', 'viewer', outsider).expect(404);
  });

  it('rejects completing an upload after the share was revoked', async () => {
    const t = await personalTree();
    const s = await share(t.alpha.id, 'colleague@example.com', 'editor').expect(201);
    const created = await colleague.post('/api/uploads').send({ parentId: t.alpha.id, fileName: 'late.txt', size: 2 }).expect(201);
    await colleague
      .put(`/api/uploads/${created.body.id}/chunks/0`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hi'))
      .expect(200);
    await ctx.api.delete(`/api/shares/${s.body.id}`).expect(204);
    await colleague.post(`/api/uploads/${created.body.id}/complete`).send({}).expect(404);
    const list = await ctx.api.get(`/api/nodes?parentId=${t.alpha.id}`).expect(200);
    expect(names(list.body)).not.toContain('late.txt');
  });

  it('searches inside a shared folder without revealing the folders above it', async () => {
    const t = await personalTree();
    await share(t.projects.id, 'colleague@example.com').expect(201);
    const res = await colleague.get(`/api/nodes?parentId=${t.alpha.id}&recursive=true&q=plan`).expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].path.map((p: { name: string }) => p.name)).toEqual(['Projects', 'Alpha']);

    // Same search for a share of Alpha only: "Projects" is hidden.
    await ctx.api.delete(`/api/shares/${(await ctx.api.get(`/api/nodes/${t.projects.id}/sharing`)).body.shares[0].id}`).expect(204);
    await share(t.alpha.id, 'colleague@example.com').expect(201);
    const res2 = await colleague.get(`/api/nodes?parentId=${t.alpha.id}&recursive=true&q=plan`).expect(200);
    expect(res2.body.items[0].path.map((p: { name: string }) => p.name)).toEqual(['Alpha']);
  });

  it('keeps shares when the item moves between the owner’s spaces, and drops them with the item', async () => {
    const t = await personalTree();
    await share(t.alpha.id, 'colleague@example.com').expect(201);
    await ctx.api.post('/api/nodes/move').send({ ids: [t.alpha.id], targetSpaceId: ctx.orgSpace }).expect(200);
    await colleague.get(`/api/nodes/${t.plan.id}`).expect(200);

    await ctx.api.post('/api/nodes/delete').send({ ids: [t.alpha.id] }).expect(200);
    expect((await colleague.get('/api/shared-with-me').expect(200)).body.items).toHaveLength(0);
    const rows = ctx.services.db.prepare('SELECT COUNT(*) AS c FROM node_shares').get() as { c: number };
    expect(rows.c).toBe(0);
  });

  it('removes shares to a user who is removed from their organization', async () => {
    const t = await personalTree();
    await share(t.alpha.id, 'colleague@example.com').expect(201);
    const { body } = await ctx.api.get('/api/org/members').expect(200);
    const id = body.items.find((m: { email: string }) => m.email === 'colleague@example.com').id;
    await ctx.api.delete(`/api/org/members/${id}`).expect(204);
    expect((await ctx.api.get(`/api/nodes/${t.alpha.id}/sharing`).expect(200)).body.shares).toHaveLength(0);
  });
});

describe('external sharing policy', () => {
  it('is enforced when sharing and on every access', async () => {
    const t = await personalTree();
    const s = await share(t.alpha.id, 'partner@other.org').expect(201);
    await share(t.alpha.id, 'colleague@example.com').expect(201);

    await ctx.api.patch('/api/org').send({ sharing: { externalSharing: false } }).expect(200);
    const blocked = await share(t.beta.id, 'partner@other.org').expect(403);
    expect(blocked.body.error.code).toBe('EXTERNAL_SHARING_DISABLED');
    // The existing external share stops working immediately ...
    await outsider.get(`/api/nodes/${t.alpha.id}`).expect(404);
    expect((await outsider.get('/api/shared-with-me').expect(200)).body.items).toHaveLength(0);
    // ... is shown as inactive to the owner ...
    const sharing = await ctx.api.get(`/api/nodes/${t.alpha.id}/sharing`).expect(200);
    expect(sharing.body.shares.find((x: { id: string }) => x.id === s.body.id).active).toBe(false);
    // ... while sharing inside the organization is unaffected.
    await colleague.get(`/api/nodes/${t.alpha.id}`).expect(200);

    await ctx.api.patch('/api/org').send({ sharing: { externalSharing: true } }).expect(200);
    await outsider.get(`/api/nodes/${t.alpha.id}`).expect(200);
  });

  it('can only be changed by admins and is visible to every member', async () => {
    await colleague.patch('/api/org').send({ sharing: { publicLinks: false } }).expect(403);
    await ctx.api.patch('/api/org').send({}).expect(400);
    const res = await ctx.api.patch('/api/org').send({ sharing: { publicLinks: false } }).expect(200);
    expect(res.body.organization.sharing).toEqual({ publicLinks: false, externalSharing: true });
    expect(res.body.organization.name).toBe('example.com org');
    const me = await colleague.get('/api/auth/me').expect(200);
    expect(me.body.user.organization.sharing).toEqual({ publicLinks: false, externalSharing: true });
  });
});

describe('public links', () => {
  it('gives anyone read-only access to a shared folder', async () => {
    const t = await personalTree();
    const link = await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({}).expect(201);
    expect(link.body).toMatchObject({ expiresAt: null, active: true, createdBy: { name: 'owner' } });
    const token = link.body.token as string;
    const base = `/api/public/links/${token}`;

    const info = await ctx.anon.get(base).expect(200);
    expect(info.body).toMatchObject({ organizationName: 'example.com org', expiresAt: null });
    expect(info.body.root).toMatchObject({ id: t.alpha.id, name: 'Alpha', parentId: null, type: 'folder' });
    expect(info.body.root.spaceId).toBeUndefined();
    expect(info.headers['x-robots-tag']).toMatch(/noindex/);

    const list = await ctx.anon.get(`${base}/nodes`).expect(200);
    expect(names(list.body)).toEqual(['Deep', 'plan.txt']);
    const deepList = await ctx.anon.get(`${base}/nodes?parentId=${t.deep.id}`).expect(200);
    expect(deepList.body.items).toEqual([]);
    const deep = await ctx.anon.get(`${base}/nodes/${t.deep.id}`).expect(200);
    expect(deep.body.path.map((p: { name: string }) => p.name)).toEqual(['Alpha', 'Deep']);

    const content = await download(ctx.anon, `${base}/files/${t.plan.id}/content`).expect(200);
    expect(sha256(content.body)).toBe(sha256(Buffer.from('the plan')));
    const part = await download(ctx.anon, `${base}/files/${t.plan.id}/content`).set('Range', 'bytes=4-7').expect(206);
    expect(part.body.toString()).toBe('plan');

    // Nothing outside the linked folder is reachable through it.
    await ctx.anon.get(`${base}/nodes/${t.projects.id}`).expect(404);
    await ctx.anon.get(`${base}/nodes?parentId=${t.beta.id}`).expect(404);
    await ctx.anon.get(`${base}/files/${t.secret.id}/content`).expect(404);
    // And it grants nothing to the signed-in API.
    await ctx.anon.get(`/api/nodes/${t.alpha.id}`).expect(401);
    await outsider.get(`/api/nodes/${t.alpha.id}`).expect(404);
  });

  it('supports the same search, filters and sorting as signed-in listings, within the link only', async () => {
    const t = await personalTree();
    await uploadFile(ctx, 'plan-b.txt', Buffer.from('b'), { parentId: t.deep.id });
    const { body } = await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({}).expect(201);
    const base = `/api/public/links/${body.token}`;

    const found = await ctx.anon.get(`${base}/nodes?recursive=true&q=plan&sort=name&order=desc`).expect(200);
    expect(found.body.items.map((n: { name: string }) => n.name)).toEqual(['plan.txt', 'plan-b.txt']);
    // Paths start at the linked folder.
    expect(found.body.items[1].path.map((p: { name: string }) => p.name)).toEqual(['Alpha', 'Deep']);
    expect(found.body.items[0].path.map((p: { name: string }) => p.name)).toEqual(['Alpha']);
    // "secret.txt" lives outside the link and never matches.
    const secret = await ctx.anon.get(`${base}/nodes?recursive=true&q=secret`).expect(200);
    expect(secret.body.items).toEqual([]);
    const folders = await ctx.anon.get(`${base}/nodes?recursive=true&type=folder`).expect(200);
    expect(names(folders.body)).toEqual(['Deep']);
    const inDeep = await ctx.anon.get(`${base}/nodes?parentId=${t.deep.id}&recursive=true&q=plan`).expect(200);
    expect(names(inDeep.body)).toEqual(['plan-b.txt']);
    await ctx.anon.get(`${base}/nodes?recursive=true&parentId=${t.beta.id}`).expect(404);
  });

  it('works for a single file', async () => {
    const t = await personalTree();
    const { body } = await ctx.api.put(`/api/nodes/${t.plan.id}/link`).send({}).expect(201);
    const base = `/api/public/links/${body.token}`;
    const info = await ctx.anon.get(base).expect(200);
    expect(info.body.root).toMatchObject({ name: 'plan.txt', type: 'file', size: 8 });
    await ctx.anon.get(`${base}/nodes`).expect(400);
    const content = await download(ctx.anon, `${base}/files/${t.plan.id}/content`).expect(200);
    expect(content.body.toString()).toBe('the plan');
  });

  it('expires, can be extended and keeps its URL', async () => {
    const t = await personalTree();
    const future = new Date(Date.now() + 60_000).toISOString();
    const created = await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({ expiresAt: future }).expect(201);
    const base = `/api/public/links/${created.body.token}`;
    await ctx.anon.get(base).expect(200);

    ctx.services.db.prepare('UPDATE share_links SET expires_at = ?').run(Date.now() - 1);
    const expired = await ctx.anon.get(base).expect(404);
    expect(expired.body.error.code).toBe('LINK_INVALID');
    expect((await ctx.api.get(`/api/nodes/${t.alpha.id}/sharing`)).body.link.active).toBe(false);

    const updated = await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({ expiresAt: null }).expect(200);
    expect(updated.body.token).toBe(created.body.token);
    await ctx.anon.get(base).expect(200);

    await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({ expiresAt: '2000-01-01T00:00:00Z' }).expect(400);
    await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({ expiresAt: 'tomorrow' }).expect(400);
  });

  it('stops working when removed; a new link has a new URL', async () => {
    const t = await personalTree();
    const first = await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({}).expect(201);
    await ctx.api.delete(`/api/nodes/${t.alpha.id}/link`).expect(204);
    await ctx.api.delete(`/api/nodes/${t.alpha.id}/link`).expect(404);
    await ctx.anon.get(`/api/public/links/${first.body.token}`).expect(404);
    const second = await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({}).expect(201);
    expect(second.body.token).not.toBe(first.body.token);
  });

  it('follows the organization policy', async () => {
    const t = await personalTree();
    const { body } = await ctx.api.put(`/api/nodes/${t.alpha.id}/link`).send({}).expect(201);
    await ctx.api.patch('/api/org').send({ sharing: { publicLinks: false } }).expect(200);
    await ctx.anon.get(`/api/public/links/${body.token}`).expect(404);
    const res = await ctx.api.put(`/api/nodes/${t.beta.id}/link`).send({}).expect(403);
    expect(res.body.error.code).toBe('PUBLIC_LINKS_DISABLED');
    expect((await ctx.api.get(`/api/nodes/${t.alpha.id}/sharing`)).body.link.active).toBe(false);

    await ctx.api.patch('/api/org').send({ sharing: { publicLinks: true } }).expect(200);
    await ctx.anon.get(`/api/public/links/${body.token}`).expect(200);
  });

  it('can be managed by any member of the space, and by nobody else', async () => {
    const folder = await mkdir(ctx.api, { spaceId: ctx.orgSpace }, 'Shared docs');
    await colleague.put(`/api/nodes/${folder.id}/link`).send({}).expect(201);
    const sharing = await ctx.api.get(`/api/nodes/${folder.id}/sharing`).expect(200);
    expect(sharing.body.link.createdBy.name).toBe('colleague');
    await outsider.put(`/api/nodes/${folder.id}/link`).send({}).expect(404);
    await outsider.delete(`/api/nodes/${folder.id}/link`).expect(404);
  });

  it('rejects malformed and unknown tokens alike', async () => {
    await ctx.anon.get('/api/public/links/short').expect(400);
    const res = await ctx.anon.get(`/api/public/links/${'a'.repeat(43)}`).expect(404);
    expect(res.body.error.code).toBe('LINK_INVALID');
  });
});
