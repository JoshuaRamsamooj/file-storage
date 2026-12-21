import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import { errorMessage } from '../../api/errors';
import type { Page, PersonSummary, UnitTree } from '../../api/types';
import { useDebounced } from '../../hooks/useDebounced';
import { flattenUnits, indexUnits, unitPath, type UnitIndex } from '../../lib/orgTree';
import { Icon } from '../Icon';

/** Shared pieces of the organization screens (Structure, Org chart, person profile, Members). */

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const pathLabel = (index: UnitIndex, unitId: string | null) =>
  unitId && index.units.has(unitId) ? unitPath(index, unitId).map((u) => u.name).join(' › ') : '';

// ---------------------------------------------------------------- data hooks

/** The unit tree (with counts); `reload()` fetches it again after a change. */
export function useUnits() {
  const [tree, setTree] = useState<UnitTree | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    const ctl = new AbortController();
    api
      .units(ctl.signal)
      .then((t) => {
        setTree(t);
        setError(null);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setError(errorMessage(err));
      });
    return () => ctl.abort();
  }, [version]);
  const index = useMemo(() => (tree ? indexUnits(tree.items) : null), [tree]);
  return { tree, index, error, reload };
}

/**
 * A server-paged list: loads the first page whenever `key` changes (or on
 * reload), and appends further pages with loadMore(). Responses for an
 * outdated key are dropped.
 */
export function usePagedList<T>(key: string, fetchPage: (offset: number, signal: AbortSignal) => Promise<Page<T>>) {
  const [state, setState] = useState<{ key: string; items: T[]; total: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const current = useRef(key);
  current.current = key;

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    fetchRef
      .current(0, ctl.signal)
      .then((page) => {
        setState({ key, items: page.items, total: page.total });
        setError(null);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setError(errorMessage(err));
      })
      .finally(() => {
        if (!ctl.signal.aborted) setLoading(false);
      });
    return () => ctl.abort();
  }, [key, version]);

  const loadMore = useCallback(() => {
    if (!state || state.key !== current.current) return;
    setLoading(true);
    const ctl = new AbortController();
    fetchRef
      .current(state.items.length, ctl.signal)
      .then((page) => {
        setState((s) => (s && s.key === state.key ? { ...s, items: [...s.items, ...page.items], total: page.total } : s));
      })
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setLoading(false));
  }, [state]);

  const fresh = state && state.key === key ? state : null;
  return {
    items: fresh?.items ?? null,
    total: fresh?.total ?? 0,
    loading,
    error,
    loadMore,
    reload: useCallback(() => setVersion((v) => v + 1), []),
  };
}

// ---------------------------------------------------------------- pickers

