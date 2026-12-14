import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { invitedAgent, setup, type TestContext } from './helpers.js';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.cleanup();
});

const signUp = (body: Record<string, unknown>) => ctx.anon.post('/api/auth/signup').send(body);
const valid = { organizationName: 'Analytical Engines Ltd', name: 'Ada Lovelace', email: 'Ada@Example.com', password: 'analytical-engine' };
const credentials = { email: valid.email, password: valid.password };

describe('sign up', () => {
  it('registers an organization with the new user as its admin, and starts a session', async () => {
    const agent = request.agent(ctx.app);
    const res = await agent.post('/api/auth/signup').send(valid).expect(201);
    expect(res.body.user).toMatchObject({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      role: 'admin',
      organization: { name: 'Analytical Engines Ltd' },
    });
    expect(res.body.user).not.toHaveProperty('password');
    expect(res.body.user).not.toHaveProperty('passwordHash');

    const cookie = res.headers['set-cookie']![0]!;
    expect(cookie).toMatch(/^fss_session=[\w-]{40,};/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');

    const me = await agent.get('/api/auth/me').expect(200);
    expect(me.body.user.name).toBe('Ada Lovelace');
  });

  it('never stores the password or the raw session token', async () => {
    const res = await signUp(valid).expect(201);
    const token = decodeURIComponent(/fss_session=([^;]+)/.exec(res.headers['set-cookie']![0]!)![1]!);
    const user = ctx.services.db.prepare('SELECT password_hash FROM users WHERE email = ?').get('ada@example.com') as {
      password_hash: string;
    };
    expect(user.password_hash).toMatch(/^scrypt\$/);
    expect(user.password_hash).not.toContain(valid.password);
    const sessions = ctx.services.db.prepare('SELECT token_hash FROM auth_sessions').all() as { token_hash: string }[];
    expect(sessions.some((s) => s.token_hash === token)).toBe(false);
  });

  it('rejects a duplicate email regardless of case', async () => {
    await signUp(valid).expect(201);
    const res = await signUp({ ...valid, email: 'ADA@example.COM' }).expect(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it.each([
    [{ ...valid, name: '   ' }, 'name'],
    [{ ...valid, email: 'not-an-email' }, 'email'],
    [{ ...valid, password: 'short' }, 'password'],
    [{ ...valid, password: 'x'.repeat(129) }, 'password'],
    [{ email: valid.email, password: valid.password, organizationName: 'X' }, 'name'],
    [{ ...valid, organizationName: '  ' }, 'organizationName'],
    [{ name: valid.name, email: valid.email, password: valid.password }, 'organizationName'],
  ])('validates input (%#)', async (body, field) => {
    const res = await signUp(body).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toContain(field);
  });
});

describe('sign in / sign out', () => {
  beforeEach(async () => {
    await signUp(valid).expect(201);
  });

  it('signs in with the right password (email is case-insensitive)', async () => {
    const agent = request.agent(ctx.app);
    const res = await agent.post('/api/auth/signin').send({ email: ' ADA@example.com ', password: valid.password }).expect(200);
    expect(res.body.user).toMatchObject({ name: 'Ada Lovelace', role: 'admin', organization: { name: 'Analytical Engines Ltd' } });
    await agent.get('/api/spaces').expect(200);
  });

  it('gives the same error for a wrong password and an unknown email', async () => {
    const wrong = await ctx.anon.post('/api/auth/signin').send({ email: valid.email, password: 'nope-nope-nope' }).expect(401);
    const unknown = await ctx.anon.post('/api/auth/signin').send({ email: 'who@example.com', password: 'whatever1' }).expect(401);
    expect(wrong.body.error).toMatchObject({ code: 'INVALID_CREDENTIALS', message: 'Incorrect email or password' });
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
    expect(wrong.headers['set-cookie']).toBeUndefined();
  });

  it('throttles repeated failures for an account', async () => {
    for (let i = 0; i < 10; i++) {
      await ctx.anon.post('/api/auth/signin').send({ email: valid.email, password: `wrong-${i}-xx` }).expect(401);
    }
    const res = await ctx.anon.post('/api/auth/signin').send({ email: valid.email, password: valid.password }).expect(429);
    expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(res.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('sign out invalidates the session server-side', async () => {
    const agent = request.agent(ctx.app);
    const res = await agent.post('/api/auth/signin').send(credentials).expect(200);
    const cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
    await agent.post('/api/auth/signout').expect(204);
    await agent.get('/api/auth/me').expect(401);
    // Replaying the old cookie no longer works either.
    await ctx.anon.get('/api/auth/me').set('Cookie', cookie).expect(401);
  });

  it('expires idle sessions', async () => {
    const agent = request.agent(ctx.app);
    await agent.post('/api/auth/signin').send(credentials).expect(200);
    ctx.services.db.prepare('UPDATE auth_sessions SET expires_at = 0').run();
    await agent.get('/api/auth/me').expect(401);
    // The maintenance purge removes the remaining (other users') expired sessions too.
    ctx.services.auth.purgeExpiredSessions();
    expect((ctx.services.db.prepare('SELECT COUNT(*) AS c FROM auth_sessions').get() as { c: number }).c).toBe(0);
  });
});

describe('access control', () => {
  it('requires a session for every API route except health and auth', async () => {
    const res = await ctx.anon.get('/api/nodes').expect(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    await ctx.anon.post('/api/folders').send({ name: 'x' }).expect(401);
    await ctx.anon.post('/api/uploads').send({ fileName: 'x', size: 1 }).expect(401);
    await ctx.anon.get('/api/files/00000000-0000-4000-8000-000000000000/content').expect(401);
    await ctx.anon.get('/api/auth/me').expect(401);
    await ctx.anon.get('/api/health').expect(200);
    await ctx.anon.get('/api/nodes').set('Cookie', 'fss_session=forged-token').expect(401);
  });

  it('rejects cross-origin state-changing requests', async () => {
    const res = await ctx.api.post('/api/folders').set('Origin', 'https://evil.example').send({ name: 'x' }).expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
    await ctx.anon.post('/api/auth/signin').set('Origin', 'https://evil.example').send(credentials).expect(403);
    // Same-origin browser requests pass.
    const host = '127.0.0.1:1234';
    await ctx.api.post('/api/folders').set('Host', host).set('Origin', `http://${host}`).send({ spaceId: ctx.space, name: 'ok' }).expect(201);
  });

  it("keeps each user's upload sessions private", async () => {
    const { body: session } = await ctx.api.post('/api/uploads').send({ spaceId: ctx.orgSpace, fileName: 'mine.bin', size: 4 }).expect(201);
    // A colleague who can write to the same space still cannot touch someone else's upload.
    const other = await invitedAgent(ctx.app, ctx.api, 'mallory@example.com');

    await other.get(`/api/uploads/${session.id}`).expect(404);
    await other
      .put(`/api/uploads/${session.id}/chunks/0`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('evil'))
      .expect(404);
    await other.post(`/api/uploads/${session.id}/complete`).send({}).expect(404);
    await other.delete(`/api/uploads/${session.id}`).expect(204); // idempotent no-op
    await ctx.api.get(`/api/uploads/${session.id}`).expect(200); // still intact for the owner
  });
});
