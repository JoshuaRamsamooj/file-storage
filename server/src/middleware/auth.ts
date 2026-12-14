import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors.js';
import { parseCookies } from '../lib/cookies.js';
import type { AuthService } from '../services/AuthService.js';

export const SESSION_COOKIE = 'fss_session';

export const sessionToken = (req: Request): string | undefined => parseCookies(req.header('cookie'))[SESSION_COOKIE];

/** Requires a valid session cookie; attaches `req.principal`. */
export function requireAuth(auth: AuthService) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const token = sessionToken(req);
    const principal = token ? auth.authenticate(token) : null;
    if (!principal) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    req.principal = principal;
    req.log = req.log.child({ userId: principal.id, orgId: principal.orgId });
    next();
  };
}

/**
 * CSRF defence in depth (the session cookie is already SameSite=Lax): reject
 * state-changing requests whose Origin is neither this host nor an allowed
 * CORS origin. Requests without an Origin header (non-browser clients) pass.
 */
export function requireSameOrigin(allowedOrigins: string[]) {
  const allowed = new Set(allowedOrigins);
  return (req: Request, _res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.header('origin');
    if (!origin || allowed.has(origin)) return next();
    let host: string | null = null;
    try {
      host = new URL(origin).host;
    } catch {
      /* "null" or malformed */
    }
    if (host && host === req.header('host')) return next();
    throw new AppError(403, 'FORBIDDEN_ORIGIN', 'Cross-origin request rejected');
  };
}
