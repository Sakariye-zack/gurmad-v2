import React from 'react';
import { useComplaintCounts } from '../hooks/useComplaints.js';
import { useI18n } from '../i18n/I18nContext.jsx';

// Sidebar count next to "Complaints": for a manager / admin the escalated
// complaints waiting for a decision, for a cashier the open complaints of
// his Sub Zones. Shows nothing while loading, on error or when zero.
export default function ComplaintsBadge() {
  const { t } = useI18n();
  const { data } = useComplaintCounts();
  const n = data?.count || 0;
  if (n < 1) return null;
  const label = data.kind === 'escalated' ? t('ca.badge.escalated', undefined, { n }) : t('ca.badge.open', undefined, { n });
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      style={{
        marginLeft: 'auto', minWidth: '20px', height: '20px', padding: '0 6px', borderRadius: '10px', display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', background: data.kind === 'escalated' ? 'var(--danger)' : 'var(--warning)',
        color: data.kind === 'escalated' ? '#fff' : 'var(--on-warning, #1a1a1a)', fontSize: '11px', fontWeight: 800,
      }}
    >
      {n > 99 ? '99+' : n}
    </span>
  );
}
