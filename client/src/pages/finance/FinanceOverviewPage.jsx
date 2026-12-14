import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Landmark, Receipt, BookOpen, FileBarChart2, Hourglass } from 'lucide-react';
import { PageHeader, Button, ErrorState } from '../../components/ui/index.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import { fmtMoney } from '../../lib/money.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useFinanceOverview } from '../../hooks/useFinanceLedger.js';
import { Sparkline, Skeleton } from './FinanceBits.jsx';
import FinanceSettingsCard from './FinanceSettingsCard.jsx';
import '../financial/cashout.css';
import './finance3.css';

export function CurrencyCard({ cur, data, trend }) {
  const { t } = useI18n();
  const m = data.month?.[cur] || {};
  const bal = data.balances?.[cur] ?? 0;
  const accent = cur === 'USD' ? 'var(--brand)' : 'var(--info)';
  const points = (trend || []).map((p) => ({ label: p.date, value: Number(p[cur]?.closing ?? 0) }));
  return (
    <section className="f3-card" style={{ '--accent-c': accent }} aria-label={`${t('fin3.balance')} ${cur}`}>
      <div className="k">{t('fin3.balance')} · {cur}</div>
      <div className={`v${bal < 0 ? ' neg' : ''}`}>{fmtMoney(bal, cur)}</div>
      <Sparkline points={points} label={`${t('fin3.trend')} ${cur}`} accent={accent} />
      <div className="co-note" style={{ marginTop: 6 }}>{t('fin3.thisMonth')}</div>
      <dl className="f3-mini">
        <dt>{t('fin3.income')}</dt><dd>{fmtMoney(m.income ?? 0, cur)}</dd>
        <dt>{t('fin3.expenses')}</dt><dd>{fmtMoney(m.expenses ?? 0, cur)}</dd>
        <dt>{t('fin3.net')}</dt><dd>{fmtMoney(m.net ?? 0, cur)}</dd>
      </dl>
    </section>
  );
}

export function AwaitingBanner({ data, onClick }) {
  const { t } = useI18n();
  const e = data.awaiting_second?.expenses || { count: 0, amount_usd: 0 };
  const i = data.awaiting_second?.other_income || { count: 0, amount_usd: 0 };
  const n = e.count + i.count;
  if (!n) return null;
  return (
    <button type="button" className="f3-banner" onClick={onClick} style={{ border: 'none', width: '100%', textAlign: 'left', cursor: 'pointer' }}>
      <span><Hourglass size={15} aria-hidden="true" style={{ verticalAlign: 'middle', marginRight: 6 }} />{t('fin3.awaiting')}: {t('fin3.awaitingN', undefined, { n, amt: fmtMoney(e.amount_usd + i.amount_usd, 'USD') })}</span>
      <span className="co-note" style={{ color: 'inherit' }}>{t('fin3.awaitingHint')}</span>
    </button>
  );
}

export default function FinanceOverviewPage() {
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const isAdmin = (user?.role || '').toLowerCase() === 'admin';
  const q = useFinanceOverview();
  const d = q.data?.data;

  return (
    <div>
      <PageHeader icon={Landmark} title={t('fin3.title')} subtitle={t('fin3.subtitle')} />
      <div className="f3-links">
        <Button variant="secondary" icon={Receipt} onClick={() => navigate('/finance/expenses')}>{t('fin3.goExpenses')}</Button>
        <Button variant="secondary" icon={BookOpen} onClick={() => navigate('/finance/ledger')}>{t('fin3.goLedger')}</Button>
        <Button variant="secondary" icon={FileBarChart2} onClick={() => navigate('/finance/report')}>{t('fin3.goReport')}</Button>
      </div>
      {q.isLoading ? (
        <div className="f3-bal" aria-busy="true">{[0, 1].map((i) => <div className="f3-card" key={i}><Skeleton h={14} w="40%" /><Skeleton h={32} w="70%" style={{ margin: '10px 0' }} /><Skeleton h={64} /></div>)}</div>
      ) : q.error ? <ErrorState message={q.error.message} onRetry={q.refetch} /> : d && (
        <>
          <AwaitingBanner data={d} onClick={() => navigate('/finance/expenses')} />
          <div className="f3-bal">
            <CurrencyCard cur="USD" data={d} trend={d.trend} />
            <CurrencyCard cur="SLSH" data={d} trend={d.trend} />
          </div>
          <div className="co-note">{d.rate_note?.note || t('fin3.noRate')}</div>
        </>
      )}
      {isAdmin && <FinanceSettingsCard />}
    </div>
  );
}
