import React, { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { Wallet2, Hourglass, UserCheck, MessageSquareWarning, Banknote, Plus, Landmark, CheckCircle2, XCircle } from 'lucide-react';
import { PageHeader, Button, LoadingState, ErrorState, ConfirmDialog, useToast } from '../../components/ui/index.js';
import { useCashouts, useCashoutSummary, useAcknowledgeLevel2, useDisputeLevel2 } from '../../hooks/useCashouts.js';
import { useAuth } from '../../auth/AuthContext.jsx';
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
  const toFinance = useCashouts({ level: '2' });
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

      <HandToFinance query={toFinance} summary={s?.handing_over} />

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
        {!isLoading && !error && rows.length > 0 && (<>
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
          <div className="co-cards">
            {rows.map((co) => (
              <button type="button" key={co.id} className="co-mcard" onClick={() => navigate(`/financial/cashouts/${co.id}`)}>
                <div className="row">
                  <span className="co-num">{co.cashout_number}</span>
                  <span className="co-money" style={{ fontWeight: 800 }}>{co.breakdown?.totals ? fmtPair({ USD: co.breakdown.totals.USD.actual, SLSH: co.breakdown.totals.SLSH.actual }, fmtMoney(0, 'USD')) : '—'}</span>
                </div>
                <div className="co-period" style={{ marginTop: '6px' }}>{fmtDate(co.period_start)} – {fmtDate(co.period_end)} · {co.cashier_name || co.cashier_username || `#${co.cashier_id}`}</div>
                <div className="chips">
                  <LevelChip cashout={co} /><AckChip cashout={co} />
                  {co.status === 'rejected' || co.status === 'voided' ? <span className="co-muted">{t(`status.${co.status}`)}</span> : null}
                </div>
              </button>
            ))}
          </div>
        </>)}
      </div>

      <CashoutFormModal open={form} prefill={{ level: 1 }} onClose={() => setForm(false)} />
    </div>
  );
}

