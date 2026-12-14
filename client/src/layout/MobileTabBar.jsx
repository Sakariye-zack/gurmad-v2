import React from 'react';
import { NavLink } from 'react-router-dom';
import { LayoutDashboard, ClipboardList, Wallet, UserCircle2, Wallet2, MessageSquareWarning } from 'lucide-react';
import ComplaintsBadge from '../components/ComplaintsBadge.jsx';
import { useAuth } from '../auth/AuthContext.jsx';
import { useI18n } from '../i18n/I18nContext.jsx';

// Design_System.md §9: field roles get a bottom tab bar, not the sidebar —
// same component library, a different navigation shell matched to real
// single-task-on-a-phone usage context (carries forward the current
// StaffPortalApp pattern, confirmed solid in the 2026-08-31 audit).
const TABS = [
  { to: '/dashboard', label: 'Home', icon: LayoutDashboard },
  { to: '/collection-cycles', label: 'My Batch', icon: ClipboardList },
  { to: '/billing', label: 'Collect', icon: Wallet },
];

// Collector money chain, phase 2: a cashier is a field role (no sidebar), so
// the pages that make him a cashier — his collectors and his handovers —
// must be reachable from this bar. The collector keeps the original three.
const CASHIER_TABS = [
  { to: '/dashboard', label: 'Home', icon: LayoutDashboard },
  { to: '/financial/my-collectors', labelKey: 'nav.myCollectors', icon: UserCircle2 },
  { to: '/financial/cashouts', labelKey: 'nav.cashout', icon: Wallet2 },
  { to: '/collection-cycles', label: 'My Batch', icon: ClipboardList },
  { to: '/billing', label: 'Collect', icon: Wallet },
  // Phase 6: the leader handles / escalates the complaints of his Sub Zones.
  { to: '/complaints', labelKey: 'nav.complaints', icon: MessageSquareWarning, badge: 'complaints' },
];

export default function MobileTabBar() {
  const { user } = useAuth();
  const { t } = useI18n();
  const tabs = (user?.role || '').toLowerCase() === 'cashier' ? CASHIER_TABS : TABS;
  return (
    <nav style={{
      position: 'fixed', bottom: 0, left: 0, right: 0, display: 'flex',
      background: 'var(--surface)', borderTop: '1px solid var(--border)',
      padding: '8px 4px calc(8px + env(safe-area-inset-bottom, 0px))', zIndex: 50,
    }}>
      {tabs.map((tab) => (
        <NavLink
          key={tab.to}
          to={tab.to}
          style={({ isActive }) => ({
            flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px',
            position: 'relative', textDecoration: 'none', padding: '6px', color: isActive ? 'var(--brand-ink)' : 'var(--text-muted)',
          })}
        >
          <tab.icon size={20} />
          {tab.badge === 'complaints' && <span style={{ position: 'absolute', top: 0, left: '50%', marginLeft: '6px', display: 'flex' }}><ComplaintsBadge /></span>}
          <span style={{ fontSize: '11px', fontWeight: 700, textAlign: 'center' }}>{tab.labelKey ? t(tab.labelKey) : tab.label}</span>
        </NavLink>
      ))}
    </nav>
  );
}
