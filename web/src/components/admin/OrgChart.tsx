import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { api } from '../../api/client';
import { errorMessage } from '../../api/errors';
import type { ChartSlice, Page, PersonSummary } from '../../api/types';
import { useDebounced } from '../../hooks/useDebounced';
import { flattenUnits, initials, unitPath, unitSubtree, type UnitIndex } from '../../lib/orgTree';
import { useCurrentUser } from '../auth/AuthProvider';
import { Icon } from '../Icon';
import { useToast } from '../Toasts';
import { pathLabel, plural, useUnits } from './orgShared';
import { PersonProfile } from './PersonProfile';

const ZOOM_STEPS = [0.3, 0.4, 0.5, 0.6, 0.75, 0.9, 1, 1.25];
/** Levels of reports loaded and shown below the top when the chart opens. */
const INITIAL_DEPTH = 2;
/** People loaded by one request (the server never returns more). */
const SLICE_LIMIT = 1000;
/** "Expand all" is offered only when the team shown has at most this many people. */
const EXPAND_ALL_LIMIT = 2000;

/** The loaded part of the reporting lines. Teams are loaded whole, as they are expanded. */
interface ChartData {
  people: Map<string, PersonSummary>;
  /** Direct reports (ids, by name) of the managers whose team has been loaded. */
  children: Map<string, string[]>;
  roots: string[];
  loose: Page<PersonSummary> | null;
  stats: ChartSlice['stats'];
}

/** Adds a slice to what is loaded. Every manager whose reports appear in a slice gets all of them. */
function merge(data: ChartData | null, slice: ChartSlice, replace = false): ChartData {
  const people = new Map(replace || !data ? [] : data.people);
  const children = new Map(replace || !data ? [] : data.children);
  for (const p of slice.nodes) people.set(p.id, p);
  const byManager = new Map<string, string[]>();
  for (const p of slice.nodes) {
    if (!p.managerId) continue;
    const list = byManager.get(p.managerId);
    if (list) list.push(p.id);
    else byManager.set(p.managerId, [p.id]);
  }
  for (const [managerId, ids] of byManager) {
    if (ids.length >= (people.get(managerId)?.directReports ?? Infinity)) children.set(managerId, ids);
  }
  return {
    people,
    children,
    roots: slice.loose ? slice.roots : (data?.roots ?? slice.roots),
    loose: slice.loose ?? data?.loose ?? null,
    stats: slice.stats,
  };
}

/** Shared by every card, so the recursive tree doesn't thread a dozen props. */
interface ChartContext {
  data: ChartData;
  units: UnitIndex;
  expanded: Set<string>;
  loadingIds: Set<string>;
  /** Units being highlighted (the chosen unit and everything below it), or null. */
  highlight: Set<string> | null;
  targetId: string | null;
  focusId: string | null;
  onToggle: (id: string) => void;
  onOpen: (p: PersonSummary) => void;
  onFocus: (id: string) => void;
}

/**
 * The reporting lines drawn as a top-down chart. Only what is on screen is
 * loaded: the top levels at first, then each team as it is expanded, so the
 * chart opens quickly however large the organization is. Search, focus on a
 * team, unit highlighting and zoom help find the way around.
 */