// Phase 3 — what the cashier hands to the Head of Finance. Finance counts it
// and creates the cashout; the cashier confirms (or disputes) the counted
// amounts here, then a second finance officer confirms the receipt.
function HandToFinance({ query, summary }) {
  const { t } = useI18n();
  const rows = (query.data?.data || []).filter((c) => c.dual_control === true);
  const h = summary || { awaiting_my_confirmation: 0, awaiting_second_confirmation: 0, disputed: 0, approved: 0 };
  return (
    <section className="co-card" aria-labelledby="ho2-section-title" style={{ marginBottom: '16px' }}>
      <div className="co-card-head">
        <h3 id="ho2-section-title"><Landmark size={16} color="var(--brand-ink)" aria-hidden="true" /> {t('ho2.cashier.sectionTitle')}</h3>
        <span className="co-note">{t('ho2.cashier.sectionHint')}</span>
      </div>
      <div className="co-stats" style={{ padding: '0 12px' }}>
        <div className="co-stat" style={{ '--accent-c': 'var(--warning)' }}>
          <span className="k">{t('ho2.cashier.awaitingMine')}</span><span className="v">{h.awaiting_my_confirmation}</span><span className="s">{t('ho2.cashier.awaitingMineHint')}</span>
        </div>
        <div className="co-stat" style={{ '--accent-c': 'var(--info)' }}>
          <span className="k">{t('ho2.cashier.awaitingSecond')}</span><span className="v">{h.awaiting_second_confirmation}</span><span className="s">{t('ho2.cashier.awaitingSecondHint')}</span>
        </div>
        <div className="co-stat" style={{ '--accent-c': 'var(--danger)' }}>
          <span className="k">{t('ho.chip.disputed')}</span><span className="v">{h.disputed}</span><span className="s">{t('ho2.cashier.disputedHint')}</span>
        </div>
      </div>
      {query.isLoading && <LoadingState label={t('common.loading')} />}
      {query.error && <ErrorState message={query.error.message} onRetry={query.refetch} />}
      {!query.isLoading && !query.error && rows.length === 0 && <div className="co-empty">{t('ho2.cashier.empty')}</div>}
      {rows.length > 0 && (
        <ul className="co-list" style={{ listStyle: 'none', margin: 0, padding: '8px 12px 12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {rows.map((co) => <FinanceHandoverRow key={co.id} co={co} />)}
        </ul>
      )}
    </section>
  );
}

function FinanceHandoverRow({ co }) {
  const { t } = useI18n();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const ack = useAcknowledgeLevel2(co.id);
  const dispute = useDisputeLevel2(co.id);
  const [dlg, setDlg] = useState(null); // 'confirm' | 'dispute'
  const [note, setNote] = useState('');
  const totals = { USD: Number(co.breakdown?.totals?.USD?.actual || 0), SLSH: Number(co.breakdown?.totals?.SLSH?.actual || 0) };
  const amt = fmtPair(totals, fmtMoney(0, 'USD'));
  const waiting = co.status === 'pending' && co.ack_status === 'pending';
  async function confirm() {
    try { await ack.mutateAsync(totals); toast.success(t('ho2.cashier.confirmed')); setDlg(null); }
    catch (err) { toast.error(err.message || t('common.somethingWrong')); }
  }
  async function sendDispute() {
    if (note.trim().length < 5) { toast.error(t('ho.err.validation')); return; }
    try { await dispute.mutateAsync(note.trim()); toast.success(t('ho2.cashier.disputed')); setDlg(null); setNote(''); }
    catch (err) { toast.error(err.message || t('common.somethingWrong')); }
  }
  return (
    <li className="co-mcard" style={{ display: 'flex', flexDirection: 'column', gap: '8px', cursor: 'default' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="co-linkbtn" onClick={() => navigate(`/financial/cashouts/${co.id}`)} style={{ fontWeight: 800 }}>{co.cashout_number}</button>
        <span className="co-money" style={{ fontWeight: 800 }} aria-label={t('ho2.cashier.counted')}>{amt}</span>
      </div>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
        <LevelChip cashout={co} /><AckChip cashout={co} viewerId={user?.id} />
        {(co.status === 'rejected' || co.status === 'voided') && <span className="co-muted">{t(`status.${co.status}`)}</span>}
      </div>
      <div className="co-period">{fmtDate(co.period_start)} – {fmtDate(co.period_end)} · {t('ho2.cashier.counted')}</div>
      {waiting && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button icon={CheckCircle2} onClick={() => setDlg('confirm')}>{t('ho2.cashier.confirm')}</Button>
          <Button variant="danger" icon={XCircle} onClick={() => { setNote(''); setDlg('dispute'); }}>{t('ho2.cashier.dispute')}</Button>
        </div>
      )}
      <ConfirmDialog open={dlg === 'confirm'} onClose={() => setDlg(null)} onConfirm={confirm} title={t('ho2.cashier.confirmTitle')}
        confirmLabel={t('ho2.cashier.confirmYes')} isLoading={ack.isPending}
        message={<p style={{ margin: 0 }}>{t('ho2.cashier.confirmBody', undefined, { amt })}</p>} />
      <ConfirmDialog open={dlg === 'dispute'} onClose={() => setDlg(null)} onConfirm={sendDispute} title={t('ho2.cashier.disputeTitle')} danger
        confirmLabel={t('ho2.cashier.disputeYes')} isLoading={dispute.isPending}
        message={<div>
          <p style={{ margin: '0 0 8px' }}>{t('ho2.cashier.disputeBody')}</p>
          <label htmlFor={`ho2-note-${co.id}`} className="co-note" style={{ fontWeight: 700 }}>{t('ho2.cashier.disputeNote')}</label>
          <textarea id={`ho2-note-${co.id}`} className="co-input" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' }} />
        </div>} />
    </li>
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
