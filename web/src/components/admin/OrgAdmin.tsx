import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api/client';
import { errorMessage } from '../../api/errors';
import type { Group, Invitation, Member, MemberListItem, OrgRole } from '../../api/types';
import { useDebounced } from '../../hooks/useDebounced';
import { formatDate } from '../../lib/format';
import { useAuth, useCurrentUser } from '../auth/AuthProvider';
import { CopyButton } from '../CopyButton';
import { Icon } from '../Icon';
import { ConfirmDialog, Modal, PromptDialog } from '../Modal';
import { useToast } from '../Toasts';
import { PersonPicker, plural, usePagedList } from './orgShared';

type Dialog =
  | { kind: 'remove-member'; member: Member }
  | { kind: 'delete-group'; group: Group }
  | { kind: 'rename-group'; group: Group }
  | { kind: 'new-group' }
  | { kind: 'rename-org' }
  | { kind: 'group-members'; group: Group }
  | null;

/** Members fetched per page. */
const PAGE = 100;

const inviteLink = (token: string) => `${window.location.origin}${window.location.pathname}#/invite/${token}`;

/**
 * Organization settings for admins: members and their roles, invitations,
 * and user groups (each group has its own shared space).
 */
export function OrgAdmin({ onSpacesChanged }: { onSpacesChanged: () => void }) {
  const toast = useToast();
  const me = useCurrentUser();
  const { refreshUser } = useAuth();
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 250);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [version, setVersion] = useState(0);
  /** The latest invite link; it cannot be retrieved again, so it stays until dismissed. */
  const [lastInvite, setLastInvite] = useState<{ token: string; email: string } | null>(null);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  // Members are searched and paged on the server, so this works for any organization size.
  const members = usePagedList<MemberListItem>(JSON.stringify({ q, version }), (offset, signal) =>
    api.members({ q, limit: PAGE, offset }, signal),
  );

  useEffect(() => {
    const ctl = new AbortController();
    Promise.all([api.invitations(ctl.signal), api.groups(ctl.signal)])
      .then(([i, g]) => {
        setInvitations(i.items);
        setGroups(g.items);
        setError(null);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setError(errorMessage(err));
      });
    return () => ctl.abort();
  }, [version]);

  /** Runs a mutation, reporting failures as toasts, then reloads. */
  const act = async (fn: () => Promise<unknown>, success?: string) => {
    try {
      await fn();
      if (success) toast(success, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      reload();
    }
  };

  const changeRole = (m: Member, role: OrgRole) =>
    act(async () => {
      await api.setMemberRole(m.id, role);
      if (m.id === me.id) await refreshUser();
    }, `${m.name} is now ${role === 'admin' ? 'an admin' : 'a member'}`);

  if (error) {
    return (
      <div className="empty error">
        <p>Could not load organization settings: {error}</p>
        <button className="btn" onClick={reload}>Try again</button>
      </div>
    );
  }
  if (!groups) return <div className="empty muted">Loading…</div>;

  return (
    <div className="content admin">
      <header className="admin-header">
        <div>
          <h1>{me.organization.name}</h1>
          <p className="muted">
            {members.items ? (q ? plural(members.total, 'match', 'matches') : plural(members.total, 'member')) : '…'} ·{' '}
            {plural(groups.length, 'group')}
          </p>
        </div>
        <button className="btn btn-small" onClick={() => setDialog({ kind: 'rename-org' })}>
          <Icon name="edit" /> Rename organization
        </button>
      </header>

      <section className="admin-section" aria-labelledby="members-title">
        <h2 id="members-title">Members</h2>
        <InviteForm
          onInvited={(token, email) => {
            reload();
            setLastInvite({ token, email });
          }}
        />
        {lastInvite && <LastInvite {...lastInvite} onDismiss={() => setLastInvite(null)} />}
        <input
          type="search"
          className="org-filter admin-member-search"
          placeholder="Search members by name or email"
          aria-label="Search members"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {members.error && !members.items && <p className="form-error">Could not load members: {members.error}</p>}
        <table className="admin-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Groups</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {(members.items ?? []).map((m) => (
              <tr key={m.id}>
                <td>
                  {m.name} {m.id === me.id && <span className="badge">You</span>}
                </td>
                <td className="muted">{m.email}</td>
                <td>
                  <select aria-label={`Role of ${m.name}`} value={m.role} onChange={(e) => changeRole(m, e.target.value as OrgRole)}>
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                </td>
                <td className="muted">{m.groups.map((g) => g.name).join(', ') || '—'}</td>
                <td className="admin-actions">
                  {m.id !== me.id && (
                    <button className="btn btn-small btn-danger-outline" onClick={() => setDialog({ kind: 'remove-member', member: m })}>
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {!q &&
              invitations.map((i) => (
              <tr key={i.id} className="pending">
                <td className="muted">Invited</td>
                <td className="muted">{i.email}</td>
                <td className="muted">{i.role === 'admin' ? 'Admin' : 'Member'}</td>
                <td className="muted" title={`Invited by ${i.invitedBy?.name ?? 'a former member'}`}>
                  Expires {formatDate(i.expiresAt)}
                </td>
                <td className="admin-actions">
                  <button className="btn btn-small" onClick={() => act(() => api.revokeInvitation(i.id), `Invitation for ${i.email} revoked`)}>
                    Revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {members.items && members.total > members.items.length && (
          <div className="org-more">
            <span className="muted">
              Showing {members.items.length.toLocaleString()} of {members.total.toLocaleString()}
            </span>
            <button className="btn btn-small" disabled={members.loading} onClick={members.loadMore}>
              {members.loading ? 'Loading…' : 'Show more'}
            </button>
          </div>
        )}
        {members.items && members.items.length === 0 && q && <p className="muted">Nobody matches “{q}”.</p>}
      </section>

      <section className="admin-section" aria-labelledby="groups-title">
        <div className="admin-section-header">
          <h2 id="groups-title">Groups</h2>
          <button className="btn btn-small" onClick={() => setDialog({ kind: 'new-group' })}>
            <Icon name="plus" /> New group
          </button>
        </div>
        <p className="muted">Each group has its own shared space that only its members can see.</p>
        {groups.length === 0 && <p className="muted">No groups yet.</p>}
        <div className="group-list">
          {groups.map((g) => (
            <GroupCard
              key={g.id}
              group={g}
              onRemove={(userId) =>
                act(async () => {
                  await api.removeGroupMember(g.id, userId);
                  if (userId === me.id) onSpacesChanged();
                })
              }
              onManage={() => setDialog({ kind: 'group-members', group: g })}
              onRename={() => setDialog({ kind: 'rename-group', group: g })}
              onDelete={() => setDialog({ kind: 'delete-group', group: g })}
            />
          ))}
        </div>
      </section>

      <section className="admin-section" aria-labelledby="sharing-title">
        <h2 id="sharing-title">Sharing</h2>
        <p className="muted">
          Members can always share their files with other members. These settings apply immediately, including to
          links and shares that already exist (turning an option back on restores them).
        </p>
        <div className="policy-list">
          <PolicyToggle
            label="Allow public links"
            description="Anyone with a link can view and download the shared file or folder without signing in."
            checked={me.organization.sharing.publicLinks}
            onChange={(publicLinks) =>
              act(async () => {
                await api.setSharingPolicy({ publicLinks });
                await refreshUser();
              }, publicLinks ? 'Public links are allowed' : 'Public links are turned off')
            }
          />
          <PolicyToggle
            label="Allow sharing outside the organization"
            description="Members can share files and folders with people who belong to other organizations."
            checked={me.organization.sharing.externalSharing}
            onChange={(externalSharing) =>
              act(async () => {
                await api.setSharingPolicy({ externalSharing });
                await refreshUser();
              }, externalSharing ? 'Sharing outside the organization is allowed' : 'Sharing outside the organization is turned off')
            }
          />
        </div>
      </section>

      {dialog?.kind === 'remove-member' && (
        <ConfirmDialog
          title={`Remove ${dialog.member.name}?`}
          message="They will be signed out and lose access immediately. Their personal files are deleted, along with any links and shares of them. Files they added to shared spaces are kept. Anyone who reports to them will report to their manager instead. This cannot be undone."
          confirmLabel="Remove"
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await api.removeMember(dialog.member.id);
            toast(`${dialog.member.name} was removed`, 'success');
            reload();
          }}
        />
      )}
      {dialog?.kind === 'delete-group' && (
        <ConfirmDialog
          title={`Delete the group “${dialog.group.name}”?`}
          message="The group’s shared space and every file in it are deleted for all its members. This cannot be undone."
          confirmLabel="Delete group"
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await api.deleteGroup(dialog.group.id);
            toast(`Deleted “${dialog.group.name}”`, 'success');
            reload();
            onSpacesChanged();
          }}
        />
      )}
      {dialog?.kind === 'new-group' && (
        <PromptDialog
          title="New group"
          label="Group name"
          confirmLabel="Create"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await api.createGroup(name);
            toast(`Created “${name}”. Add members to give them access to its space.`, 'success');
            reload();
          }}
        />
      )}
      {dialog?.kind === 'rename-group' && (
        <PromptDialog
          title="Rename group"
          label="Group name"
          initial={dialog.group.name}
          confirmLabel="Rename"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await api.renameGroup(dialog.group.id, name);
            reload();
            onSpacesChanged();
          }}
        />
      )}
      {dialog?.kind === 'group-members' && (
        <GroupMembersDialog
          group={dialog.group}
          onClose={() => setDialog(null)}
          onChanged={(userId) => {
            reload();
            if (userId === me.id) onSpacesChanged();
          }}
        />
      )}
      {dialog?.kind === 'rename-org' && (
        <PromptDialog
          title="Rename organization"
          label="Organization name"
          initial={me.organization.name}
          confirmLabel="Rename"
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await api.renameOrganization(name);
            await refreshUser();
            onSpacesChanged();
          }}
        />
      )}
    </div>
  );
}

