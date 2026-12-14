import { useEffect, useRef, useState } from 'react';
import { hasActiveUploads } from '../../upload';
import { useAuth, useCurrentUser } from './AuthProvider';

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '?';

export function UserMenu() {
  const user = useCurrentUser();
  const { signOut } = useAuth();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const onSignOut = () => {
    if (hasActiveUploads() && !window.confirm('Uploads are in progress. Signing out pauses them; you can resume after signing in again. Sign out?')) {
      return;
    }
    void signOut();
  };

  return (
    <div className="user-menu" ref={ref}>
      <button className="avatar-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={user.email}>
        <span className="avatar" aria-hidden="true">{initials(user.name)}</span>
        <span className="user-name">{user.name}</span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <div className="menu-header">
            <strong>{user.name}</strong>
            <span className="muted">{user.email}</span>
            <span className="muted">
              {user.organization.name} · {user.role === 'admin' ? 'Admin' : 'Member'}
            </span>
          </div>
          {user.role === 'admin' && (
            <button
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                window.location.hash = '#/admin';
              }}
            >
              Organization settings
            </button>
          )}
          <button role="menuitem" className="menu-item" onClick={onSignOut}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
