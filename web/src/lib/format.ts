const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 ? v : v.toFixed(v < 10 ? 1 : 0)} ${UNITS[u]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.round((seconds % 3600) / 60)}m`;
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const formatDate = (iso: string) => dateFmt.format(new Date(iso));

export function typeLabel(mime: string | null, type: 'file' | 'folder'): string {
  if (type === 'folder') return 'Folder';
  if (!mime || mime === 'application/octet-stream') return 'File';
  const sub = mime.split('/')[1] ?? mime;
  const pretty: Record<string, string> = {
    pdf: 'PDF',
    'vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
    'vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
    'vnd.openxmlformats-officedocument.presentationml.presentation': 'PowerPoint',
    msword: 'Word',
    'vnd.ms-excel': 'Excel',
    'vnd.ms-powerpoint': 'PowerPoint',
    plain: 'Text',
    zip: 'ZIP',
    gzip: 'GZip',
    'x-tar': 'TAR',
  };
  return pretty[sub] ?? sub.replace(/^(x-|vnd\.)/, '').toUpperCase().slice(0, 12);
}
