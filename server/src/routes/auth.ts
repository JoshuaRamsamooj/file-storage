import { Router, type Response } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import { notFound } from '../errors.js';
import { serializeCookie } from '../lib/cookies.js';
import { SESSION_COOKIE, requireAuth, sessionToken } from '../middleware/auth.js';
import type { AuthService } from '../services/AuthService.js';
import { invalidInvitation, type OrgService } from '../services/OrgService.js';
import { acceptInvitationBody, inviteToken, signUpBody } from './schemas.js';

// No complexity rules on sign-in: just check what was sent.
const signInBody = z.object({ email: z.string().trim().max(254), password: z.string().max(128) });

export function authRoutes(auth: AuthService, orgs: OrgService, config: Config): Router {
  const r = Router();

  const setSession = (res: Response, token: string) =>
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, token, { maxAgeMs: config.sessionTtlMs, secure: config.cookieSecure }));

  r.post('/auth/signup', async (req, res) => {
    const { user, token } = await auth.signUp(signUpBody.parse(req.body));
    setSession(res, token);
    res.status(201).json({ user });
  });

  /** Public preview of an invitation, so the sign-up page can show who is inviting whom. */
  r.get('/auth/invitations/:token', (req, res) => {
    const invitation = orgs.findInvitation(inviteToken.parse(req.params.token));
    if (!invitation) throw invalidInvitation();
    res.json({
      invitation: {
        organizationName: invitation.organizationName,
        email: invitation.email,
        role: invitation.role,
        expiresAt: new Date(invitation.expiresAt).toISOString(),
      },
    });
  });

  /** Creates an account in the inviting organization and signs it in. */
  r.post('/auth/invitations/:token/accept', async (req, res) => {
    const token = inviteToken.parse(req.params.token);
    const { user, token: session } = await auth.acceptInvitation(token, acceptInvitationBody.parse(req.body));
    setSession(res, session);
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
