import React, { useRef, useState } from 'react';
import { BookOpen, Plus, Landmark } from 'lucide-react';
import { PageHeader, Button, ErrorState, EmptyState, Pagination, Modal, useToast } from '../../components/ui/index.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import { fmtMoney } from '../../lib/money.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useZonesList } from '../../hooks/useCustomers.js';
import { useLedger, usePostAdjustment } from '../../hooks/useFinanceLedger.js';
import { Signed, Skeleton, fmtDay, todayIso } from './FinanceBits.jsx';
import '../financial/cashout.css';
import './finance3.css';

const KINDS = ['income_cashout', 'income_other', 'expense', 'adjustment'];
const PAGE = 30;
const EMPTY = { kind: '', currency: '', zone_id: '', date_from: '', date_to: '' };

export default function LedgerPage() {
  const { t } = useI18n();
  const { user } = useAuth();
  const role = (user?.role || '').toLowerCase();
  const [filters, setFilters] = useState(EMPTY);
  const [page, setPage] = useState(1);
  const [adjusting, setAdjusting] = useState(false);
  const zones = useZonesList();
  const q = useLedger({ ...filters, page, limit: PAGE });
  const rows = q.data?.data || [];
  const total = q.data?.meta?.total || 0;
  const balances = q.data?.meta?.balances;
  const set = (patch) => { setFilters((f) => ({ ...f, ...patch })); setPage(1); };
  const anyFilter = Object.values(filters).some(Boolean);

  return (
    <div>
      <PageHeader icon={BookOpen} title={t('fin3.ledger.title')} subtitle={t('fin3.ledger.subtitle')}
        actions={role === 'admin' ? <Button icon={Plus} variant="secondary" onClick={() => setAdjusting(true)}>{t('fin3.adjust.btn')}</Button> : null} />
      {balances && (
        <div className="co-chiprow" aria-label={t('fin3.balance')}>
          <span className="co-chip info flat">{t('fin3.balance')}: {fmtMoney(balances.USD, 'USD')}</span>
          <span className="co-chip info flat">{fmtMoney(balances.SLSH, 'SLSH')}</span>
        </div>
      )}
      <div className="co-note" style={{ marginBottom: 10 }}>{t('fin3.scopeHint')}</div>
      <div className="co-filters">
        <select className="co-input" value={filters.kind} onChange={(e) => set({ kind: e.target.value })} aria-label={t('fin3.ledger.kind')}>
          <option value="">{t('fin3.ledger.allKinds')}</option>
          {KINDS.map((k) => <option key={k} value={k}>{t(`fin3.kind.${k}`)}</option>)}
        </select>
        <select className="co-input" value={filters.currency} onChange={(e) => set({ currency: e.target.value })} aria-label={t('fin3.form.currency')}>
          <option value="">{t('fin3.allCurrencies')}</option><option value="USD">USD</option><option value="SLSH">SLSH</option>
        </select>
        {(role === 'admin' || role === 'head_of_cashiers') && (
          <select className="co-input" value={filters.zone_id} onChange={(e) => set({ zone_id: e.target.value })} aria-label={t('fin3.col.district')}>
            <option value="">{t('fin3.allDistricts')}</option>
            {(zones.data?.data || []).map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
          </select>
        )}
        <input type="date" className="co-input" value={filters.date_from} onChange={(e) => set({ date_from: e.target.value })} aria-label={t('fin3.from')} title={t('fin3.from')} />
        <input type="date" className="co-input" value={filters.date_to} onChange={(e) => set({ date_to: e.target.value })} aria-label={t('fin3.to')} title={t('fin3.to')} />
      </div>
      <div className="co-card">
        {q.isLoading ? (
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }} aria-busy="true">{[0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} h={36} />)}</div>
        ) : q.error ? <ErrorState message={q.error.message} onRetry={q.refetch} /> : rows.length === 0 ? (
          <EmptyState icon={Landmark} title={anyFilter ? t('fin3.emptyFiltered') : t('fin3.empty')} />
        ) : (
          <>
            <div className="co-table-wrap">
              <table className="co-table">
                <thead><tr>
                  <th>{t('fin3.col.date')}</th><th>{t('fin3.col.type')}</th><th>{t('fin3.col.source')}</th><th>{t('fin3.col.district')}</th>
                  <th className="r">{t('fin3.col.amount')}</th><th className="r">{t('fin3.col.balance')}</th>
                </tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} style={{ cursor: 'default' }}>
                      <td>{fmtDay(r.entry_date)}{r.posted_late ? <span className="co-chip warn flat" style={{ marginLeft: 6 }} title={t('fin3.postedLate.hint')}>{t('fin3.postedLate')}</span> : null}</td>
                      <td>{t(`fin3.kind.${r.kind}`, r.kind)}</td>
                      <td>{r.source_ref || t(`fin3.src.${r.source_type}`, r.source_type)}{r.memo ? <span className="co-muted"> · {r.memo}</span> : null}</td>
                      <td>{r.zone_name || '—'}</td>
                      <td className="r"><Signed value={r.amount} currency={r.currency} /></td>
                      <td className="r co-money">{fmtMoney(r.balance_after, r.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="co-cards">
              {rows.map((r) => (
                <div key={r.id} className="co-mcard" style={{ cursor: 'default' }}>
                  <div className="row"><strong>{t(`fin3.kind.${r.kind}`, r.kind)}</strong><Signed value={r.amount} currency={r.currency} /></div>
                  <div className="co-note">{fmtDay(r.entry_date)}{r.posted_late ? ` · ${t('fin3.postedLate')}` : ''} · {r.source_ref || t(`fin3.src.${r.source_type}`, r.source_type)}</div>
                  <div className="co-note">{t('fin3.col.balance')}: {fmtMoney(r.balance_after, r.currency)}</div>
                </div>
              ))}
            </div>
            <Pagination page={page} pageSize={PAGE} total={total} onPageChange={setPage} />
          </>
        )}
      </div>
      {adjusting && <AdjustmentModal onClose={() => setAdjusting(false)} />}
    </div>
  );
}