/** A unit picker; options are full paths in tree order, so same-named units stay distinct. */
export function UnitSelect({
  index,
  value,
  onChange,
  noneLabel,
  exclude,
  label,
}: {
  index: UnitIndex;
  value: string;
  onChange: (id: string) => void;
  noneLabel: string;
  exclude?: ReadonlySet<string>;
  label: string;
}) {
  const options = useMemo(() => flattenUnits(index, exclude), [index, exclude]);
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{noneLabel}</option>
        {options.map(({ unit }) => (
          <option key={unit.id} value={unit.id}>
            {pathLabel(index, unit.id)}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Who is currently chosen in a PersonPicker. */
export interface PersonChoice {
  id: string;
  name: string;
  title?: string | null;
}

/**
 * Type-to-search person picker, backed by the server, so it works the same
 * for 50 people or 70,000. With `forManagerOf`, people who can't be the
 * manager of those people (it would create a loop) are shown but disabled.
 */
export function PersonPicker({
  label,
  value,
  onChange,
  noneLabel,
  units,
  forManagerOf,
  hint,
  autoFocus,
}: {
  label: string;
  value: PersonChoice | null;
  onChange: (p: PersonChoice | null) => void;
  /** Shown when nobody is chosen, e.g. "No manager". */
  noneLabel: string;
  /** For showing each result's unit. */
  units?: UnitIndex;
  forManagerOf?: string[];
  hint?: string;
  autoFocus?: boolean;
}) {
  const [editing, setEditing] = useState(!value);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PersonSummary[] | null>(null);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const debounced = useDebounced(query.trim(), 200);
  const subjects = forManagerOf && forManagerOf.length <= 50 ? forManagerOf : undefined;
  const subjectsKey = subjects?.join(',');

  useEffect(() => {
    if (!debounced) {
      setResults(null);
      return;
    }
    const ctl = new AbortController();
    api
      .people({ q: debounced, limit: 8, forManagerOf: subjectsKey ? subjectsKey.split(',') : undefined }, ctl.signal)
      .then((page) => {
        setResults(page.items);
        setActive(Math.max(0, page.items.findIndex((p) => p.canManage !== false)));
      })
      .catch(() => {
        /* aborted or failed: keep the previous results */
      });
    return () => ctl.abort();
  }, [debounced, subjectsKey]);

  const choose = (p: PersonSummary) => {
    if (p.canManage === false) return;
    onChange({ id: p.id, name: p.name, title: p.title });
    setQuery('');
    setResults(null);
    setEditing(false);
    setOpen(false);
  };
  const startEditing = () => {
    setEditing(true);
    setTimeout(() => input.current?.focus(), 0);
  };

  return (
    <div className="field picker">
      <span id={`${listId}-label`}>{label}</span>
      {!editing && value ? (
        <div className="picker-value">
          <span className="picker-value-text">
            <span>{value.name}</span>
            {value.title && <span className="muted"> · {value.title}</span>}
          </span>
          <button type="button" className="btn btn-small" onClick={startEditing}>Change</button>
          <button type="button" className="icon-btn" aria-label={`Clear: ${noneLabel}`} title={noneLabel} onClick={() => onChange(null)}>
            <Icon name="close" />
          </button>
        </div>
      ) : (
        <div className="picker-input">
          <Icon name="search" className="picker-icon" />
          <input
            ref={input}
            role="combobox"
            aria-labelledby={`${listId}-label`}
            aria-expanded={open && !!results?.length}
            aria-controls={listId}
            aria-activedescendant={open && results?.[active] ? `${listId}-${results[active]!.id}` : undefined}
            autoFocus={autoFocus}
            value={query}
            placeholder={value ? `Search to replace ${value.name}` : `${noneLabel} — type a name, email or title`}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() =>
              setTimeout(() => {
                setOpen(false);
                if (value && !query) setEditing(false);
              }, 150)
            }
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, (results?.length ?? 1) - 1));
              else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
              else if (e.key === 'Enter' && results?.[active]) choose(results[active]!);
              else if (e.key === 'Escape' && open) setOpen(false);
              else return;
              e.preventDefault();
              e.stopPropagation();
            }}
          />
          {open && debounced && results && (
            <ul className="picker-results" id={listId} role="listbox">
              {results.length === 0 && <li className="muted picker-none">Nobody matches</li>}
              {results.map((p, i) => (
                <li
                  key={p.id}
                  id={`${listId}-${p.id}`}
                  role="option"
                  aria-selected={i === active}
                  aria-disabled={p.canManage === false}
                  className={`${i === active ? 'active' : ''} ${p.canManage === false ? 'disabled' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose(p);
                  }}
                  onMouseEnter={() => setActive(i)}
                >
                  <span>
                    {p.name} <span className="muted">· {p.email}</span>
                  </span>
                  <span className="muted">
                    {p.canManage === false
                      ? 'Reports to them, so can’t be their manager'
                      : [p.title, units ? pathLabel(units, p.unitId) : ''].filter(Boolean).join(' · ') || 'No title'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {hint && <small className="muted">{hint}</small>}
    </div>
  );
}
