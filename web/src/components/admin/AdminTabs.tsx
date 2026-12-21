import type { AdminTab } from '../../hooks/useHashLocation';
import { Icon, type IconName } from '../Icon';

const TABS: { id: AdminTab; label: string; icon: IconName }[] = [
  { id: 'members', label: 'Members & groups', icon: 'users' },
  { id: 'structure', label: 'Structure', icon: 'building' },
  { id: 'chart', label: 'Org chart', icon: 'users' },
];

/** Sections of the organization settings; each has its own URL. */
export function AdminTabs({ tab, onChange }: { tab: AdminTab; onChange: (tab: AdminTab) => void }) {
  return (
    <nav className="admin-tabs" role="tablist" aria-label="Organization settings">
      {TABS.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={tab === t.id}
          className={`admin-tab ${tab === t.id ? 'selected' : ''}`}
          onClick={() => onChange(t.id)}
        >
          <Icon name={t.icon} /> {t.label}
        </button>
      ))}
    </nav>
  );
}
