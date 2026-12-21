import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { errorMessage } from '../../api/errors';
import type { PersonDetail, PersonSummary, PositionInput } from '../../api/types';
import { initials, type UnitIndex } from '../../lib/orgTree';
import { Icon } from '../Icon';
import { Modal } from '../Modal';
import { pathLabel, PersonPicker, plural, UnitSelect, type PersonChoice } from './orgShared';

const MAX_TITLE = 100;
/** Direct reports shown at first; the rest are revealed (and paged from the server) on request. */
const REPORTS_SHOWN = 24;
const REPORTS_PAGE = 100;

/**
 * A person's profile: their direct manager (and, on request, everyone above),
 * who they are, and who reports to them. Every person shown is clickable and
 * opens their own profile in place, with Back to retrace the steps. Admins
 * can switch to an edit form for title, unit and manager. Each profile is
 * fetched on its own, so this works the same at any organization size.
 */
export function PersonProfile({
  units,
  personId,
  canEdit,
  startInEdit = false,
  onClose,
  onSaved,
}: {
  units: UnitIndex;
  personId: string;
  canEdit: boolean;
  /** Open straight into the edit form (e.g. from an "Edit" button). */
  startInEdit?: boolean;
  onClose: () => void;
  onSaved: (p: PersonSummary) => void;
}) {
  /** Profiles visited in this dialog; the last one is shown. */
  const [history, setHistory] = useState([personId]);
  const [editing, setEditing] = useState(startInEdit && canEdit);
  const [detail, setDetail] = useState<{ id: string; data: PersonDetail } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const currentId = history[history.length - 1]!;
  /** Names of visited profiles, for the Back button. */
  const [names, setNames] = useState<Record<string, string>>({});

  useEffect(() => {
    const ctl = new AbortController();
    setError(null);
    api
      .person(currentId, ctl.signal)
      .then((data) => {
        setDetail({ id: currentId, data });
        setNames((n) => ({ ...n, [currentId]: data.person.name }));
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setError(errorMessage(err));
      });
    return () => ctl.abort();
  }, [currentId, version]);

  const open = (p: PersonSummary) => {
    if (p.id === currentId) return;
    setNames((n) => ({ ...n, [p.id]: p.name }));
    setHistory([...history, p.id]);
    setEditing(false);
  };
  const back = () => {
    setHistory(history.slice(0, -1));
    setEditing(false);
  };
  const previousId = history.length > 1 ? history[history.length - 2]! : null;
  const backButton = previousId && (
    <button className="btn pf-back" onClick={back}>
      <Icon name="left" /> Back to {names[previousId] ?? 'previous'}
    </button>
  );
  const current = detail?.id === currentId ? detail.data : null;

  if (error) {
    return (
      <Modal title="Could not load this person" onClose={onClose} footer={<>{backButton}<button className="btn" onClick={onClose}>Close</button></>}>
        <p className="muted">{error}</p>
      </Modal>
    );
  }
  if (!current) {
    return (
      <Modal title={names[currentId] ?? 'Loading…'} onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
        <p className="muted pf-loading">Loading…</p>
      </Modal>
    );
  }

  if (editing) {
    return (
      <EditPosition
        key={current.person.id}
        units={units}
        detail={current}
        onCancel={() => setEditing(false)}
        onClose={onClose}
        onSaved={(p) => {
          onSaved(p);
          setVersion((v) => v + 1);
          setEditing(false);
        }}
      />
    );
  }

  return (
    <Modal
      title={current.person.name}
      onClose={onClose}
      footer={
        <>
          {backButton}
          <button className="btn" onClick={onClose}>Close</button>
        </>
      }
    >
      <ProfileView key={current.person.id} units={units} detail={current} canEdit={canEdit} onOpen={open} onEdit={() => setEditing(true)} />
    </Modal>
  );
}