export function OrgChart() {
  const toast = useToast();
  const me = useCurrentUser();
  const canEdit = me.role === 'admin';
  const { index: units } = useUnits();
  const [data, setData] = useState<ChartData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loadingIds, setLoadingIds] = useState<Set<string>>(new Set());
  const [focusId, setFocusId] = useState<string | null>(null);
  const [highlightUnit, setHighlightUnit] = useState('');
  const [targetId, setTargetId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [dialog, setDialog] = useState<PersonSummary | null>(null);
  const [busy, setBusy] = useState(false);

  const viewport = useRef<HTMLDivElement>(null);
  const forest = useRef<HTMLDivElement>(null);
  const centred = useRef(false);

  /** Loads the opening view (optionally revealing someone), replacing what was loaded. */
  const loadInitial = useCallback(async (reveal?: string) => {
    try {
      const slice = await api.chart({ depth: INITIAL_DEPTH, limit: SLICE_LIMIT, reveal });
      const next = merge(null, slice, true);
      setData(next);
      // Show every manager whose team came with the slice.
      setExpanded(new Set([...next.children.keys()]));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Start with the top of the chart centred horizontally.
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !data || centred.current) return;
    centred.current = true;
    el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
  }, [data]);

  // Bring the person picked in search into view once their card is rendered.
  useEffect(() => {
    if (!targetId) return;
    const vp = viewport.current;
    const card = vp?.querySelector<HTMLElement>(`[data-person-id="${targetId}"]`);
    if (!vp || !card) return;
    // Scroll only the chart (scrollIntoView would also move the page and hide the toolbar).
    const c = card.getBoundingClientRect();
    const v = vp.getBoundingClientRect();
    vp.scrollBy({ left: c.left + c.width / 2 - (v.left + v.width / 2), top: c.top + c.height / 2 - (v.top + v.height / 2), behavior: 'smooth' });
    card.querySelector<HTMLButtonElement>('.oc-card-main')?.focus({ preventScroll: true });
  }, [targetId, data, expanded, focusId]);

  const highlight = useMemo(() => (units && highlightUnit ? unitSubtree(units, highlightUnit) : null), [units, highlightUnit]);

  if (error && !data) {
    return (
      <div className="empty error">
        <p>Could not load the org chart: {error}</p>
        <button className="btn" onClick={() => loadInitial()}>Try again</button>
      </div>
    );
  }
  if (!data || !units) return <div className="empty muted">Loading…</div>;

  const focus = focusId ? data.people.get(focusId) : undefined;
  const heads = focus ? [focus.id] : data.roots;
  /** Managers above someone, nearest first, as far as they are loaded. */
  const chainOf = (id: string) => {
    const chain: string[] = [];
    let cur = data.people.get(id)?.managerId;
    while (cur && !chain.includes(cur) && data.people.has(cur)) {
      chain.push(cur);
      cur = data.people.get(cur)!.managerId;
    }
    return chain;
  };

  /** Loads one manager's whole team (if not loaded yet). */
  const loadTeam = async (id: string, depth = 1): Promise<ChartData | null> => {
    setLoadingIds((s) => new Set([...s, id]));
    try {
      const slice = await api.chart({ rootId: id, depth, limit: 5000 });
      if (slice.truncated) toast('This team is too large to show in full here. Use search to find someone in it.', 'info');
      let merged: ChartData | null = null;
      setData((d) => (merged = merge(d, slice)));
      return merged;
    } catch (err) {
      toast(errorMessage(err), 'error');
      return null;
    } finally {
      setLoadingIds((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  };
  const toggle = async (id: string) => {
    if (expanded.has(id)) {
      const next = new Set(expanded);
      next.delete(id);
      setExpanded(next);
      return;
    }
    if (!data.children.has(id) && !(await loadTeam(id))) return;
    setExpanded((e) => new Set([...e, id]));
  };
  /** Loads and expands everything needed to show this person, then outlines them. */
  const reveal = async (personId: string) => {
    setBusy(true);
    try {
      const slice = await api.chart({ depth: 0, reveal: personId, limit: SLICE_LIMIT });
      const merged = merge(data, slice);
      setData(merged);
      const chain: string[] = [];
      let cur = merged.people.get(personId)?.managerId;
      while (cur && !chain.includes(cur)) {
        chain.push(cur);
        cur = merged.people.get(cur)?.managerId ?? null;
      }
      if (focus && personId !== focus.id && !chain.includes(focus.id)) setFocusId(null);
      setExpanded((e) => new Set([...e, ...chain]));
      setTargetId(personId);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  const focusOn = async (id: string) => {
    if (!data.children.has(id)) await loadTeam(id, INITIAL_DEPTH);
    setFocusId(id);
    setExpanded((e) => new Set([...e, id]));
    viewport.current?.scrollTo({ top: 0 });
    centred.current = false;
  };
  const chooseUnit = (unitId: string) => {
    setHighlightUnit(unitId);
    const leadId = unitId ? units.units.get(unitId)?.leadId : null;
    // Jump to the unit's lead; their team is where the unit's people usually are.
    if (leadId) void reveal(leadId);
  };
  // "Expand all" only for teams that fit on screen.
  const teamSize = focus ? focus.totalReports + 1 : data.stats.people;
  const canExpandAll = teamSize <= EXPAND_ALL_LIMIT;
  const expandAll = async () => {
    setBusy(true);
    try {
      const slice = await api.chart({ rootId: focus?.id, depth: 12, limit: EXPAND_ALL_LIMIT });
      const merged = merge(data, slice);
      setData(merged);
      setExpanded(new Set([...merged.children.keys()]));
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };
  const fit = () => {
    const vp = viewport.current;
    const content = forest.current;
    if (!vp || !content) return;
    const rect = content.getBoundingClientRect();
    const natural = { w: rect.width / zoom, h: rect.height / zoom };
    const pad = 48;
    const z = Math.min(1, (vp.clientWidth - pad) / natural.w, (vp.clientHeight - pad) / natural.h);
    setZoom(Math.max(ZOOM_STEPS[0]!, Math.round(z * 100) / 100));
    requestAnimationFrame(() => {
      vp.scrollLeft = (vp.scrollWidth - vp.clientWidth) / 2;
      vp.scrollTop = 0;
    });
  };
  const stepZoom = (dir: 1 | -1) => {
    const next = dir > 0 ? ZOOM_STEPS.find((z) => z > zoom + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < zoom - 0.001);
    if (next) setZoom(next);
  };

  const ctx: ChartContext = {
    data,
    units,
    expanded,
    loadingIds,
    highlight,
    targetId,
    focusId: focus?.id ?? null,
    onToggle: (id) => void toggle(id),
    onOpen: setDialog,
    onFocus: (id) => void focusOn(id),
  };

  return (
    <div className="content admin admin-wide oc-page">
      <header className="admin-header">
        <div>
          <h1>Org chart</h1>
          <p className="muted">
            Reporting lines · {plural(data.stats.people, 'person', 'people')} · {plural(data.stats.managers, 'manager')}
          </p>
        </div>
      </header>

      <div className="oc-toolbar" role="toolbar" aria-label="Org chart controls">
        <PersonSearch units={units} onPick={(p) => void reveal(p.id)} />
        <label className="oc-control">
          <span className="muted">Highlight unit</span>
          <select value={highlightUnit} onChange={(e) => chooseUnit(e.target.value)} aria-label="Highlight unit">
            <option value="">— None —</option>
            {flattenUnits(units).map(({ unit }) => (
              <option key={unit.id} value={unit.id}>{pathLabel(units, unit.id)}</option>
            ))}
          </select>
        </label>
        <div className="oc-group">
          <button
            className="btn btn-small"
            disabled={!canExpandAll || busy}
            title={
              canExpandAll
                ? undefined
                : `Too many people to show at once (${teamSize.toLocaleString()}). Focus on a team, or expand managers one at a time.`
            }
            onClick={expandAll}
          >
            Expand all
          </button>
          <button className="btn btn-small" onClick={() => setExpanded(new Set(focus ? [focus.id] : []))}>Collapse all</button>
        </div>
        <div className="oc-group oc-zoom" aria-label="Zoom">
          <button className="icon-btn" aria-label="Zoom out" title="Zoom out" disabled={zoom <= ZOOM_STEPS[0]!} onClick={() => stepZoom(-1)}>
            <Icon name="minus" />
          </button>
          <button className="btn btn-small oc-zoom-level" title="Reset to 100%" onClick={() => setZoom(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button className="icon-btn" aria-label="Zoom in" title="Zoom in" disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!} onClick={() => stepZoom(1)}>
            <Icon name="plus" />
          </button>
          <button className="btn btn-small" onClick={fit} title="Fit the chart in the window">Fit</button>
        </div>
      </div>

      {focus && (
        <nav className="org-path oc-focus" aria-label="Focused team">
          <button className="crumb" onClick={() => setFocusId(null)}>
            <Icon name="building" /> Whole organization
          </button>
          {chainOf(focus.id)
            .reverse()
            .map((id) => (
              <span key={id}>
                <span className="crumb-sep">›</span>
                <button className="crumb" onClick={() => void focusOn(id)}>{data.people.get(id)!.name}</button>
              </span>
            ))}
          <span className="crumb-sep">›</span>
          <span className="crumb current">{focus.name}’s team</span>
        </nav>
      )}

      <PanViewport ref={viewport}>
        <div className="oc-canvas" style={{ zoom }}>
          <div className="oc-forest" ref={forest} role="tree" aria-label="Reporting lines" aria-busy={busy}>
            {heads.length === 0 ? (
              <p className="muted oc-empty">
                No reporting lines yet.{canEdit && ' Give people a manager in the Structure tab, or from a person’s profile.'}
              </p>
            ) : (
              heads.map((id) => (
                <ul className="oc-tree" key={id}>
                  <ChartNode id={id} ctx={ctx} />
                </ul>
              ))
            )}
          </div>
        </div>
      </PanViewport>

      {!focus && data.loose && data.loose.total > 0 && (
        <section className="oc-loose" aria-labelledby="oc-loose-title">
          <h2 id="oc-loose-title">
            No manager and no reports <span className="muted">({data.loose.total.toLocaleString()})</span>
          </h2>
          <div className="oc-loose-list">
            {data.loose.items.map((p) => (
              <PersonCard key={p.id} person={p} ctx={ctx} />
            ))}
          </div>
          {data.loose.total > data.loose.items.length && (
            <p className="muted oc-loose-more">
              Showing {data.loose.items.length} of {data.loose.total.toLocaleString()}. Find the others with search, or under “All
              people” in the Structure tab.
            </p>
          )}
        </section>
      )}

      {dialog && (
        <PersonProfile
          units={units}
          personId={dialog.id}
          canEdit={canEdit}
          onClose={() => setDialog(null)}
          onSaved={(p) => {
            toast(`Saved ${p.name}`, 'success');
            // Reporting lines may have changed: reload, showing the person where they are now.
            void loadInitial(p.id).then(() => setTargetId(p.id));
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- tree

function ChartNode({ id, ctx }: { id: string; ctx: ChartContext }) {
  const person = ctx.data.people.get(id);
  if (!person) return null;
  const reports = ctx.data.children.get(id);
  const open = !!reports && ctx.expanded.has(id);
  // A team of individual contributors is stacked in a column instead of a wide row.
  const stacked = open && reports.length > 1 && reports.every((r) => !ctx.data.people.get(r)?.directReports);
  return (
    <li className="oc-node" role="treeitem" aria-expanded={person.directReports ? open : undefined} aria-label={person.name}>
      <PersonCard person={person} ctx={ctx} />
      {open && (
        <ul role="group" className={`oc-children ${stacked ? 'oc-stack' : ''}`}>
          {reports.map((r) => (
            <ChartNode key={r} id={r} ctx={ctx} />
          ))}
        </ul>
      )}
    </li>
  );
}

function PersonCard({ person, ctx }: { person: PersonSummary; ctx: ChartContext }) {
  const direct = person.directReports;
  const total = person.totalReports;
  const open = direct > 0 && ctx.expanded.has(person.id) && ctx.data.children.has(person.id);
  const loading = ctx.loadingIds.has(person.id);
  const unit = person.unitId ? ctx.units.units.get(person.unitId) : undefined;
  const unitFull = unit ? unitPath(ctx.units, unit.id).map((u) => u.name).join(' › ') : '';
  const emphasized = !!ctx.highlight && !!person.unitId && ctx.highlight.has(person.unitId);
  const dimmed = !!ctx.highlight && !emphasized;
  const classes = ['oc-card', emphasized && 'emph', dimmed && 'dim', ctx.targetId === person.id && 'target'].filter(Boolean).join(' ');
  const summary = [
    person.name,
    person.title,
    unitFull || 'Not in a unit',
    direct ? `${plural(direct, 'direct report')}, ${total.toLocaleString()} in total` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className={classes} data-person-id={person.id}>
      <button className="oc-card-main" onClick={() => ctx.onOpen(person)} title={summary} aria-label={summary}>
        <span className="avatar small" aria-hidden="true">{initials(person.name)}</span>
        <span className="oc-card-text">
          <span className="oc-name">{person.name}</span>
          <span className="oc-title">{person.title ?? 'No title'}</span>
          <span className="oc-unit">{unit?.name ?? 'Not in a unit'}</span>
        </span>
      </button>
      {direct > 0 && (
        <div className="oc-card-foot">
          <button className={`oc-toggle ${open ? 'open' : ''}`} aria-expanded={open} disabled={loading} onClick={() => ctx.onToggle(person.id)}>
            {loading ? 'Loading…' : `${open ? 'Hide' : 'Show'} ${plural(direct, 'report')}`}
            {!open && !loading && total > direct && <span className="muted"> · {total.toLocaleString()} total</span>}
            {!loading && <Icon name="chevron" size={12} />}
          </button>
          {ctx.focusId !== person.id && (
            <button
              className="icon-btn oc-focus-btn"
              title={`Show only ${person.name}’s team`}
              aria-label={`Show only ${person.name}’s team`}
              onClick={() => ctx.onFocus(person.id)}
            >
              <Icon name="focus" size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- viewport & search

/** A scrollable area that can also be panned by dragging its background. */
function PanViewport({ ref, children }: { ref: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const drag = useRef<{ x: number; y: number; left: number; top: number; id: number } | null>(null);
  const [panning, setPanning] = useState(false);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button, a, input, select, .oc-card')) return;
    const el = ref.current!;
    drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, id: e.pointerId };
    el.setPointerCapture(e.pointerId);
    setPanning(true);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const el = ref.current!;
    el.scrollLeft = d.left - (e.clientX - d.x);
    el.scrollTop = d.top - (e.clientY - d.y);
  };
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setPanning(false);
  };
  return (
    <div
      ref={ref}
      className={`oc-viewport ${panning ? 'panning' : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
    >
      {children}
    </div>
  );
}

/** Find anyone in the organization (searched on the server); picking one reveals them in the chart. */
function PersonSearch({ units, onPick }: { units: UnitIndex; onPick: (p: PersonSummary) => void }) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 200);
  const [matches, setMatches] = useState<PersonSummary[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  useEffect(() => {
    if (!q) {
      setMatches([]);
      return;
    }
    const ctl = new AbortController();
    api
      .people({ q, limit: 8 }, ctl.signal)
      .then((page) => {
        setMatches(page.items);
        setActive(0);
      })
      .catch(() => {
        /* aborted or failed: keep the previous matches */
      });
    return () => ctl.abort();
  }, [q]);
  const choose = (p: PersonSummary) => {
    onPick(p);
    setQuery('');
    setOpen(false);
  };
  return (
    <div className="oc-search">
      <Icon name="search" className="oc-search-icon" />
      <input
        type="search"
        className="org-filter"
        placeholder="Find a person"
        role="combobox"
        aria-label="Find a person"
        aria-expanded={open && matches.length > 0}
        aria-controls={listId}
        aria-activedescendant={open && matches[active] ? `${listId}-${matches[active]!.id}` : undefined}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, matches.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter' && matches[active]) choose(matches[active]!);
          else if (e.key === 'Escape') setOpen(false);
          else return;
          e.preventDefault();
        }}
      />
      {open && q && (
        <ul className="oc-search-results" id={listId} role="listbox">
          {matches.length === 0 && <li className="muted oc-search-none">Nobody matches</li>}
          {matches.map((p, i) => (
            <li
              key={p.id}
              id={`${listId}-${p.id}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'active' : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(p);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <span>{p.name}</span>
              <span className="muted">{[p.title, pathLabel(units, p.unitId)].filter(Boolean).join(' · ')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
