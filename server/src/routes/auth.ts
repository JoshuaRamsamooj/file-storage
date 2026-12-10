import { Router, type Response } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import { notFound } from '../errors.js';
import { serializeCookie } from '../lib/cookies.js';
import { SESSION_COOKIE, requireAuth, sessionToken } from '../middleware/auth.js';
import type { AuthService } from '../services/AuthService.js';

const email = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid email address');
// Upper bound keeps hashing cost bounded for hostile input.
const password = z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password must be at most 128 characters');

const signUpBody = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100, 'Name must be at most 100 characters'),
  email,
  password,
});
// No complexity rules on sign-in: just check what was sent.
const signInBody = z.object({ email: z.string().trim().max(254), password: z.string().max(128) });

export function authRoutes(auth: AuthService, config: Config): Router {
  const r = Router();

  const setSession = (res: Response, token: string) =>
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, token, { maxAgeMs: config.sessionTtlMs, secure: config.cookieSecure }));

  r.post('/auth/signup', async (req, res) => {
    const { user, token } = await auth.signUp(signUpBody.parse(req.body));
    setSession(res, token);
    res.status(201).json({ user });
  });

  r.post('/auth/signin', async (req, res) => {
    const { user, token } = await auth.signIn(signInBody.parse(req.body));
    setSession(res, token);
    res.json({ user });
  });

  r.post('/auth/signout', (req, res) => {
    const token = sessionToken(req);
    if (token) auth.signOut(token);
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, '', { maxAgeMs: 0, secure: config.cookieSecure }));
    res.status(204).end();
  });

  r.get('/auth/me', requireAuth(auth), (req, res) => {
    const user = auth.getUser(req.principal.id);
    if (!user) throw notFound('User');
    res.json({ user });
  });

  return r;
}
