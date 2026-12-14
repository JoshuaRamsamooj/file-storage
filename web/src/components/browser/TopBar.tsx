import type { ReactNode } from 'react';
import { Icon } from '../Icon';

/** The app's top bar, used by every page: brand, search, and page-specific controls on the right. */
export function TopBar({
  subtitle,
  search,
  children,
}: {
  /** Shown next to the brand (e.g. the organization). */
  subtitle?: string;
  /** null keeps the space but hides the box (pages without search). */
  search: { value: string; onChange: (v: string) => void; placeholder: string } | null;
  children?: ReactNode;
}) {
  return (
    <header className="topbar">
      <div className="brand">
        <Icon name="folder" size={20} className="icon-folder" /> File Storage
        {subtitle && <span className="brand-org muted" title={subtitle}>{subtitle}</span>}
      </div>
      <div className={`search ${search ? '' : 'invisible'}`} aria-hidden={!search || undefined}>
        <Icon name="search" />
        <input
          type="search"
          placeholder={search?.placeholder}
          aria-label="Search"
          value={search?.value ?? ''}
          onChange={(e) => search?.onChange(e.target.value)}
          tabIndex={search ? undefined : -1}
        />
      </div>
      <div className="topbar-end">{children}</div>
    </header>
  );
}
