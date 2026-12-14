import React from 'react';
import { Landmark } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { StatCard } from '../../components/ui/index.js';
import { fmtMoney } from '../../lib/money.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useFinanceOverview } from '../../hooks/useFinanceLedger.js';
import { Skeleton } from './FinanceBits.jsx';

// Dashboard strip for admin + Head of Finance only (the caller wraps it in a
// RoleGate and the server refuses everyone else). A failed load shows nothing
// rather than a wrong zero: the dashboard must keep working without it.
export default function DashboardFinanceCards() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const q = useFinanceOverview();
  const d = q.data?.data;
  const label = { fontSize: '12px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', display: 'block', marginBottom: '10px' };
  if (q.error) return null;
  return (
    <section aria-label={t('fin3.dash.title')} style={{ marginBottom: '24px' }}>
      <span style={label}>{t('fin3.dash.title')}</span>
      {q.isLoading || !d ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '16px' }} aria-busy="true">{[0, 1, 2, 3].map((i) => <Skeleton key={i} h={92} />)}</div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '16px' }}>
          <StatCard label={`${t('fin3.dash.balance')} · USD`} value={fmtMoney(d.balances.USD, 'USD')} icon={Landmark} onClick={() => navigate('/finance')} />
          <StatCard label={`${t('fin3.dash.balance')} · SLSH`} value={fmtMoney(d.balances.SLSH, 'SLSH')} accent="var(--info)" onClick={() => navigate('/finance')} />
          <StatCard label={t('fin3.dash.monthIncome')} value={fmtMoney(d.month?.USD?.income ?? 0, 'USD')} sub={`+ ${fmtMoney(d.month?.SLSH?.income ?? 0, 'SLSH')}`} accent="var(--success)" onClick={() => navigate('/finance/ledger')} />
          <StatCard label={t('fin3.dash.monthExpenses')} value={fmtMoney(d.month?.USD?.expenses ?? 0, 'USD')} sub={`+ ${fmtMoney(d.month?.SLSH?.expenses ?? 0, 'SLSH')}`} accent="var(--danger)" onClick={() => navigate('/finance/expenses')} />
          {(d.awaiting_second.expenses.count + d.awaiting_second.other_income.count) > 0 && (
            <StatCard label={t('fin3.awaiting')} value={d.awaiting_second.expenses.count + d.awaiting_second.other_income.count} accent="var(--warning)" onClick={() => navigate('/finance/expenses')} />
          )}
        </div>
      )}
    </section>
  );
}
