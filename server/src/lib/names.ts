import { badRequest } from '../errors.js';

export const MAX_NAME_LENGTH = 255;

// Characters that are invalid in names on at least one major platform, plus
// ASCII control characters. Rejecting them keeps downloads portable.
// eslint-disable-next-line no-control-regex
const INVALID_CHARS = /[\u0000-\u001f\u007f/\\:*?"<>|]/;

/** Normalizes and validates a file or folder name. Throws 400 on invalid input. */
export function normalizeName(raw: string): string {
  const name = raw.normalize('NFC').trim();
  if (name.length === 0) throw badRequest('Name must not be empty');
  if (name.length > MAX_NAME_LENGTH) throw badRequest(`Name must be at most ${MAX_NAME_LENGTH} characters`);
  if (name === '.' || name === '..') throw badRequest('Name must not be "." or ".."');
  if (INVALID_CHARS.test(name)) {
    throw badRequest('Name contains invalid characters (/ \\ : * ? " < > | or control characters)');
  }
  return name;
}

/** Produces "name (n).ext" for the n-th duplicate. */
export function numberedName(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  // Treat dotfiles (".env") and names without an extension as having no extension.
  if (dot <= 0) return `${name} (${n})`;
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
}

/**
 * Normalizes and validates a display label (organization, group or unit
 * name, job title). Throws 400 naming `what` on invalid input.
 */
export function normalizeLabel(raw: string, what: string, max: number): string {
  const name = raw.normalize('NFC').trim();
  if (!name) throw badRequest(`${what} must not be empty`);
  if (name.length > max) throw badRequest(`${what} must be at most ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw badRequest(`${what} contains invalid characters`);
  return name;
}

export const isUniqueViolation = (err: unknown) => err instanceof Error && /UNIQUE constraint failed/.test(err.message);
