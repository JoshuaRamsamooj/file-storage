/** File categories used for filtering. Derived from the MIME type. */
export const CATEGORIES = ['image', 'video', 'audio', 'document', 'archive', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

const DOCUMENT_TYPES = [
  'application/pdf',
  'application/msword',
  'application/rtf',
  'application/json',
  'application/xml',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
];
const DOCUMENT_PREFIXES = ['text/', 'application/vnd.openxmlformats-officedocument.', 'application/vnd.oasis.opendocument.'];
const ARCHIVE_TYPES = [
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/x-bzip2',
  'application/x-xz',
  'application/zstd',
];

function sqlList(values: string[]): string {
  return values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');
}

const conditions: Record<Exclude<Category, 'other'>, string> = {
  image: `mime_type LIKE 'image/%'`,
  video: `mime_type LIKE 'video/%'`,
  audio: `mime_type LIKE 'audio/%'`,
  document: `(mime_type IN (${sqlList(DOCUMENT_TYPES)}) OR ${DOCUMENT_PREFIXES.map((p) => `mime_type LIKE '${p}%'`).join(' OR ')})`,
  archive: `mime_type IN (${sqlList(ARCHIVE_TYPES)})`,
};

/** SQL boolean expression (over the `nodes` table) matching files in `category`. Built from constants only. */
export function categorySql(category: Category): string {
  if (category === 'other') {
    return `(mime_type IS NULL OR NOT (${Object.values(conditions).join(' OR ')}))`;
  }
  return conditions[category];
}

export function categoryOf(mimeType: string | null): Category {
  const m = (mimeType ?? '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (DOCUMENT_TYPES.includes(m) || DOCUMENT_PREFIXES.some((p) => m.startsWith(p))) return 'document';
  if (ARCHIVE_TYPES.includes(m)) return 'archive';
  return 'other';
}

const BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', htm: 'text/html',
  css: 'text/css', js: 'text/javascript', json: 'application/json', xml: 'application/xml',
  pdf: 'application/pdf', rtf: 'application/rtf',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4',
  zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip', tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar', bz2: 'application/x-bzip2',
  xz: 'application/x-xz', zst: 'application/zstd',
};

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

/**
 * Picks a MIME type: the client-declared one if well-formed and specific,
 * otherwise a guess from the extension, otherwise octet-stream.
 * The value is only used for display/filtering; downloads are always served
 * as attachments with nosniff, so a wrong value is not a security concern.
 */
export function resolveMimeType(fileName: string, declared?: string | null): string {
  const d = (declared ?? '').toLowerCase().split(';')[0]!.trim();
  if (d && d !== 'application/octet-stream' && MIME_PATTERN.test(d)) return d;
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : '';
  return BY_EXTENSION[ext] ?? 'application/octet-stream';
}