function LastInvite({ token, email, onDismiss }: { token: string; email: string; onDismiss: () => void }) {
  const link = inviteLink(token);
  return (
    <div className="invite-result" role="status">
      <p>
        Send this link to <strong>{email}</strong>. It works once and is shown only now.
      </p>
      <div className="invite-link">
        <input readOnly value={link} aria-label="Invitation link" onFocus={(e) => e.target.select()} />
        <CopyButton text={link} />
        <button className="icon-btn" aria-label="Dismiss" onClick={onDismiss}>
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}

function PolicyToggle({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="policy">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <strong>{label}</strong>
        <span className="muted">{description}</span>
      </span>
    </label>
  );
}

function InviteForm({ onInvited }: { onInvited: (token: string, email: string) => void }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<OrgRole>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { token, invitation } = await api.invite(email.trim(), role);
      setEmail('');
      onInvited(token, invitation.email);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="invite-form" onSubmit={submit}>
      <input type="email" placeholder="colleague@company.com" aria-label="Email to invite" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} />
      <select aria-label="Role for the invitation" value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
        <option value="member">Member</option>
        <option value="admin">Admin</option>
      </select>
      <button type="submit" className="btn btn-primary btn-small" disabled={busy || !email.trim()}>
        Invite
      </button>
      {error && <span className="form-error inline">{error}</span>}
    </form>
  );
}

