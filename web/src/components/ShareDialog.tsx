import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import { errorMessage } from '../api/errors';
import type { FsNode, Share, ShareRole, Sharing, Space } from '../api/types';
import { formatDate } from '../lib/format';
import { publicUrl } from '../hooks/useHashLocation';
import { CopyButton } from './CopyButton';
import { Icon } from './Icon';
import { Modal } from './Modal';

const EXPIRY_OPTIONS: { label: string; ms: number | null }[] = [
  { label: 'Never expires', ms: null },
  { label: 'Expires in 24 hours', ms: 24 * 60 * 60 * 1000 },
  { label: 'Expires in 7 days', ms: 7 * 24 * 60 * 60 * 1000 },
  { label: 'Expires in 30 days', ms: 30 * 24 * 60 * 60 * 1000 },
];

const ROLE_LABELS: Record<ShareRole, string> = { viewer: 'Can view', editor: 'Can edit' };

/**
 * Who an item is shared with, and its public link. Only offered to members of
 * the item's space (the server enforces this too).
 */
export function ShareDialog({
  node,
  space,
  onClose,
  onChanged,
}: {
  node: FsNode;
  /** The item's space: its members have access regardless of shares. */
  space: Space | undefined;
  onClose: () => void;
  /** Sharing changed (e.g. to refresh "shared" markers). */
  onChanged: () => void;
}) {
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    const ctl = new AbortController();
    api
      .sharing(node.id, ctl.signal)
      .then((s) => {
        setSharing(s);
        setLoadError(null);
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setLoadError(errorMessage(err));
      });
    return () => ctl.abort();
  }, [node.id, version]);

  /** Runs a change, shows its error inline, then reloads. */
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChanged();
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setBusy(false);
      reload();
    }
  };

  const what = node.type === 'folder' ? 'folder' : 'file';
  return (
    <Modal
      title={`Share “${node.name}”`}
      onClose={onClose}
      footer={
        <button className="btn btn-primary" onClick={onClose}>
          Done
        </button>
      }
    >
      {loadError ? (
        <p className="form-error">Could not load sharing settings: {loadError}</p>
      ) : !sharing ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="share-dialog">
          <AddPersonForm
            isFolder={node.type === 'folder'}
            externalAllowed={sharing.policy.externalSharing}
            busy={busy}
            onShare={(email, role) => act(() => api.share(node.id, email, role))}
          />
          {error && <p className="form-error" role="alert">{error}</p>}

          <section aria-label="People with access">
            <h3 className="share-heading">People with access</h3>
            {space && (
              <p className="muted share-note">
                {space.kind === 'personal' ? (
                  <>
                    <Icon name="user" /> It is in your personal space: apart from the people below, only you can access it.
                  </>
                ) : (
                  <>
                    <Icon name="users" /> Everyone in “{space.name}” can already access this {what}.
                  </>
                )}
              </p>
            )}
            {sharing.shares.length === 0 ? (
              <p className="muted share-note">Not shared with anyone else yet.</p>
            ) : (
              <ul className="share-list">
                {sharing.shares.map((s) => (
                  <ShareRow
                    key={s.id}
                    share={s}
                    busy={busy}
                    onRole={(role) => act(() => api.setShareRole(s.id, role))}
                    onRemove={() => act(() => api.removeShare(s.id))}
                  />
                ))}
              </ul>
            )}
          </section>

          <PublicLinkSection
            sharing={sharing}
            what={what}
            busy={busy}
            onSet={(expiresAt) => act(() => api.setLink(node.id, expiresAt))}
            onRemove={() => act(() => api.removeLink(node.id))}
          />
        </div>
      )}
    </Modal>
  );
}

function AddPersonForm({
  isFolder,
  externalAllowed,
  busy,
  onShare,
}: {
  isFolder: boolean;
  externalAllowed: boolean;
  busy: boolean;
  onShare: (email: string, role: ShareRole) => Promise<boolean>;
}) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<ShareRole>('viewer');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    if (await onShare(email.trim(), role)) setEmail('');
  };
  return (
    <form className="share-add" onSubmit={submit}>
      <label className="field share-email">
        <span>Add people by email</span>
        <input
          type="email"
          placeholder="name@company.com"
          value={email}
          autoFocus
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <select aria-label="Access" value={role} onChange={(e) => setRole(e.target.value as ShareRole)}>
        <option value="viewer">Can view</option>
        <option value="editor">Can edit</option>
      </select>
      <button className="btn btn-primary" disabled={busy || !email.trim()}>
        Share
      </button>
      <p className="muted share-hint">
        {role === 'editor'
          ? isFolder
            ? 'Editors can add, rename and delete things inside this folder, but not the folder itself.'
            : 'Editors can rename this file.'
          : 'Viewers can see and download.'}{' '}
        {externalAllowed
          ? 'People in other organizations need an account.'
          : 'Your organization only allows sharing with its own members.'}
      </p>
    </form>
  );
}

