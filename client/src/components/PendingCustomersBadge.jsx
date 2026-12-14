import React from 'react';
import { usePendingCustomerCount } from '../hooks/useCustomerRegistration.js';
import { useI18n } from '../i18n/I18nContext.jsx';

// Count of collector registrations waiting for this user's decision (server
// scoped). Rendered next to the "Pending customers" navigation entry; shows
// nothing while loading, on error or when nothing is waiting.
export default function PendingCustomersBadge() {
  const { t } = useI18n();
  const { data: n } = usePendingCustomerCount();
  if (!n || n < 1) return null;
  return (
    <span
      aria-label={t('cr.pending.counter', undefined, { n })}
      style={{
        marginLeft: 'auto', minWidth: '20px', height: '20px', padding: '0 6px', borderRadius: '10px', display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', background: 'var(--warning)', color: 'var(--on-warning, #1a1a1a)',
        fontSize: '11px', fontWeight: 800,
      }}
    >
      {n > 99 ? '99+' : n}
    </span>
  );
}
