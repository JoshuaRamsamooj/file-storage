import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { api } from '../../api/client';
import { errorMessage } from '../../api/errors';
import type { PersonSummary, UnitDetail, UnitInput, UnitNode } from '../../api/types';
import { useDebounced } from '../../hooks/useDebounced';
import { matchingUnits, unitPath, unitSubtree, type UnitIndex } from '../../lib/orgTree';
import { useCurrentUser } from '../auth/AuthProvider';
import { Icon } from '../Icon';
import { ConfirmDialog, Modal } from '../Modal';
import { useToast } from '../Toasts';
import { pathLabel, PersonPicker, plural, UnitSelect, usePagedList, useUnits, type PersonChoice } from './orgShared';
import { PersonProfile } from './PersonProfile';

type Selection = { kind: 'all' } | { kind: 'unassigned' } | { kind: 'unit'; id: string };

type Dialog =
  /** Create (unit = null, under parentId) or edit a unit. */
  | { kind: 'unit'; unit: UnitDetail | null; parentId: string | null }
  | { kind: 'delete-unit'; unit: UnitNode }
  /** A person's profile; `edit` opens it straight into the edit form. */
  | { kind: 'person'; id: string; edit?: boolean }
  | { kind: 'assign'; field: 'unit' | 'manager'; ids: string[] }
  | { kind: 'add-people'; unit: UnitNode }
  | null;

/** People fetched per page. */
const PAGE = 100;
const MAX_UNIT_NAME = 100;
const MAX_DESCRIPTION = 500;

/**
 * Organization structure: a tree of units (divisions, departments, teams)
 * and each member's unit, manager and job title. The unit tree is loaded in
 * full (it is small); people are always searched and paged on the server, so
 * the screen behaves the same for 50 people or 70,000. Admins edit; the
 * server enforces every rule (no loops, depth limit, unique names).
 */
