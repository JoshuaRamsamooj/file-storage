import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import { transaction, type Db } from '../db/database.js';
import { AppError, conflict } from '../errors.js';
import { AttemptLimiter } from '../lib/attemptLimiter.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import type { Logger } from '../logger.js';

export interface UserDto {
  id: string;
  email: string;
  name: string;
  createdAt: string;
}

/** The authenticated caller, attached to each request. */
export interface Principal {
  id: string;
  email: string;
  name: string;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  created_at: number;
}

const toDto = (u: UserRow): UserDto => ({
  id: u.id,
  email: u.email,
  name: u.name,
  createdAt: new Date(u.created_at).toISOString(),
});

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Refresh `last_seen_at`/expiry at most this often, to avoid a write per request. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const invalidCredentials = () => new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect email or password');

/**
 * Email + password accounts with opaque server-side sessions.
 * Email ownership is not verified yet (by design, for now).
 */
export class AuthService {
  private readonly limiter: AttemptLimiter;
  private dummyHash: Promise<string> | undefined;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.limiter = new AttemptLimiter(10, 15 * 60 * 1000, now);
  }

  async signUp(input: { name: string; email: string; password: string }): Promise<{ user: UserDto; token: string }> {
    const email = input.email.trim().toLowerCase();
    if (this.findByEmail(email)) throw this.emailTaken();
    const passwordHash = await hashPassword(input.password);
    const now = this.now();
    const row: UserRow = { id: randomUUID(), email, name: input.name.trim(), password_hash: passwordHash, created_at: now };
    try {
      transaction(this.db, () => {
        this.db
          .prepare('INSERT INTO users (id, email, name, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(row.id, row.email, row.name, row.password_hash, now, now);
      });
    } catch (err) {
      // Lost a race with a concurrent sign-up for the same email.
      if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) throw this.emailTaken();
      throw err;
    }
    this.logger.info('auth.signed_up', { userId: row.id });
    return { user: toDto(row), token: this.createSession(row.id) };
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
    return { user: toDto(user), token: this.createSession(user.id) };
  }

  signOut(token: string): void {
    this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashToken(token));
  }

  /** Resolves a session token to its user, sliding the expiry forward. Returns null if invalid/expired. */
  authenticate(token: string): Principal | null {
    if (!token || token.length > 256) return null;
    const tokenHash = hashToken(token);
    const row = this.db
      .prepare(
        `SELECT u.id, u.email, u.name, s.last_seen_at, s.expires_at
           FROM auth_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as { id: string; email: string; name: string; last_seen_at: number; expires_at: number } | undefined;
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
    return { id: row.id, email: row.email, name: row.name };
  }

  getUser(id: string): UserDto | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    return row ? toDto(row) : null;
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