function ProfileView({
  units,
  detail,
  canEdit,
  onOpen,
  onEdit,
}: {
  units: UnitIndex;
  detail: PersonDetail;
  canEdit: boolean;
  onOpen: (p: PersonSummary) => void;
  onEdit: () => void;
}) {
  const { person } = detail;
  const [showFullChain, setShowFullChain] = useState(false);
  const [showAllReports, setShowAllReports] = useState(false);
  const [moreReports, setMoreReports] = useState<PersonSummary[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  // Top of the organization first, ending with the direct manager. Only the
  // direct manager is shown until the rest of the line is asked for.
  const chain = [...detail.managers].reverse();
  const above = chain.slice(0, -1);
  const chainShown = showFullChain ? chain : chain.slice(-1);
  const loaded = [...detail.directReports, ...moreReports];
  const reportsShown = showAllReports ? loaded : loaded.slice(0, REPORTS_SHOWN);
  const remaining = person.directReports - reportsShown.length;
  const unitLabel = pathLabel(units, person.unitId);

  /** Reveals the reports already loaded, then fetches the next page each time. */
  const showMore = async () => {
    const revealOnly = !showAllReports && loaded.length > REPORTS_SHOWN;
    setShowAllReports(true);
    if (revealOnly || loaded.length >= person.directReports) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await api.people({ managerId: person.id, limit: REPORTS_PAGE, offset: loaded.length });
      setMoreReports((m) => [...m, ...page.items]);
    } catch (err) {
      setMoreError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <div className="pf">
      <section aria-label="Reports to">
        <h3 className="pf-heading">Reports to</h3>
        {chain.length === 0 ? (
          <p className="muted pf-none">{person.directReports ? 'Nobody: top of the organization' : 'No manager'}</p>
        ) : (
          <ol className="pf-chain">
            {above.length > 0 && (
              <li>
                <button
                  className="pf-fold"
                  aria-expanded={showFullChain}
                  title={showFullChain ? undefined : above.map((m) => m.name).reverse().join(' → ')}
                  onClick={() => setShowFullChain(!showFullChain)}
                >
                  <Icon name="chevron" size={12} className={showFullChain ? 'pf-fold-open' : 'pf-fold-closed'} />
                  {showFullChain ? 'Show only the direct manager' : `${plural(above.length, 'more manager')} above`}
                </button>
              </li>
            )}
            {chainShown.map((m) => (
              <li key={m.id}>
                <MiniCard units={units} person={m} onOpen={onOpen} />
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="pf-self" aria-label={`About ${person.name}`}>
        <span className="avatar pf-avatar" aria-hidden="true">{initials(person.name)}</span>
        <div className="pf-self-main">
          <div className="pf-self-head">
            <div>
              <div className="pf-title">{person.title ?? <span className="muted">No title</span>}</div>
              <div className="muted">{unitLabel || 'Not in a unit'}</div>
            </div>
            {canEdit && (
              <button className="btn btn-small" onClick={onEdit}>
                <Icon name="edit" /> Edit
              </button>
            )}
          </div>
          <dl className="pf-facts">
            <dt>Email</dt>
            <dd>
              <a href={`mailto:${person.email}`}>{person.email}</a>
            </dd>
            {detail.leads.length > 0 && (
              <>
                <dt>Leads</dt>
                <dd>{detail.leads.map((u) => pathLabel(units, u.id) || u.name).join(', ')}</dd>
              </>
            )}
            <dt>Team</dt>
            <dd>
              {person.directReports
                ? `${plural(person.directReports, 'direct report')}${person.totalReports > person.directReports ? ` · ${person.totalReports.toLocaleString()} in total` : ''}`
                : 'No reports'}
            </dd>
          </dl>
        </div>
      </section>

      {person.directReports > 0 && (
        <section aria-label="Direct reports">
          <h3 className="pf-heading">Direct reports ({person.directReports.toLocaleString()})</h3>
          <ul className="pf-reports">
            {reportsShown.map((r) => (
              <li key={r.id}>
                <MiniCard units={units} person={r} onOpen={onOpen} />
              </li>
            ))}
          </ul>
          {remaining > 0 && (
            <button className="btn btn-small pf-more" disabled={loadingMore} onClick={showMore}>
              {loadingMore
                ? 'Loading…'
                : remaining <= loaded.length - reportsShown.length || remaining <= REPORTS_PAGE
                  ? `Show the other ${remaining.toLocaleString()}`
                  : `Show more (${remaining.toLocaleString()} more)`}
            </button>
          )}
          {moreError && <p className="form-error">{moreError}</p>}
        </section>
      )}
    </div>
  );
}

/** A compact, clickable person card that opens their profile. */
function MiniCard({ units, person, onOpen }: { units: UnitIndex; person: PersonSummary; onOpen: (p: PersonSummary) => void }) {
  const unit = person.unitId ? units.units.get(person.unitId)?.name : undefined;
  return (
    <button className="pf-card" onClick={() => onOpen(person)} title={`Open ${person.name}’s profile`}>
      <span className="avatar small" aria-hidden="true">{initials(person.name)}</span>
      <span className="pf-card-text">
        <span className="pf-card-name">{person.name}</span>
        <span className="pf-card-sub">{person.title ?? 'No title'}</span>
        <span className="pf-card-sub muted">
          {[unit, person.directReports ? plural(person.directReports, 'report') : null].filter(Boolean).join(' · ') || 'Not in a unit'}
        </span>
      </span>
      <Icon name="right" size={14} className="pf-card-go" />
    </button>
  );
}

function EditPosition({
  units,
  detail,
  onCancel,
  onClose,
  onSaved,
}: {
  units: UnitIndex;
  detail: PersonDetail;
  onCancel: () => void;
  onClose: () => void;
  onSaved: (p: PersonSummary) => void;
}) {
  const { person } = detail;
  const currentManager = detail.managers[0];
  const [title, setTitle] = useState(person.title ?? '');
  const [unitId, setUnitId] = useState(person.unitId ?? '');
  const [manager, setManager] = useState<PersonChoice | null>(
    currentManager ? { id: currentManager.id, name: currentManager.name, title: currentManager.title } : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = `edit-${person.id}`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const changes: PositionInput = {};
    if ((title.trim() || null) !== person.title) changes.title = title.trim() || null;
    if ((unitId || null) !== person.unitId) changes.unitId = unitId || null;
    if ((manager?.id ?? null) !== person.managerId) changes.managerId = manager?.id ?? null;
    if (!Object.keys(changes).length) return onCancel();
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.updatePosition(person.id, changes));
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Edit ${person.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={busy}>Save</button>
        </>
      }
    >
      <form id={formId} className="org-form pf-edit" onSubmit={submit} noValidate>
        <label className="field">
          <span>Job title</span>
          <input value={title} maxLength={MAX_TITLE} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Senior Engineer" />
        </label>
        <UnitSelect index={units} label="Unit" value={unitId} onChange={setUnitId} noneLabel="— Not in a unit —" />
        <PersonPicker
          label="Manager"
          value={manager}
          onChange={setManager}
          noneLabel="No manager"
          units={units}
          forManagerOf={[person.id]}
          hint={person.directReports ? 'People who report to them, directly or indirectly, can’t be chosen.' : undefined}
        />
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