function GroupCard({
  group,
  onRemove,
  onManage,
  onRename,
  onDelete,
}: {
  group: Group;
  onRemove: (userId: string) => void;
  onManage: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const more = group.memberCount - group.preview.length;
  return (
    <div className="group-card">
      <div className="group-card-header">
        <Icon name="users" className="icon-space" />
        <strong>{group.name}</strong>
        <span className="muted">{plural(group.memberCount, 'member')}</span>
        <span className="group-card-actions">
          <button className="icon-btn" title="Rename" aria-label={`Rename ${group.name}`} onClick={onRename}>
            <Icon name="edit" />
          </button>
          <button className="icon-btn danger" title="Delete" aria-label={`Delete ${group.name}`} onClick={onDelete}>
            <Icon name="trash" />
          </button>
        </span>
      </div>
      <ul className="chips">
        {group.preview.map((m) => (
          <li key={m.id} className="chip">
            {m.name}
            <button className="chip-remove" aria-label={`Remove ${m.name} from ${group.name}`} onClick={() => onRemove(m.id)}>
              <Icon name="close" size={12} />
            </button>
          </li>
        ))}
        {more > 0 && (
          <li>
            <button className="chip chip-link" onClick={onManage}>
              +{more.toLocaleString()} more
            </button>
          </li>
        )}
        <li>
          <button className="btn btn-small" onClick={onManage}>
            <Icon name="plus" /> {group.memberCount ? 'Manage members' : 'Add members'}
          </button>
        </li>
      </ul>
    </div>
  );
}

/** A group's members, searched and paged on the server, with adding and removing. */
function GroupMembersDialog({ group, onClose, onChanged }: { group: Group; onClose: () => void; onChanged: (userId: string) => void }) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 250);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const list = usePagedList(JSON.stringify({ q, version }), (offset, signal) => api.groupMembers(group.id, { q, limit: 50, offset }, signal));
  const change = async (fn: () => Promise<unknown>, userId: string) => {
    setError(null);
    try {
      await fn();
      setVersion((v) => v + 1);
      onChanged(userId);
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <Modal title={`Members of “${group.name}”`} onClose={onClose} footer={<button className="btn" onClick={onClose}>Done</button>}>
      <div className="org-form">
        <PersonPicker
          key={version}
          label="Add a member"
          value={null}
          noneLabel="Search"
          onChange={(p) => p && change(() => api.addGroupMember(group.id, p.id), p.id)}
        />
        <input
          type="search"
          className="org-filter"
          placeholder="Search members"
          aria-label="Search members"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {error && <p className="form-error">{error}</p>}
        {!list.items ? (
          <p className="muted">Loading…</p>
        ) : list.items.length === 0 ? (
          <p className="muted">{q ? 'Nobody matches.' : 'No members yet.'}</p>
        ) : (
          <ul className="org-pick-list">
            {list.items.map((m) => (
              <li key={m.id} className="group-member-row">
                <span className="org-pick-who">
                  <span>{m.name}</span>
                  <span className="muted org-email">{m.email}</span>
                </span>
                <button className="btn btn-small" onClick={() => change(() => api.removeGroupMember(group.id, m.id), m.id)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {list.items && list.total > list.items.length && (
          <button className="btn btn-small" disabled={list.loading} onClick={list.loadMore}>
            Show more ({(list.total - list.items.length).toLocaleString()} more)
          </button>
        )}
      </div>
    </Modal>
  );
}
