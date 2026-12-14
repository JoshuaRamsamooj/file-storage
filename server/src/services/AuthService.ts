import { randomBytes, randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import { transaction, type Db } from '../db/database.js';
import type { OrgRole, Principal } from '../domain.js';
import { AppError, conflict } from '../errors.js';
import { AttemptLimiter } from '../lib/attemptLimiter.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import type { Logger } from '../logger.js';
import { hashToken, invalidInvitation, type OrgService, type SharingPolicy } from './OrgService.js';
import type { SpaceService } from './SpaceService.js';

export type { Principal } from '../domain.js';

export interface UserDto {
  id: string;
  email: string;
  name: string;
  role: OrgRole;
  organization: { id: string; name: string; sharing: SharingPolicy };
  createdAt: string;
}

interface UserRow {
  id: string;
  org_id: string;
  role: OrgRole;
  email: string;
  name: string;
  password_hash: string;
  created_at: number;
}

/** Refresh `last_seen_at`/expiry at most this often, to avoid a write per request. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const invalidCredentials = () => new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect email or password');

/**
 * Email + password accounts with opaque server-side sessions. Every account
 * belongs to exactly one organization: signing up registers a new
 * organization (with the new user as its admin); everyone else joins an
 * existing organization by accepting an invitation.
 * Email ownership is not verified yet (by design, for now).
 */
export class AuthService {
  private readonly limiter: AttemptLimiter;
  private dummyHash: Promise<string> | undefined;

  constructor(
    private readonly db: Db,
    private readonly orgs: OrgService,
    private readonly spaces: SpaceService,
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.limiter = new AttemptLimiter(10, 15 * 60 * 1000, now);
  }

  /** Registers a new organization and its first admin. */
  async signUp(input: {
    organizationName: string;
    name: string;
    email: string;
    password: string;
  }): Promise<{ user: UserDto; token: string }> {
    const email = input.email.trim().toLowerCase();
    if (this.findByEmail(email)) throw this.emailTaken();
    const passwordHash = await hashPassword(input.password);
    const userId = this.guardEmail(() =>
      transaction(this.db, () => {
        const orgId = this.orgs.createOrganizationInTransaction(input.organizationName);
        return this.insertUser({ orgId, role: 'admin', email, name: input.name, passwordHash });
      }),
    );
    this.logger.info('auth.signed_up', { userId });
    return { user: this.requireUser(userId), token: this.createSession(userId) };
  }

  /** Creates an account in the inviting organization. The email is the one the invitation was sent to. */
  async acceptInvitation(
    inviteToken: string,
    input: { name: string; password: string },
  ): Promise<{ user: UserDto; token: string }> {
    const invitation = this.orgs.findInvitation(inviteToken);
    if (!invitation) throw invalidInvitation();
    if (this.findByEmail(invitation.email)) throw this.emailTaken();
    const passwordHash = await hashPassword(input.password);
    const userId = this.guardEmail(() =>
      transaction(this.db, () => {
        // Re-validated inside the transaction: the invitation may have been
        // revoked, replaced or used while the password was being hashed.
        this.orgs.consumeInvitationInTransaction(invitation.id);
        return this.insertUser({
          orgId: invitation.orgId,
          role: invitation.role,
          email: invitation.email,
          name: input.name,
          passwordHash,
        });
      }),
    );
    this.logger.info('auth.invitation_accepted', { userId, orgId: invitation.orgId });
    return { user: this.requireUser(userId), token: this.createSession(userId) };
  }

  async signIn(input: { email: string; password: string }): Promise<{ user: UserDto; token: string }> {
    const email = input.email.trim().toLowerCase();
    const retryAfter = this.limiter.retryAfter(email);
    if (retryAfter > 0) {
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed sign-in attempts. Try again later.', {
        retryAfterSeconds: Math.ceil(retryAfter / 1000),
      });
    }
    const user = this.findByEmail(email);
    // Always run a hash so response time doesn't reveal whether the email exists.
    const ok = user
      ? await verifyPassword(input.password, user.password_hash)
      : (await verifyPassword(input.password, await this.getDummyHash()), false);
    if (!user || !ok) {
      this.limiter.recordFailure(email);
      this.logger.info('auth.sign_in_failed', { reason: user ? 'bad_password' : 'unknown_email' });
      throw invalidCredentials();
    }
    this.limiter.reset(email);
    this.logger.info('auth.signed_in', { userId: user.id });
    return { user: this.requireUser(user.id), token: this.createSession(user.id) };
  }

  signOut(token: string): void {
    this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashToken(token));
  }

  /** Resolves a session token to its user, sliding the expiry forward. Returns null if invalid/expired. */
  authenticate(token: string): Principal | null {
    if (!token || token.length > 256) return null;
    const tokenHash = hashToken(token);
    // Role and organization are read on every request, so a role change or
    // removal from the organization takes effect immediately.
    const row = this.db
      .prepare(
        `SELECT u.id, u.email, u.name, u.org_id, u.role, s.last_seen_at, s.expires_at
           FROM auth_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as
      | { id: string; email: string; name: string; org_id: string; role: OrgRole; last_seen_at: number; expires_at: number }
      | undefined;
    const now = this.now();
    if (!row) return null;
    if (row.expires_at <= now) {
      this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    if (now - row.last_seen_at > TOUCH_INTERVAL_MS) {
      this.db
        .prepare('UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?')
        .run(now, now + this.config.sessionTtlMs, tokenHash);
    }
    return { id: row.id, email: row.email, name: row.name, orgId: row.org_id, role: row.role };
  }

  getUser(id: string): UserDto | null {
    const row = this.db
      .prepare(
        `SELECT u.id, u.email, u.name, u.role, u.created_at, o.id AS org_id, o.name AS org_name,
                o.allow_public_links, o.allow_external_sharing
           FROM users u JOIN organizations o ON o.id = u.org_id WHERE u.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          email: string;
          name: string;
          role: OrgRole;
          created_at: number;
          org_id: string;
          org_name: string;
          allow_public_links: number;
          allow_external_sharing: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
      organization: {
        id: row.org_id,
        name: row.org_name,
        sharing: { publicLinks: row.allow_public_links === 1, externalSharing: row.allow_external_sharing === 1 },
      },
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  purgeExpiredSessions(): number {
    return Number(this.db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(this.now()).changes);
  }

  private createSession(userId: string): string {
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    this.db
      .prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), userId, now, now, now + this.config.sessionTtlMs);
    return token;
  }

  /** Inserts a user and their personal space. Must run inside the caller's transaction. */
  private insertUser(u: { orgId: string; role: OrgRole; email: string; name: string; passwordHash: string }): string {
    const id = randomUUID();
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO users (id, org_id, role, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, u.orgId, u.role, u.email, u.name.trim(), u.passwordHash, now, now);
    this.spaces.createPersonalSpace(u.orgId, id);
    return id;
  }

  private requireUser(id: string): UserDto {
    const user = this.getUser(id);
    if (!user) throw new Error(`User ${id} vanished`);
    return user;
  }

  /** Maps a lost race with a concurrent sign-up for the same email to 409. */
  private guardEmail<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed: users\.email/.test(err.message)) throw this.emailTaken();
      throw err;
    }
  }

  private findByEmail(email: string): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email) as UserRow | undefined;
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
    return this.dummyHash;
  }

  private emailTaken() {
    return conflict('EMAIL_TAKEN', 'An account with this email already exists');
  }
}