function ShareRow({
  share,
  busy,
  onRole,
  onRemove,
}: {
  share: Share;
  busy: boolean;
  onRole: (role: ShareRole) => void;
  onRemove: () => void;
}) {
  const { user } = share;
  return (
    <li className={`share-row ${share.active ? '' : 'inactive'}`}>
      <span className="avatar small" aria-hidden="true">
        {user.name.slice(0, 1).toUpperCase()}
      </span>
      <div className="share-who">
        <span className="share-name">
          {user.name}
          {user.external && (
            <span className="badge" title={`Member of ${user.organizationName}`}>
              {user.organizationName}
            </span>
          )}
        </span>
        <span className="muted share-email-text">{user.email}</span>
        {!share.active && (
          <span className="share-warning">No access: your organization has turned off sharing outside it.</span>
        )}
      </div>
      <select
        aria-label={`Access for ${user.name}`}
        value={share.role}
        disabled={busy}
        onChange={(e) => onRole(e.target.value as ShareRole)}
      >
        {(Object.keys(ROLE_LABELS) as ShareRole[]).map((r) => (
          <option key={r} value={r}>
            {ROLE_LABELS[r]}
          </option>
        ))}
      </select>
      <button className="icon-btn danger" title="Remove access" aria-label={`Remove ${user.name}`} disabled={busy} onClick={onRemove}>
        <Icon name="close" />
      </button>
    </li>
  );
}

function PublicLinkSection({
  sharing,
  what,
  busy,
  onSet,
  onRemove,
}: {
  sharing: Sharing;
  what: string;
  busy: boolean;
  onSet: (expiresAt: string | null) => Promise<boolean>;
  onRemove: () => Promise<boolean>;
}) {
  const { link, policy } = sharing;
  const [expiry, setExpiry] = useState(0);
  const expiresAt = () => {
    const ms = EXPIRY_OPTIONS[expiry]!.ms;
    return ms === null ? null : new Date(Date.now() + ms).toISOString();
  };

  return (
    <section aria-label="Public link" className="share-link">
      <h3 className="share-heading">
        <Icon name="globe" /> Public link
      </h3>
      {!link && !policy.publicLinks && (
        <p className="muted share-note">Your organization does not allow public links.</p>
      )}
      {!link && policy.publicLinks && (
        <div className="share-link-create">
          <p className="muted share-note">Anyone with the link can view and download this {what}, without signing in.</p>
          <div className="share-link-row">
            <select aria-label="Link expiry" value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
              {EXPIRY_OPTIONS.map((o, i) => (
                <option key={o.label} value={i}>
                  {o.label}
                </option>
              ))}
            </select>
            <button className="btn" disabled={busy} onClick={() => onSet(expiresAt())}>
              <Icon name="link" /> Create link
            </button>
          </div>
        </div>
      )}
      {link && (
        <div className="share-link-existing">
          <div className="invite-link">
            <input readOnly value={publicUrl(link.token)} aria-label="Public link" onFocus={(e) => e.target.select()} />
            <CopyButton text={publicUrl(link.token)} />
          </div>
          <p className={link.active ? 'muted share-note' : 'share-warning'}>
            {!policy.publicLinks
              ? 'This link does not work: your organization has turned off public links.'
              : link.expiresAt && !link.active
                ? `This link expired on ${formatDate(link.expiresAt)}.`
                : link.expiresAt
                  ? `Anyone with the link can view until ${formatDate(link.expiresAt)}.`
                  : 'Anyone with the link can view. It does not expire.'}
            {link.createdBy && ` Created by ${link.createdBy.name}.`}
          </p>
          <div className="share-link-row">
            {policy.publicLinks && (
              <>
                <select aria-label="Link expiry" value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
                  {EXPIRY_OPTIONS.map((o, i) => (
                    <option key={o.label} value={i}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <button className="btn btn-small" disabled={busy} onClick={() => onSet(expiresAt())}>
                  Update expiry
                </button>
              </>
            )}
            <button className="btn btn-small btn-danger-outline" disabled={busy} onClick={onRemove}>
              Turn off link
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
