import type { FsNode } from '../api/types';

export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'csv' | 'json' | 'text' | 'none';

/** Text previews read at most this many bytes (via a Range request). */
export const TEXT_PREVIEW_BYTES = 512 * 1024;
export const CSV_PREVIEW_ROWS = 1000;

// Extensions the server may store as application/octet-stream but that are text.
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'log', 'ini', 'cfg', 'conf', 'env', 'properties', 'toml', 'yaml', 'yml',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs',
  'php', 'pl', 'lua', 'r', 'sql', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'dockerfile', 'makefile',
  'gitignore', 'gitattributes', 'editorconfig', 'graphql', 'proto', 'tf', 'hcl', 'gradle', 'srt', 'vtt',
]);
const TEXT_MIMES = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/x-yaml',
  'application/yaml', 'application/x-sh', 'application/sql', 'application/toml', 'application/x-ndjson',
]);
// Formats browsers commonly can't decode natively; better a clear message than a broken element.
const UNSUPPORTED_IMAGES = new Set(['image/heic', 'image/heif', 'image/tiff', 'image/x-adobe-dng']);

function extension(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  // Extension-less well-known names ("Dockerfile", "Makefile") count as their own extension.
  return dot >= 0 ? lower.slice(dot + 1) : lower;
}

/** Decides how (and whether) the viewer can render a file. */
export function previewKind(node: Pick<FsNode, 'type' | 'name' | 'mimeType'>): PreviewKind {
  if (node.type !== 'file') return 'none';
  const mime = (node.mimeType ?? '').toLowerCase();
  const ext = extension(node.name);

  if (mime.startsWith('image/')) return UNSUPPORTED_IMAGES.has(mime) ? 'none' : 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/csv' || ext === 'csv' || ext === 'tsv' || mime === 'text/tab-separated-values') return 'csv';
  if (mime === 'application/json' || ext === 'json' || ext === 'geojson') return 'json';
  if (mime.startsWith('text/') || TEXT_MIMES.has(mime) || TEXT_EXTENSIONS.has(ext)) return 'text';
  return 'none';
}

/** Kinds the browser can show natively in a new tab (the server allows them inline). */
export const OPENABLE_KINDS: ReadonlySet<PreviewKind> = new Set(['image', 'video', 'audio', 'pdf']);

/** Heuristic: NUL bytes (or mostly control characters) mean this isn't text. */
export function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 8192);
  if (sample.length === 0) return false;
  let control = 0;
  for (const b of sample) {
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32)) control++;
  }
  return control / sample.length > 0.1;
}

/**
 * Decodes a (possibly truncated) UTF-8 prefix. When truncated, the text is cut
 * at the last line break so no half-character or half-line is shown.
 */
export function decodeTextPreview(bytes: Uint8Array, truncated: boolean): string {
  let text = new TextDecoder('utf-8').decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM
  if (truncated) {
    const nl = text.lastIndexOf('\n');
    if (nl > 0) text = text.slice(0, nl);
  }
  return text;
}

/**
 * Minimal RFC 4180 parser (quoted fields, escaped quotes, CRLF, embedded
 * newlines). Stops after `maxRows` rows.
 */
export function parseDelimited(text: string, delimiter: string, maxRows = CSV_PREVIEW_ROWS): { rows: string[][]; complete: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(field);
    field = '';
    // Skip completely empty lines.
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      quoted = true;
    } else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
      if (rows.length >= maxRows) return { rows, complete: i + 1 >= text.length };
    } else field += c;
    i++;
  }
  if (field !== '' || row.length) endRow();
  return { rows, complete: true };
}

export function delimiterFor(name: string): string {
  return extension(name) === 'tsv' ? '\t' : ',';
}

/** Pretty-prints JSON; returns the input unchanged if it doesn't parse (e.g. truncated). */
export function formatJson(text: string): { text: string; formatted: boolean } {
  try {
    return { text: JSON.stringify(JSON.parse(text), null, 2), formatted: true };
  } catch {
    return { text, formatted: false };
  }
}
