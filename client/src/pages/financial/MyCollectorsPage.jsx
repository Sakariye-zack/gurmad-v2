import React, { useState } from 'react';
import { UserCircle2, HandCoins, AlertTriangle, CalendarDays } from 'lucide-react';
import { PageHeader, Button, LoadingState, ErrorState, Modal, useToast } from '../../components/ui/index.js';
import { useMyCollectors, useResolveUnapplied } from '../../hooks/useCashouts.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { fmtDate, fmtDateTime } from './financeUtils.js';
import { fmtMoney, fmtPair, ageDays } from './cashoutUtils.js';
import { Person, Chip } from './CashoutBits.jsx';
import CashoutFormModal from './CashoutFormModal.jsx';
import './cashout.css';
import './myCollectors.css';

// Collector money chain, phase 2 — "My collectors" (Cashier / Group leader).
// READ-ONLY apart from two explicit actions: "Hand over / Cash out" (opens
// the New Cashout form in level-1 mode) and "Resolve" on an unapplied item
// (an endpoint that already exists, scope-checked server side). Every figure
// is computed by the server for HIS scope only (lib/myCollectors.js).
const BUCKETS = ['0_30', '31_60', '61_90', '90_plus'];
const localToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };

export default function MyCollectorsPage() {
  const { t } = useI18n();
  const toast = useToast();
  const [range, setRange] = useState({ from: '', to: '' });
  const { data, isLoading, error, refetch } = useMyCollectors({ dateFrom: range.from || undefined, dateTo: range.to || undefined });
  const resolve = useResolveUnapplied();
  const [form, setForm] = useState(null);
  const [open, setOpen] = useState(null);
  const [note, setNote] = useState('');
  const d = data?.data;
  const collectors = d?.collectors || [];

  const startHandover = (c) => {
    const oldest = c.to_hand_over.oldest_at ? new Date(new Date(c.to_hand_over.oldest_at).getTime() - 1000) : localToday();
    setForm({ level: 1, cashierId: c.collector_id, periodStart: oldest, periodEnd: new Date() });
  };
  const submitResolve = async () => {
    try {
      await resolve.mutateAsync({ id: open.id, note: note.trim() });
      toast.success(t('co2.ua.resolved'));
      setOpen(null); setNote('');
    } catch (err) {
      toast.error(err.message);
    }
  };

  return (
    <div>
      <PageHeader icon={UserCircle2} title={t('nav.myCollectors')} subtitle={t('ho.mc.subtitle')} />
      <div className="co-filters">
        <label className="co-field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <CalendarDays size={15} aria-hidden="true" /><span>{t('co2.list.from')}</span>
          <input type="date" className="co-input" value={range.from} max={range.to || undefined} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} />
        </label>
        <label className="co-field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <span>{t('co2.list.to')}</span>
          <input type="date" className="co-input" value={range.to} min={range.from || undefined} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} />
        </label>
        {(range.from || range.to) && <Button variant="secondary" onClick={() => setRange({ from: '', to: '' })}>{t('co2.list.clear')}</Button>}
      </div>

      {isLoading && <LoadingState label={t('common.loading')} />}
      {error && <ErrorState message={error.message} onRetry={refetch} />}
      {!isLoading && !error && collectors.length === 0 && <div className="co-card"><div className="co-empty">{t('ho.mc.empty')}</div></div>}

      <div className="mc-grid">
        {collectors.map((c) => (
          <section key={c.collector_id} className="co-card mc-card" aria-labelledby={`mc-${c.collector_id}`}>
            <div className="co-card-head">
              <h3 id={`mc-${c.collector_id}`} style={{ margin: 0 }}>
                <Person name={c.name} id={c.collector_id} sub={[c.subzones, c.is_active ? null : t('ho.mc.inactive')].filter(Boolean).join(' · ')} />
              </h3>
              <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                {c.handovers.pending > 0 && <Chip tone="warning">{t('ho.mc.pendingN', undefined, { n: c.handovers.pending })}</Chip>}
                {c.handovers.disputed > 0 && <Chip tone="danger">{t('ho.mc.disputedN', undefined, { n: c.handovers.disputed })}</Chip>}
              </span>
            </div>
            <div className="co-card-body mc-body">
              <div className="mc-two">
                <Figure label={t('ho.mc.today')} value={c.collected_today} />
                <Figure label={t('ho.mc.period', undefined, { from: fmtDate(d.period.from), to: fmtDate(d.period.to) })} value={c.collected_period} />
              </div>

              <div>
                <div className="mc-h">{t('ho.mc.toHandOver')}</div>
                <dl className="mc-dl">
                  <dt>{t('ho.mc.cash')}</dt><dd>{fmtPair(c.to_hand_over.cash, fmtMoney(0, 'USD'))}</dd>
                  <dt>{t('ho.mc.elecConfirmed')}</dt><dd>{fmtPair(c.to_hand_over.electronic_confirmed, fmtMoney(0, 'USD'))}</dd>
                  <dt>{t('ho.mc.elecUnconfirmed')}</dt>
                  <dd className={c.to_hand_over.electronic_unconfirmed.count > 0 ? 'co-old' : undefined}>
                    {fmtPair(c.to_hand_over.electronic_unconfirmed, fmtMoney(0, 'USD'))}{c.to_hand_over.electronic_unconfirmed.count > 0 ? ` (${c.to_hand_over.electronic_unconfirmed.count})` : ''}
                  </dd>
                  <dt>{t('ho.mc.unapplied')}</dt>
                  <dd className={c.to_hand_over.unapplied.count > 0 ? 'co-old' : undefined}>
                    {fmtPair(c.to_hand_over.unapplied.amounts, fmtMoney(0, 'USD'))}{c.to_hand_over.unapplied.count > 0 ? ` (${c.to_hand_over.unapplied.count})` : ''}
                  </dd>
                </dl>
                {c.to_hand_over.oldest_at && <div className="co-unc-meta" title={fmtDateTime(c.to_hand_over.oldest_at)}>{t('co2.unc.oldest', undefined, { d: ageDays(c.to_hand_over.oldest_at) })}</div>}
              </div>

              {c.unapplied_items.length > 0 && (
                <div>
                  <div className="mc-h"><AlertTriangle size={13} aria-hidden="true" /> {t('ho.mc.unappliedItems')}</div>
                  <ul className="mc-list">
                    {c.unapplied_items.map((u) => (
                      <li key={u.id}>
                        <span><b>{fmtMoney(u.amount, u.currency)}</b> · {u.customer_name || t('co2.ua.unknownCustomer')} · {u.method}{u.reference_code ? ` ${u.reference_code}` : ''}<br /><span className="co-muted">{u.reject_code} · {fmtDateTime(u.captured_at || u.created_at)}</span></span>
                        {u.in_handover
                          ? <Chip tone="info" flat>{t('ho.mc.inHandover')}</Chip>
                          : <Button variant="secondary" onClick={() => { setOpen({ ...u, collector_name: c.name }); setNote(''); }}>{t('co2.ua.resolve')}</Button>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div>
                <div className="mc-h">{t('ho.mc.customersDue')}</div>
                <dl className="mc-dl">
                  <dt>{t('ho.mc.totalDue')}</dt><dd>{fmtPair(c.customers_due.total_due, fmtMoney(0, 'USD'))}</dd>
                  <dt>{t('ho.mc.customersOwing')}</dt><dd>{c.customers_due.debts.customers_owing}</dd>
                  <dt>{t('ho.mc.debtsOutstanding')}</dt><dd>{fmtPair(c.customers_due.debts.outstanding, fmtMoney(0, 'USD'))} ({c.customers_due.debts.open_count})</dd>
                </dl>
                <table className="mc-aging">
                  <caption className="mc-sr">{t('ho.mc.aging')}</caption>
                  <thead><tr><th scope="col">{t('ho.mc.aging')}</th>{BUCKETS.map((b) => <th key={b} scope="col" className="r">{t(`ho.mc.age.${b}`)}</th>)}</tr></thead>
                  <tbody>
                    {['USD', 'SLSH'].map((cur) => (
                      <tr key={cur}><th scope="row">{cur}</th>{BUCKETS.map((b) => <td key={b} className="r co-money">{fmtMoney(c.customers_due.debts.aging[cur][b] || 0, cur)}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div>
                <div className="mc-h">{t('ho.mc.shortages')} {c.shortages.unpaid_count > 0 && <Chip tone="danger" flat>{t('ho.mc.unpaidN', undefined, { n: c.shortages.unpaid_count, amt: fmtMoney(c.shortages.unpaid_total_usd, 'USD') })}</Chip>}</div>
                {c.shortages.history.length === 0
                  ? <div className="co-muted">{t('ho.mc.noShortages')}</div>
                  : (
                    <ul className="mc-list">
                      {c.shortages.history.map((s) => (
                        <li key={s.id}>
                          <span>{s.cashout_number} · {fmtDate(s.created_at)}<br /><span className="co-muted">{s.reason}</span></span>
                          <span className="co-money co-neg">{fmtMoney(s.shortage_amount, 'USD')} · {s.status}</span>
                        </li>
                      ))}
                    </ul>
                  )}
              </div>

              <div className="mc-foot">
                <Button icon={HandCoins} onClick={() => startHandover(c)} disabled={!c.is_active}>{t('ho.mc.handOver')}</Button>
              </div>
            </div>
          </section>
        ))}
      </div>

      <CashoutFormModal open={!!form} prefill={form} onClose={() => setForm(null)} />
      <Modal
        open={!!open}
        onClose={() => setOpen(null)}
        title={t('co2.ua.resolveTitle')}
        footer={(<>
          <Button variant="secondary" onClick={() => setOpen(null)}>{t('common.cancel')}</Button>
          <Button onClick={submitResolve} disabled={resolve.isPending || note.trim().length < 5}>{t('co2.ua.resolve')}</Button>
        </>)}
      >
        {open && <p style={{ marginTop: 0 }}>{open.collector_name} · {fmtMoney(open.amount, open.currency)} · {open.reject_code}</p>}
        <label htmlFor="mc-ua-note" style={{ fontWeight: 700, fontSize: 13 }}>{t('co2.ua.note')}</label>
        <textarea id="mc-ua-note" className="co-input" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} style={{ width: '100%', marginTop: 6 }} placeholder={t('co2.ua.notePlaceholder')} />
      </Modal>
    </div>
  );
}

function Figure({ label, value }) {
  return (
    <div className="mc-fig">
      <div className="mc-k">{label}</div>
      <div className="mc-v">{fmtPair(value.by_currency, fmtMoney(0, 'USD'))}</div>
      <div className="co-unc-meta">{['USD', 'SLSH'].flatMap((cur) => ['cash', 'zaad', 'edahab'].map((m) => ({ cur, m, v: value.by_method[cur][m] }))).filter((x) => x.v > 0).map((x) => `${x.m} ${fmtMoney(x.v, x.cur)}`).join(' · ') || '—'}</div>
    </div>
  );
}
