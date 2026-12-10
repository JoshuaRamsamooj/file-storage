export interface ByteRange {
  start: number;
  /** Inclusive. */
  end: number;
}

/**
 * Parses a single-range HTTP Range header (RFC 9110 §14.1.2).
 * Returns null when the header is absent or not a byte range we serve (in
 * which case the full content is sent), or 'unsatisfiable'.
 * Multi-range requests are answered with the full body, which is permitted.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startStr = '', endStr = ''] = match;
  if (startStr === '' && endStr === '') return null;

  if (startStr === '') {
    // Suffix range: last N bytes.
    const suffix = Number(endStr);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startStr);
  let end = endStr === '' ? size - 1 : Number(endStr);
  if (start >= size) return 'unsatisfiable';
  if (end < start) return null;
  end = Math.min(end, size - 1);
  return { start, end };
}
