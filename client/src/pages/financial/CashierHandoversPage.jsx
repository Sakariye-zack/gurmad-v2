import React, { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { Wallet2, Hourglass, UserCheck, MessageSquareWarning, Banknote, Plus } from 'lucide-react';
import { PageHeader, Button, LoadingState, ErrorState } from '../../components/ui/index.js';
import { useCashouts, useCashoutSummary } from '../../hooks/useCashouts.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { fmtDate } from './financeUtils.js';
import { fmtMoney, fmtPair, CURRENCIES, METHODS } from './cashoutUtils.js';
import { Person } from './CashoutBits.jsx';
import { LevelChip, AckChip } from './HandoverBits.jsx';
import CashoutFormModal from './CashoutFormModal.jsx';
import './cashout.css';

// The Cashier's (Group leader's) Cashout page: ONLY the level-1 collector
// handovers he received — never a level-2 cashout, never an approval (the
// server enforces both; there is no approve / reject / void control here).
// "Cash I hold" = approved handovers not yet taken into a level-2 cashout.
const CHIPS = [
  { key: 'all', filter: {} },
  { key: 'pending', filter: { status: 'pending', ack_status: 'pending' } },
  { key: 'acknowledged', filter: { status: 'pending', ack_status: 'acknowledged' } },
  { key: 'disputed', filter: { status: 'pending', ack_status: 'disputed' } },
  { key: 'approved', filter: { status: 'approved' } },
];

export default function CashierHandoversPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [chip, setChip] = useState('all');
  const [form, setForm] = useState(false);
  const filter = CHIPS.find((c) => c.key === chip).filter;
  const { data, isLoading, error, refetch } = useCashouts({ level: '1', ...filter });
  const summary = useCashoutSummary();
  const rows = data?.data || [];
  const s = summary.data?.data;

  return (
    <div>
      <PageHeader
        icon={Wallet2}
        title={t('nav.cashout')}
        subtitle={t('ho.cashier.subtitle')}
        actions={<Button icon={Plus} onClick={() => setForm(true)}>{t('ho.cashier.new')}</Button>}
      />

      <div className="co-stats">
        <div className="co-stat" style={{ '--accent-c': 'var(--brand)' }}>
          <span className="k"><Banknote size={14} aria-hidden="true" /> {t('ho.cashier.cashIHold')}</span>
          <span className="v">{s ? fmtMoney(s.cash_i_hold.USD.total, 'USD') : '—'}</span>
          <span className="s">{s ? `+ ${fmtMoney(s.cash_i_hold.SLSH.total, 'SLSH')}` : ''}</span>
        </div>
        <button type="button" className="co-stat" style={{ '--accent-c': 'var(--warning)' }} aria-pressed={chip === 'pending'} onClick={() => setChip(chip === 'pending' ? 'all' : 'pending')}>
          <span className="k"><Hourglass size={14} aria-hidden="true" /> {t('ho.chip.pending')}</span>
          <span className="v">{s ? s.awaiting_ack : '—'}</span>
          <span className="s">{t('ho.cashier.awaitingHint')}</span>
        </button>
        <button type="button" className="co-stat" style={{ '--accent-c': 'var(--success)' }} aria-pressed={chip === 'acknowledged'} onClick={() => setChip(chip === 'acknowledged' ? 'all' : 'acknowledged')}>
          <span className="k"><UserCheck size={14} aria-hidden="true" /> {t('ho.chip.acknowledged')}</span>
          <span className="v">{s ? s.awaiting_approval : '—'}</span>
          <span className="s">{t('ho.cashier.ackHint')}</span>
        </button>
        <button type="button" className="co-stat" style={{ '--accent-c': 'var(--danger)' }} aria-pressed={chip === 'disputed'} onClick={() => setChip(chip === 'disputed' ? 'all' : 'disputed')}>
          <span className="k"><MessageSquareWarning size={14} aria-hidden="true" /> {t('ho.chip.disputed')}</span>
          <span className="v">{s ? s.disputed : '—'}</span>
          <span className="s">{t('ho.cashier.disputedHint')}</span>
        </button>
      </div>

      {s && <CashIHold hold={s.cash_i_hold} />}

      <div className="co-chiprow" role="group" aria-label={t('common.status')}>
        {CHIPS.map((c) => (
          <button key={c.key} type="button" className="co-fchip" aria-pressed={chip === c.key} onClick={() => setChip(c.key)}>
            {c.key === 'all' ? t('co2.list.all') : t(`ho.chip.${c.key}`)}
          </button>
        ))}
      </div>

      <div className="co-card">
        {isLoading && <LoadingState label={t('common.loading')} />}
        {error && <ErrorState message={error.message} onRetry={refetch} />}
        {!isLoading && !error && rows.length === 0 && (
          <div className="co-empty">{t('ho.cashier.empty')} <Link to="/financial/my-collectors">{t('ho.cashier.goCollectors')}</Link></div>
        )}
        {!isLoading && !error && rows.length > 0 && (
          <div className="co-table-wrap">
            <table className="co-table">
              <thead>
                <tr><th>{t('fin.cashout_no')}</th><th>{t('ho.card.collector')}</th><th className="r">{t('co2.received')}</th><th>{t('common.status')}</th></tr>
              </thead>
              <tbody>
                {rows.map((co) => (
                  <tr key={co.id} onClick={() => navigate(`/financial/cashouts/${co.id}`)}>
                    <td><div className="co-num">{co.cashout_number}</div><div className="co-period">{fmtDate(co.period_start)} – {fmtDate(co.period_end)}</div></td>
                    <td><Person small name={co.cashier_name || co.cashier_username || `#${co.cashier_id}`} id={co.cashier_id} sub={co.zone_name} /></td>
                    <td className="r co-money">{co.breakdown?.totals ? fmtPair({ USD: co.breakdown.totals.USD.actual, SLSH: co.breakdown.totals.SLSH.actual }, fmtMoney(0, 'USD')) : '—'}</td>
                    <td><span style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}><LevelChip cashout={co} /><AckChip cashout={co} />{co.status === 'rejected' || co.status === 'voided' ? <span className="co-muted">{t(`status.${co.status}`)}</span> : null}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <CashoutFormModal open={form} prefill={{ level: 1 }} onClose={() => setForm(false)} />
    </div>
  );
}

function CashIHold({ hold }) {
  const { t } = useI18n();
  const any = CURRENCIES.some((c) => hold[c].total > 0);
  if (!any) return null;
  return (
    <div className="co-card" aria-labelledby="ho-hold-title" style={{ marginBottom: '16px' }}>
      <div className="co-card-head"><h3 id="ho-hold-title">{t('ho.cashier.cashIHold')}</h3><span className="co-note">{t('ho.cashier.cashIHoldHint')}</span></div>
      <div className="co-table-wrap">
        <table className="co-table">
          <thead><tr><th>{t('co2.method')}</th>{CURRENCIES.map((c) => <th key={c} className="r">{c}</th>)}</tr></thead>
          <tbody>
            {METHODS.map((m) => (
              <tr key={m}><td>{t(`co2.m.${m}`)}</td>{CURRENCIES.map((c) => <td key={c} className="r co-money">{fmtMoney(hold[c][m], c)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