export function OrgStructure() {
  const toast = useToast();
  const me = useCurrentUser();
  const canEdit = me.role === 'admin';
  const { tree, index, error, reload: reloadUnits } = useUnits();
  const [selection, setSelection] = useState<Selection>({ kind: 'all' });
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  const [unitQuery, setUnitQuery] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  /** Bumped after every change so lists and details refetch. */
  const [version, setVersion] = useState(0);
  const changed = () => {
    reloadUnits();
    setVersion((v) => v + 1);
  };

  const visible = useMemo(() => (index ? matchingUnits(index, unitQuery) : null), [index, unitQuery]);

  // Top-level units start expanded so the second level is visible.
  useEffect(() => {
    if (index && expanded === null) setExpanded(new Set((index.childrenOf.get(null) ?? []).map((u) => u.id)));
  }, [index, expanded]);

  if (error && !tree) {
    return (
      <div className="empty error">
        <p>Could not load the organization structure: {error}</p>
        <button className="btn" onClick={reloadUnits}>Try again</button>
      </div>
    );
  }
  if (!index || !tree) return <div className="empty muted">Loading…</div>;

  // The selected unit may have been deleted (here or by another admin).
  const sel: Selection = selection.kind === 'unit' && !index.units.has(selection.id) ? { kind: 'all' } : selection;
  const selectedUnit = sel.kind === 'unit' ? index.units.get(sel.id)! : null;
  const open = expanded ?? new Set<string>();

  const selectUnit = (id: string) => {
    setSelection({ kind: 'unit', id });
    const ancestors = unitPath(index, id).slice(0, -1).map((u) => u.id);
    if (ancestors.some((a) => !open.has(a))) setExpanded(new Set([...open, ...ancestors]));
  };
  const toggle = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setExpanded(next);
  };
  const openPerson = (id: string, edit = false) => setDialog({ kind: 'person', id, edit });
  const assign = (field: 'unit' | 'manager', ids: string[]) => setDialog({ kind: 'assign', field, ids });

  return (
    <div className="content admin admin-wide">
      <header className="admin-header">
        <div>
          <h1>Organization structure</h1>
          <p className="muted">
            {plural(index.units.size, 'unit')} · {plural(tree.stats.people, 'person', 'people')} ·{' '}
            {plural(tree.stats.unassigned, 'person', 'people')} not in a unit
          </p>
        </div>
      </header>

      <div className="org-layout">
        <aside className="org-tree-pane" aria-label="Units">
          <div className="org-tree-toolbar">
            <input
              type="search"
              className="org-filter"
              placeholder="Filter units"
              aria-label="Filter units"
              value={unitQuery}
              onChange={(e) => setUnitQuery(e.target.value)}
            />
            {canEdit && (
              <button className="btn btn-small" onClick={() => setDialog({ kind: 'unit', unit: null, parentId: null })}>
                <Icon name="plus" /> Unit
              </button>
            )}
          </div>
          <ul className="tree org-tree" role="tree" aria-label="Organization units">
            <SpecialRow
              label="All people"
              icon="users"
              count={tree.stats.people}
              selected={sel.kind === 'all'}
              onSelect={() => setSelection({ kind: 'all' })}
            />
            <SpecialRow
              label="Not in a unit"
              icon="user"
              count={tree.stats.unassigned}
              selected={sel.kind === 'unassigned'}
              onSelect={() => setSelection({ kind: 'unassigned' })}
            />
            {(index.childrenOf.get(null) ?? [])
              .filter((u) => !visible || visible.has(u.id))
              .map((u) => (
                <UnitNodeRow
                  key={u.id}
                  unit={u}
                  depth={0}
                  index={index}
                  visible={visible}
                  expanded={open}
                  selectedId={selectedUnit?.id ?? null}
                  onToggle={toggle}
                  onSelect={selectUnit}
                />
              ))}
          </ul>
          {index.units.size === 0 && (
            <p className="muted org-tree-note">
              No units yet.
              {canEdit && ' Start with the top level (for example divisions or departments), then add sub-units and place people in them.'}
            </p>
          )}
          {visible && visible.size === 0 && index.units.size > 0 && <p className="muted org-tree-note">No units match.</p>}
        </aside>

        <section className="org-detail" aria-label={selectedUnit ? selectedUnit.name : 'People'}>
          {selectedUnit ? (
            <>
              <UnitHeader
                key={selectedUnit.id}
                unit={selectedUnit}
                index={index}
                version={version}
                canEdit={canEdit}
                onSelectUnit={selectUnit}
                onOpenPerson={(id) => openPerson(id)}
                onEdit={(detail) => setDialog({ kind: 'unit', unit: detail, parentId: detail.parentId })}
                onAddSubunit={() => setDialog({ kind: 'unit', unit: null, parentId: selectedUnit.id })}
                onDelete={() => setDialog({ kind: 'delete-unit', unit: selectedUnit })}
              />
              <UnitPeople
                key={`people-${selectedUnit.id}`}
                unit={selectedUnit}
                index={index}
                version={version}
                canEdit={canEdit}
                onOpenPerson={openPerson}
                onAssign={assign}
                onAddPeople={() => setDialog({ kind: 'add-people', unit: selectedUnit })}
              />
            </>
          ) : (
            <>
              <header className="org-detail-header">
                <h2>{sel.kind === 'all' ? 'All people' : 'Not in a unit'}</h2>
                <p className="muted">
                  {sel.kind === 'all'
                    ? 'Everyone in the organization. Select people to place them in a unit or give them a manager.'
                    : 'Members who have not been placed in a unit yet.'}
                </p>
              </header>
              <PeopleTable
                key={sel.kind}
                filter={sel.kind === 'unassigned' ? { unassigned: true } : {}}
                units={index}
                version={version}
                showUnit={sel.kind === 'all'}
                canEdit={canEdit}
                onOpenPerson={openPerson}
                onAssign={assign}
                emptyText={sel.kind === 'unassigned' ? 'Everyone is in a unit.' : 'No people.'}
              />
            </>
          )}
        </section>
      </div>

      {dialog?.kind === 'unit' && (
        <UnitDialog
          index={index}
          unit={dialog.unit}
          parentId={dialog.parentId}
          onClose={() => setDialog(null)}
          onSaved={(saved, created) => {
            toast(created ? `Created “${saved.name}”` : `Saved “${saved.name}”`, 'success');
            setSelection({ kind: 'unit', id: saved.id });
            if (saved.parentId) setExpanded((e) => new Set([...(e ?? []), ...unitPath(index, saved.parentId!).map((u) => u.id)]));
            changed();
          }}
        />
      )}
      {dialog?.kind === 'delete-unit' && (
        <DeleteUnitDialog
          index={index}
          unit={dialog.unit}
          onClose={() => setDialog(null)}
          onDeleted={() => {
            toast(`Deleted “${dialog.unit.name}”`, 'success');
            if (dialog.unit.parentId) selectUnit(dialog.unit.parentId);
            else setSelection({ kind: 'all' });
            changed();
          }}
        />
      )}
      {dialog?.kind === 'person' && (
        <PersonProfile
          units={index}
          personId={dialog.id}
          canEdit={canEdit}
          startInEdit={dialog.edit}
          onClose={() => setDialog(null)}
          onSaved={(p) => {
            toast(`Saved ${p.name}`, 'success');
            changed();
          }}
        />
      )}
      {dialog?.kind === 'assign' && (
        <AssignDialog
          index={index}
          field={dialog.field}
          ids={dialog.ids}
          onClose={() => setDialog(null)}
          onSaved={(message) => {
            toast(message, 'success');
            changed();
          }}
        />
      )}
      {dialog?.kind === 'add-people' && (
        <AddPeopleDialog
          index={index}
          unit={dialog.unit}
          onClose={() => setDialog(null)}
          onSaved={(n) => {
            toast(`Added ${plural(n, 'person', 'people')} to “${dialog.unit.name}”`, 'success');
            changed();
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- tree

function SpecialRow({
  label,
  icon,
  count,
  selected,
  onSelect,
}: {
  label: string;
  icon: 'users' | 'user';
  count: number;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <li role="treeitem" aria-selected={selected}>
      <div className={`tree-row ${selected ? 'selected' : ''}`} onClick={onSelect} onKeyDown={activateOnKey(onSelect)} tabIndex={0}>
        <span className="tree-toggle-spacer" />
        <Icon name={icon} className="icon-space" />
        <span className="tree-label">{label}</span>
        <span className="org-count">{count.toLocaleString()}</span>
      </div>
    </li>
  );
}

function UnitNodeRow({
  unit,
  depth,
  index,
  visible,
  expanded,
  selectedId,
  onToggle,
  onSelect,
}: {
  unit: UnitNode;
  depth: number;
  index: UnitIndex;
  /** When filtering: the units to show (all expanded). */
  visible: Set<string> | null;
  expanded: Set<string>;
  selectedId: string | null;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
}) {
  const children = (index.childrenOf.get(unit.id) ?? []).filter((c) => !visible || visible.has(c.id));
  const open = visible ? true : expanded.has(unit.id);
  const selected = selectedId === unit.id;
  return (
    <li role="treeitem" aria-selected={selected} aria-expanded={children.length ? open : undefined}>
      <div
        className={`tree-row ${selected ? 'selected' : ''}`}
        style={{ paddingLeft: 8 + depth * 16 }}
        onClick={() => onSelect(unit.id)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' && children.length && !open) onToggle(unit.id);
          else if (e.key === 'ArrowLeft' && open && children.length) onToggle(unit.id);
          else activateOnKey(() => onSelect(unit.id))(e);
        }}
        tabIndex={0}
      >
        {children.length ? (
          <button
            className={`tree-toggle ${open ? 'open' : ''}`}
            aria-label={`${open ? 'Collapse' : 'Expand'} ${unit.name}`}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(unit.id);
            }}
          >
            <Icon name="chevron" size={14} />
          </button>
        ) : (
          <span className="tree-toggle-spacer" />
        )}
        <Icon name="building" className="icon-space" />
        <span className="tree-label">{unit.name}</span>
        <span className="org-count" title="People, including sub-units">{unit.totalMembers.toLocaleString()}</span>
      </div>
      {open && children.length > 0 && (
        <ul role="group">
          {children.map((c) => (
            <UnitNodeRow
              key={c.id}
              unit={c}
              depth={depth + 1}
              index={index}
              visible={visible}
              expanded={expanded}
              selectedId={selectedId}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

const activateOnKey = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fn();
  }
};

// ---------------------------------------------------------------- unit details

function UnitHeader({
  unit,
  index,
  version,
  canEdit,
  onSelectUnit,
  onOpenPerson,
  onEdit,
  onAddSubunit,
  onDelete,
}: {
  unit: UnitNode;
  index: UnitIndex;
  version: number;
  canEdit: boolean;
  onSelectUnit: (id: string) => void;
  onOpenPerson: (id: string) => void;
  onEdit: (detail: UnitDetail) => void;
  onAddSubunit: () => void;
  onDelete: () => void;
}) {
  const [detail, setDetail] = useState<UnitDetail | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    api
      .unit(unit.id, ctl.signal)
      .then(setDetail)
      .catch(() => {
        /* the tree still shows the unit; details just stay unavailable */
      });
    return () => ctl.abort();
  }, [unit.id, version]);
  const ancestors = unitPath(index, unit.id).slice(0, -1);
  const children = index.childrenOf.get(unit.id) ?? [];
  const lead = detail?.lead;
  return (
    <header className="org-detail-header">
      {ancestors.length > 0 && (
        <nav className="org-path" aria-label="Parent units">
          {ancestors.map((u) => (
            <span key={u.id}>
              <button className="crumb" onClick={() => onSelectUnit(u.id)}>{u.name}</button>
              <span className="crumb-sep">›</span>
            </span>
          ))}
        </nav>
      )}
      <div className="org-title-row">
        <h2>{unit.name}</h2>
        {canEdit && (
          <div className="org-actions">
            <button className="btn btn-small" disabled={!detail} onClick={() => detail && onEdit(detail)}>
              <Icon name="edit" /> Edit
            </button>
            <button className="btn btn-small" onClick={onAddSubunit}>
              <Icon name="plus" /> Sub-unit
            </button>
            <button className="btn btn-small btn-danger-outline" onClick={onDelete}>
              <Icon name="trash" /> Delete
            </button>
          </div>
        )}
      </div>
      {detail?.description && <p className="org-description">{detail.description}</p>}
      <dl className="org-facts">
        <div>
          <dt>Lead</dt>
          <dd>
            {!detail ? (
              <span className="muted">…</span>
            ) : lead ? (
              <button className="link-btn" onClick={() => onOpenPerson(lead.id)}>
                {lead.name}
                {lead.title && <span className="muted"> · {lead.title}</span>}
              </button>
            ) : (
              <span className="muted">None</span>
            )}
          </dd>
        </div>
        <div>
          <dt>People</dt>
          <dd>
            {unit.memberCount.toLocaleString()} in this unit
            {children.length > 0 && <span className="muted"> · {unit.totalMembers.toLocaleString()} including sub-units</span>}
          </dd>
        </div>
        <div>
          <dt>Sub-units</dt>
          <dd>
            {children.length ? (
              <ul className="chips">
                {children.map((c) => (
                  <li key={c.id}>
                    <button className="chip chip-link" onClick={() => onSelectUnit(c.id)}>{c.name}</button>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="muted">None</span>
            )}
          </dd>
        </div>
      </dl>
    </header>
  );
}

function UnitPeople({
  unit,
  index,
  version,
  canEdit,
  onOpenPerson,
  onAssign,
  onAddPeople,
}: {
  unit: UnitNode;
  index: UnitIndex;
  version: number;
  canEdit: boolean;
  onOpenPerson: (id: string, edit?: boolean) => void;
  onAssign: (field: 'unit' | 'manager', ids: string[]) => void;
  onAddPeople: () => void;
}) {
  const hasSubunits = (index.childrenOf.get(unit.id)?.length ?? 0) > 0;
  const [includeSubunits, setIncludeSubunits] = useState(false);
  return (
    <PeopleTable
      key={String(includeSubunits)}
      filter={{ unitId: unit.id, includeSubunits }}
      units={index}
      version={version}
      showUnit={includeSubunits}
      canEdit={canEdit}
      onOpenPerson={onOpenPerson}
      onAssign={onAssign}
      emptyText={canEdit ? 'Nobody is in this unit yet. Use “Add people” to place members here.' : 'Nobody is in this unit yet.'}
      toolbar={
        <>
          {hasSubunits && (
            <label className="checkbox-label">
              <input type="checkbox" checked={includeSubunits} onChange={(e) => setIncludeSubunits(e.target.checked)} />
              Include sub-units
            </label>
          )}
          {canEdit && (
            <button className="btn btn-small btn-primary" onClick={onAddPeople}>
              <Icon name="plus" /> Add people
            </button>
          )}
        </>
      }
    />
  );
}

// ---------------------------------------------------------------- people

interface PeopleFilter {
  unitId?: string;
  includeSubunits?: boolean;
  unassigned?: boolean;
}

/** People matching a filter, searched and paged on the server. */
function PeopleTable({
  filter,
  units,
  version,
  showUnit,
  canEdit,
  onOpenPerson,
  onAssign,
  emptyText,
  toolbar,
}: {
  filter: PeopleFilter;
  units: UnitIndex;
  version: number;
  showUnit: boolean;
  canEdit: boolean;
  onOpenPerson: (id: string, edit?: boolean) => void;
  onAssign: (field: 'unit' | 'manager', ids: string[]) => void;
  emptyText: string;
  toolbar?: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 250);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const key = JSON.stringify({ filter, q, version });
  const list = usePagedList<PersonSummary>(key, (offset, signal) => api.people({ ...filter, q, limit: PAGE, offset }, signal));
  // Selections are cleared after changes (the people may no longer match).
  useEffect(() => setChecked(new Set()), [version]);

  const items = list.items ?? [];
  const selectedIds = items.filter((p) => checked.has(p.id)).map((p) => p.id);
  const allChecked = items.length > 0 && selectedIds.length === items.length;
  const toggle = (id: string) => {
    const next = new Set(checked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setChecked(next);
  };

  return (
    <div className="org-people">
      <div className="org-people-toolbar">
        <input
          type="search"
          className="org-filter"
          placeholder="Search by name, email or title"
          aria-label="Search people"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {toolbar}
      </div>
      {canEdit && selectedIds.length > 0 && (
        <div className="org-bulk" role="region" aria-label="Selected people">
          <strong>{selectedIds.length.toLocaleString()} selected</strong>
          <button className="btn btn-small" onClick={() => onAssign('unit', selectedIds)}>
            <Icon name="move" /> Move to unit…
          </button>
          <button className="btn btn-small" onClick={() => onAssign('manager', selectedIds)}>
            <Icon name="user" /> Set manager…
          </button>
          <button className="btn btn-small" onClick={() => setChecked(new Set())}>Clear selection</button>
        </div>
      )}
      {list.error && !list.items ? (
        <p className="form-error">Could not load people: {list.error}</p>
      ) : !list.items ? (
        <p className="muted org-empty">Loading…</p>
      ) : items.length === 0 ? (
        <p className="muted org-empty">{q ? 'Nobody matches the search.' : emptyText}</p>
      ) : (
        <table className="admin-table org-table">
          <thead>
            <tr>
              {canEdit && (
                <th className="col-check">
                  <input
                    type="checkbox"
                    aria-label={`Select all ${items.length} shown`}
                    title={`Select the ${items.length} people shown`}
                    checked={allChecked}
                    ref={(el) => {
                      if (el) el.indeterminate = selectedIds.length > 0 && !allChecked;
                    }}
                    onChange={() => setChecked(allChecked ? new Set() : new Set(items.map((p) => p.id)))}
                  />
                </th>
              )}
              <th>Name</th>
              <th>Title</th>
              {showUnit && <th>Unit</th>}
              <th>Manager</th>
              <th className="col-num">Reports</th>
              {canEdit && <th aria-label="Actions" />}
            </tr>
          </thead>
          <tbody>
            {items.map((p) => {
              const unitLabel = pathLabel(units, p.unitId);
              return (
                <tr key={p.id} className={checked.has(p.id) ? 'selected' : undefined}>
                  {canEdit && (
                    <td className="col-check">
                      <input type="checkbox" aria-label={`Select ${p.name}`} checked={checked.has(p.id)} onChange={() => toggle(p.id)} />
                    </td>
                  )}
                  <td>
                    <button className="link-btn org-person" onClick={() => onOpenPerson(p.id)}>
                      <span>{p.name}</span>
                      <span className="muted org-email">{p.email}</span>
                    </button>
                  </td>
                  <td>{p.title ?? <span className="muted">—</span>}</td>
                  {showUnit && (
                    <td className="org-unit-cell" title={unitLabel || undefined}>
                      {unitLabel || <span className="muted">—</span>}
                    </td>
                  )}
                  <td>
                    {p.managerId ? (
                      <button className="link-btn" onClick={() => onOpenPerson(p.managerId!)}>{p.managerName ?? 'Manager'}</button>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className="col-num" title={p.totalReports > p.directReports ? `${p.totalReports.toLocaleString()} in total` : undefined}>
                    {p.directReports ? p.directReports.toLocaleString() : <span className="muted">—</span>}
                  </td>
                  {canEdit && (
                    <td className="admin-actions">
                      <button className="icon-btn" title="Edit position" aria-label={`Edit position of ${p.name}`} onClick={() => onOpenPerson(p.id, true)}>
                        <Icon name="edit" />
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {list.items && list.total > items.length && (
        <div className="org-more">
          <span className="muted">
            Showing {items.length.toLocaleString()} of {list.total.toLocaleString()}
          </span>
          <button className="btn btn-small" disabled={list.loading} onClick={list.loadMore}>
            {list.loading ? 'Loading…' : 'Show more'}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- dialogs

/** A modal form: Enter submits, errors stay in the dialog, and it closes on success. */
function FormDialog({
  title,
  submitLabel,
  submitDisabled,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  submitLabel: string;
  submitDisabled?: boolean;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" form={id} className="btn btn-primary" disabled={busy || submitDisabled}>
            {submitLabel}
          </button>
        </>
      }
    >
      <form id={id} className="org-form" onSubmit={submit} noValidate>
        {children}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

function UnitDialog({
  index,
  unit,
  parentId,
  onClose,
  onSaved,
}: {
  index: UnitIndex;
  unit: UnitDetail | null;
  parentId: string | null;
  onClose: () => void;
  onSaved: (unit: { id: string; name: string; parentId: string | null }, created: boolean) => void;
}) {
  const [name, setName] = useState(unit?.name ?? '');
  const [description, setDescription] = useState(unit?.description ?? '');
  const [parent, setParent] = useState(parentId ?? '');
  const [lead, setLead] = useState<PersonChoice | null>(unit?.lead ? { id: unit.lead.id, name: unit.lead.name, title: unit.lead.title } : null);
  // A unit cannot move into itself or below itself.
  const exclude = useMemo(() => (unit ? unitSubtree(index, unit.id) : undefined), [index, unit]);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => nameInput.current?.focus(), []);
  const parentName = parentId ? index.units.get(parentId)?.name : null;

  return (
    <FormDialog
      title={unit ? `Edit “${unit.name}”` : parentName ? `New sub-unit of “${parentName}”` : 'New unit'}
      submitLabel={unit ? 'Save' : 'Create'}
      onClose={onClose}
      onSubmit={async () => {
        if (!name.trim()) throw new Error('Name is required');
        if (!unit) {
          const created = await api.createUnit({
            name: name.trim(),
            description: description.trim(),
            parentId: parent || null,
            leadId: lead?.id ?? null,
          });
          onSaved(created, true);
          return;
        }
        const changes: UnitInput = {};
        if (name.trim() !== unit.name) changes.name = name.trim();
        if (description.trim() !== unit.description) changes.description = description.trim();
        if ((parent || null) !== unit.parentId) changes.parentId = parent || null;
        if ((lead?.id ?? null) !== unit.leadId) changes.leadId = lead?.id ?? null;
        if (Object.keys(changes).length) onSaved(await api.updateUnit(unit.id, changes), false);
      }}
    >
      <label className="field">
        <span>Name</span>
        <input ref={nameInput} value={name} maxLength={MAX_UNIT_NAME} onChange={(e) => setName(e.target.value)} placeholder="e.g. Engineering" />
      </label>
      <label className="field">
        <span>Description (optional)</span>
        <textarea value={description} maxLength={MAX_DESCRIPTION} rows={2} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <UnitSelect index={index} label="Part of" value={parent} onChange={setParent} noneLabel="— Top level —" exclude={exclude} />
      <PersonPicker label="Lead (optional)" value={lead} onChange={setLead} noneLabel="No lead" units={index} />
      {unit && (parent || null) !== unit.parentId && (
        <p className="org-note">
          <Icon name="move" /> Moves “{unit.name}” with all its sub-units and people
          {parent ? ` into “${index.units.get(parent)?.name}”` : ' to the top level'}.
        </p>
      )}
    </FormDialog>
  );
}

function DeleteUnitDialog({
  index,
  unit,
  onClose,
  onDeleted,
}: {
  index: UnitIndex;
  unit: UnitNode;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const subunits = index.childrenOf.get(unit.id)?.length ?? 0;
  const members = unit.memberCount;
  const parent = unit.parentId ? index.units.get(unit.parentId) : undefined;
  const consequences = [
    subunits > 0 && `Its ${plural(subunits, 'sub-unit')} will move ${parent ? `into “${parent.name}”` : 'to the top level'}.`,
    members > 0 &&
      (parent
        ? `Its ${plural(members, 'person', 'people')} will move to “${parent.name}”.`
        : `Its ${plural(members, 'person', 'people')} will no longer be in a unit.`),
  ].filter(Boolean);
  const message = `${consequences.length ? consequences.join(' ') : 'This unit has no sub-units or people.'} Nobody loses access to any files.`;
  return (
    <ConfirmDialog
      title={`Delete “${unit.name}”?`}
      message={message}
      confirmLabel="Delete unit"
      danger
      onClose={onClose}
      onConfirm={async () => {
        await api.deleteUnit(unit.id);
        onDeleted();
      }}
    />
  );
}

function AssignDialog({
  index,
  field,
  ids,
  onClose,
  onSaved,
}: {
  index: UnitIndex;
  field: 'unit' | 'manager';
  ids: string[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [unitId, setUnitId] = useState('');
  const [manager, setManager] = useState<PersonChoice | null>(null);
  const who = plural(ids.length, 'person', 'people');
  return (
    <FormDialog
      title={field === 'unit' ? `Move ${who} to a unit` : `Set the manager of ${who}`}
      submitLabel="Apply"
      onClose={onClose}
      onSubmit={async () => {
        if (field === 'unit') {
          await api.assignPeople(ids, { unitId: unitId || null });
          onSaved(unitId ? `Moved ${who} to “${index.units.get(unitId)?.name}”` : `${who} ${ids.length === 1 ? 'is' : 'are'} no longer in a unit`);
        } else {
          await api.assignPeople(ids, { managerId: manager?.id ?? null });
          onSaved(manager ? `${who} now report${ids.length === 1 ? 's' : ''} to ${manager.name}` : `Cleared the manager of ${who}`);
        }
      }}
    >
      {field === 'unit' ? (
        <UnitSelect index={index} label="Unit" value={unitId} onChange={setUnitId} noneLabel="— Not in a unit —" />
      ) : (
        <PersonPicker
          label="Manager"
          value={manager}
          onChange={setManager}
          noneLabel="No manager"
          units={index}
          forManagerOf={ids}
          autoFocus
          hint={
            ids.length <= 50
              ? 'The selected people and anyone who reports to them can’t be chosen.'
              : 'Choosing someone who reports to one of the selected people is rejected when you apply.'
          }
        />
      )}
    </FormDialog>
  );
}

function AddPeopleDialog({
  index,
  unit,
  onClose,
  onSaved,
}: {
  index: UnitIndex;
  unit: UnitNode;
  onClose: () => void;
  onSaved: (count: number) => void;
}) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 250);
  /** Picked people, kept across searches. */
  const [picked, setPicked] = useState<Map<string, PersonSummary>>(new Map());
  const list = usePagedList<PersonSummary>(`add:${q}`, (offset, signal) => api.people({ q, limit: 50, offset }, signal));
  const toggle = (p: PersonSummary) => {
    const next = new Map(picked);
    if (next.has(p.id)) next.delete(p.id);
    else next.set(p.id, p);
    setPicked(next);
  };
  return (
    <FormDialog
      title={`Add people to “${unit.name}”`}
      submitLabel={picked.size ? `Add ${plural(picked.size, 'person', 'people')}` : 'Add'}
      submitDisabled={picked.size === 0}
      onClose={onClose}
      onSubmit={async () => {
        await api.assignPeople([...picked.keys()], { unitId: unit.id });
        onSaved(picked.size);
      }}
    >
      <input
        type="search"
        className="org-filter"
        placeholder="Search by name, email or title"
        aria-label="Search people"
        value={query}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
      />
      {!list.items ? (
        <p className="muted">Loading…</p>
      ) : list.items.length === 0 ? (
        <p className="muted">Nobody matches.</p>
      ) : (
        <ul className="org-pick-list">
          {list.items.map((p) => {
            const here = p.unitId === unit.id;
            const current = pathLabel(index, p.unitId);
            return (
              <li key={p.id}>
                <label className={`checkbox-label ${here ? 'disabled' : ''}`}>
                  <input type="checkbox" disabled={here} checked={here || picked.has(p.id)} onChange={() => toggle(p)} />
                  <span className="org-pick-who">
                    <span>{p.name}</span>
                    <span className="muted org-email">
                      {p.email}
                      {here ? ' · already in this unit' : current && ` · now in ${current}`}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {list.items && list.total > list.items.length && (
        <button type="button" className="btn btn-small" disabled={list.loading} onClick={list.loadMore}>
          Show more ({(list.total - list.items.length).toLocaleString()} more match)
        </button>
      )}
      {[...picked.values()].some((p) => p.unitId) && <p className="org-note">People already in another unit will move here.</p>}
    </FormDialog>
  );
}
