import React from 'react';
import { UserCheck, ArrowRight } from 'lucide-react';
import { Card, Button } from '../components/ui/index.js';
import { usePendingCustomerCount } from '../hooks/useCustomerRegistration.js';
import { useI18n } from '../i18n/I18nContext.jsx';

// Dashboard counter: collector registrations waiting for approval, scoped
// server-side to this user (cashier: his Sub Zones; gudoomiye: district).
// Kept separate from every "active customers" figure on purpose.
export default function PendingCustomersCard({ navigate }) {
  const { t } = useI18n();
  const { data: n, isLoading, isError } = usePendingCustomerCount();
  if (isError) return null;
  const waiting = typeof n === 'number' && n > 0;
  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '14px 16px', flexWrap: 'wrap' }}>
        <UserCheck size={22} color={waiting ? 'var(--warning)' : 'var(--text-muted)'} aria-hidden="true" />
        <div style={{ flex: 1, minWidth: '180px' }}>
          <div style={{ fontWeight: 800, fontSize: '14px' }}>{t('cr.dash.title')}</div>
          <div style={{ fontSize: '13px', color: 'var(--text-muted)' }} aria-live="polite">
            {isLoading ? t('common.loading') : waiting ? t('cr.pending.counter', undefined, { n }) : t('cr.dash.none')}
          </div>
        </div>
        {waiting && <Button variant="secondary" icon={ArrowRight} onClick={() => navigate('/customers/pending')} style={{ minHeight: '44px' }}>{t('cr.dash.open')}</Button>}
      </div>
    </Card>
  );
}
