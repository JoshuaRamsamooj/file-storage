import path from 'node:path';

export interface Config {
  host: string;
  port: number;
  /** Root directory for the metadata database, blobs and upload staging. */
  dataDir: string;
  /** Hard upper bound for a single file, in bytes. */
  maxFileSize: number;
  /** Chunk size used when the client does not request one. */
  defaultChunkSize: number;
  minChunkSize: number;
  maxChunkSize: number;
  /** Upper bound on chunks per upload; chunk size is raised to stay under it. */
  maxChunks: number;
  /** Idle upload sessions are expired after this long without activity. */
  uploadSessionTtlMs: number;
  /** How often background maintenance (expiry, blob GC) runs. */
  maintenanceIntervalMs: number;
  /** If set, the built web UI is served from this directory. */
  webDistDir: string | null;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Comma-separated list of origins allowed for CORS; empty = same-origin only. */
  corsOrigins: string[];
  /** Sign-in sessions expire after this long without activity. */
  sessionTtlMs: number;
  /** Send the session cookie with the Secure flag (requires HTTPS). */
  cookieSecure: boolean;
  /** Organization invitation links expire after this long. */
  invitationTtlMs: number;
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid configuration: ${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const logLevel = (env.LOG_LEVEL ?? 'info') as Config['logLevel'];
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    throw new Error(`Invalid configuration: LOG_LEVEL "${logLevel}"`);
  }
  const config: Config = {
    host: env.HOST ?? '127.0.0.1',
    port: int(env, 'PORT', 4000),
    dataDir: path.resolve(env.DATA_DIR ?? './data'),
    maxFileSize: int(env, 'MAX_FILE_SIZE', 100 * GiB),
    defaultChunkSize: int(env, 'DEFAULT_CHUNK_SIZE', 8 * MiB),
    minChunkSize: int(env, 'MIN_CHUNK_SIZE', 256 * 1024),
    maxChunkSize: int(env, 'MAX_CHUNK_SIZE', 64 * MiB),
    maxChunks: int(env, 'MAX_CHUNKS', 10_000),
    uploadSessionTtlMs: int(env, 'UPLOAD_SESSION_TTL_MS', 24 * 60 * 60 * 1000),
    maintenanceIntervalMs: int(env, 'MAINTENANCE_INTERVAL_MS', 5 * 60 * 1000),
    webDistDir: env.WEB_DIST_DIR ? path.resolve(env.WEB_DIST_DIR) : null,
    logLevel,
    corsOrigins: (env.CORS_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    sessionTtlMs: int(env, 'SESSION_TTL_MS', 7 * 24 * 60 * 60 * 1000),
    cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
    invitationTtlMs: int(env, 'INVITATION_TTL_MS', 7 * 24 * 60 * 60 * 1000),
  };
  if (config.minChunkSize > config.maxChunkSize) {
    throw new Error('Invalid configuration: MIN_CHUNK_SIZE exceeds MAX_CHUNK_SIZE');
  }
  if (config.maxChunks < 1) throw new Error('Invalid configuration: MAX_CHUNKS must be >= 1');
  return config;
}
