import type { Category, ListParams } from '../../api/types';

export type Scope = 'folder' | 'all';
export type SizeFilter = '' | 'lt1m' | '1m-100m' | '100m-1g' | 'gt1g';
export type DateFilter = '' | 'today' | '7d' | '30d' | '365d';
export type TypeFilter = '' | 'folder' | Category;

export interface FilterState {
  text: string;
  scope: Scope;
  type: TypeFilter;
  size: SizeFilter;
  modified: DateFilter;
}

export const EMPTY_FILTERS: FilterState = { text: '', scope: 'folder', type: '', size: '', modified: '' };

const MB = 1024 * 1024;
const SIZE_RANGES: Record<Exclude<SizeFilter, ''>, [number | undefined, number | undefined]> = {
  lt1m: [undefined, MB - 1],
  '1m-100m': [MB, 100 * MB],
  '100m-1g': [100 * MB, 1024 * MB],
  gt1g: [1024 * MB + 1, undefined],
};

export const isFiltering = (f: FilterState) => !!(f.text.trim() || f.type || f.size || f.modified);

/**
 * What "this folder" and "all" mean where the browser is used, as list
 * params: e.g. the current folder and every space the user can access, or
 * the current folder and the whole of a public link.
 */
export interface SearchScope {
  here: ListParams;
  all: ListParams;
  /** Label of the "all" option, e.g. "All my spaces". */
  allLabel: string;
}

/** Converts UI filters into API query params. Any active filter searches the subtree (or everything, for scope "all"). */
export function filterParams(f: FilterState, scope: SearchScope): ListParams {
  if (!isFiltering(f)) return scope.here;
  const p: ListParams = {
    ...(f.scope === 'all' ? scope.all : scope.here),
    recursive: true,
    q: f.text.trim() || undefined,
  };
  if (f.type === 'folder') p.type = 'folder';
  else if (f.type) p.category = f.type;
  if (f.size) [p.minSize, p.maxSize] = SIZE_RANGES[f.size];
  if (f.modified) {
    const d = new Date();
    if (f.modified === 'today') d.setHours(0, 0, 0, 0);
    else d.setDate(d.getDate() - Number(f.modified.replace('d', '')));
    p.modifiedAfter = d.toISOString();
  }
  return p;
}

export function Filters({ value, onChange, allLabel }: { value: FilterState; onChange: (f: FilterState) => void; allLabel: string }) {
  const set = <K extends keyof FilterState>(k: K, v: FilterState[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="filters">
      <select aria-label="Search scope" value={value.scope} onChange={(e) => set('scope', e.target.value as Scope)}>
        <option value="folder">This folder &amp; subfolders</option>
        <option value="all">{allLabel}</option>
      </select>
      <select aria-label="Type" value={value.type} onChange={(e) => set('type', e.target.value as TypeFilter)}>
        <option value="">Any type</option>
        <option value="folder">Folders</option>
        <option value="document">Documents</option>
        <option value="image">Images</option>
        <option value="video">Videos</option>
        <option value="audio">Audio</option>
        <option value="archive">Archives</option>
        <option value="other">Other</option>
      </select>
      <select aria-label="Size" value={value.size} onChange={(e) => set('size', e.target.value as SizeFilter)}>
        <option value="">Any size</option>
        <option value="lt1m">Under 1 MB</option>
        <option value="1m-100m">1 – 100 MB</option>
        <option value="100m-1g">100 MB – 1 GB</option>
        <option value="gt1g">Over 1 GB</option>
      </select>
      <select aria-label="Modified" value={value.modified} onChange={(e) => set('modified', e.target.value as DateFilter)}>
        <option value="">Any time</option>
        <option value="today">Today</option>
        <option value="7d">Last 7 days</option>
        <option value="30d">Last 30 days</option>
        <option value="365d">Last year</option>
      </select>
      {isFiltering(value) && (
        <button className="btn btn-small" onClick={() => onChange({ ...EMPTY_FILTERS, scope: value.scope })}>
          Clear
        </button>
      )}
    </div>
  );
}