function AdjustmentModal({ onClose }) {
  const { t } = useI18n();
  const toast = useToast();
  const post = usePostAdjustment();
  const [f, setF] = useState({ currency: 'USD', amount: '', reason: '', entry_date: todayIso() });
  const [err, setErr] = useState('');
  const busy = useRef(false);
  const n = Number(f.amount);
  const ok = f.amount.trim() !== '' && Number.isFinite(n) && n !== 0 && f.reason.trim().length >= 10 && (f.currency !== 'SLSH' || Number.isInteger(n));
  async function go(e) {
    e.preventDefault();
    if (busy.current || !ok) return;
    busy.current = true; setErr('');
    try { await post.mutateAsync({ currency: f.currency, amount: n, reason: f.reason.trim(), entry_date: f.entry_date }); toast.success(t('fin3.adjust.done')); onClose(); } catch (ex) { setErr(ex.message); } finally { busy.current = false; }
  }
  return (
    <Modal open onClose={onClose} title={t('fin3.adjust.title')} maxWidth="480px"
      footer={(<><Button variant="secondary" onClick={onClose}>{t('common.cancel')}</Button><Button type="submit" form="f3-adj" disabled={!ok || post.isPending}>{post.isPending ? t('common.working') : t('fin3.form.save')}</Button></>)}>
      <form id="f3-adj" className="co-form" onSubmit={go}>
        <div className="co-warn">{t('fin3.adjust.body')}</div>
        <div className="co-grid2">
          <label className="co-field"><span>{t('fin3.adjust.amount')}</span>
            <input className="co-input" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} autoFocus autoComplete="off" />
          </label>
          <label className="co-field"><span>{t('fin3.form.currency')}</span>
            <select className="co-input" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}><option value="USD">USD</option><option value="SLSH">SLSH</option></select>
          </label>
        </div>
        <label className="co-field"><span>{t('fin3.form.date')}</span>
          <input type="date" className="co-input" max={todayIso()} value={f.entry_date} onChange={(e) => setF({ ...f, entry_date: e.target.value })} />
        </label>
        <label className="co-field"><span>{t('fin3.adjust.reason')}</span>
          <textarea className="co-input" rows={3} maxLength={1000} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
        </label>
        {err && <div className="co-danger-box" role="alert">{err}</div>}
      </form>
    </Modal>
  );
}
