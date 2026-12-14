import React, { useState } from 'react';
import { Receipt, Plus, Search, Paperclip, Coins } from 'lucide-react';
import { PageHeader, Button, ErrorState, EmptyState, Pagination } from '../../components/ui/index.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import { fmtMoney } from '../../lib/money.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useZonesList } from '../../hooks/useCustomers.js';
import { useMovements, useFinanceMeta } from '../../hooks/useFinanceLedger.js';
import { StatusChip, Skeleton, fmtDay } from './FinanceBits.jsx';
import { NewMovementModal, SecondConfirmDialog, VoidDialog, MovementDetailModal } from './MovementDialogs.jsx';
import '../financial/cashout.css';
import './finance3.css';

const STATUSES = ['pending_second', 'recorded', 'confirmed', 'voided'];
const PAGE = 20;
const EMPTY = { q: '', status: '', category_id: '', currency: '', zone_id: '', date_from: '', date_to: '' };

// One page for both money-in-by-hand (other income) and money-out (expenses);
// the tab decides the API path. Gudoomiye sees his district read-only.
export default function ExpensesPage() {
  const { t, lang } = useI18n();
  const { user } = useAuth();
  const role = (user?.role || '').toLowerCase();
  const canWrite = role === 'admin' || role === 'head_of_cashiers';
  const [tab, setTab] = useState('expenses');
  const [filters, setFilters] = useState(EMPTY);
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [confirmRow, setConfirmRow] = useState(null);
  const [voidRow, setVoidRow] = useState(null);
  const meta = useFinanceMeta();
  const zones = useZonesList();
  const q = filters.q.trim();
  const params = { ...filters, q: q.length >= 2 ? q : '', page, limit: PAGE };
  const list = useMovements(tab, params);
  const rows = list.data?.data || [];
  const total = list.data?.meta?.total || 0;
  const isExpense = tab === 'expenses';
  const set = (patch) => { setFilters((f) => ({ ...f, ...patch })); setPage(1); };
  const cats = meta.data?.data?.categories || [];
  const label = lang === 'so' ? 'category_name_so' : 'category_name_en';
  const anyFilter = Object.values(filters).some(Boolean);
  const switchTab = (next) => { setTab(next); setFilters(EMPTY); setPage(1); };

  return (
    <div>
      <PageHeader
        icon={Receipt}
        title={t('fin3.exp.title')}
        subtitle={t('fin3.exp.subtitle')}
        actions={canWrite ? <Button icon={Plus} onClick={() => setCreating(true)}>{isExpense ? t('fin3.exp.new') : t('fin3.inc.new')}</Button> : <span className="co-chip info flat">{t('fin3.readOnly')}</span>}
      />
      <div className="f3-tabs" role="tablist">
        {['expenses', 'other-income'].map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className="co-fchip" aria-pressed={tab === k} onClick={() => switchTab(k)}>
            {k === 'expenses' ? t('fin3.tab.expenses') : t('fin3.tab.income')}
          </button>
        ))}
      </div>

      <div className="co-filters">
        <label className="co-search">
          <Search size={15} aria-hidden="true" />
          <input className="co-input" value={filters.q} onChange={(e) => set({ q: e.target.value })} placeholder={t('fin3.search')} aria-label={t('fin3.search')} maxLength={100} />
        </label>
        {isExpense && (
          <select className="co-input" value={filters.category_id} onChange={(e) => set({ category_id: e.target.value })} aria-label={t('fin3.col.category')}>
            <option value="">{t('fin3.allCategories')}</option>
            {cats.map((c) => <option key={c.id} value={c.id}>{lang === 'so' ? c.name_so : c.name_en}</option>)}
          </select>
        )}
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
      <div className="co-chiprow">
        <button type="button" className="co-fchip" aria-pressed={!filters.status} onClick={() => set({ status: '' })}>{t('fin3.allStatuses')}</button>
        {STATUSES.map((s) => <button key={s} type="button" className="co-fchip" aria-pressed={filters.status === s} onClick={() => set({ status: filters.status === s ? '' : s })}>{t(`fin3.status.${s}`)}</button>)}
      </div>

      <div className="co-card">
        {list.isLoading ? (
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }} aria-busy="true">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} h={38} />)}</div>
        ) : list.error ? <ErrorState message={list.error.message} onRetry={list.refetch} /> : rows.length === 0 ? (
          <EmptyState icon={Coins} title={anyFilter ? t('fin3.emptyFiltered') : t('fin3.empty')} />
        ) : (
          <>
            <div className="co-table-wrap">
              <table className="co-table">
                <thead><tr>
                  <th>{t('fin3.col.number')}</th><th>{t('fin3.col.date')}</th>{isExpense && <th>{t('fin3.col.category')}</th>}
                  <th>{isExpense ? t('fin3.col.payee') : t('fin3.col.payer')}</th><th className="r">{t('fin3.col.amount')}</th><th>{t('fin3.col.status')}</th><th>{t('fin3.col.recordedBy')}</th>
                </tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} tabIndex={0} onClick={() => setOpenId(r.id)} onKeyDown={(e) => { if (e.key === 'Enter') setOpenId(r.id); }}>
                      <td className="co-num">{r.ref_number}</td>
                      <td>{fmtDay(r.expense_date || r.income_date)}</td>
                      {isExpense && <td>{r[label]}</td>}
                      <td>{r.payee ?? r.payer}{r.attachments_count > 0 && <Paperclip size={12} style={{ marginLeft: 6, verticalAlign: 'middle' }} aria-label={t('fin3.attachments', undefined, { n: r.attachments_count })} />}</td>
                      <td className="r co-money">{fmtMoney(r.amount, r.currency)}</td>
                      <td><StatusChip status={r.status} /></td>
                      <td>{r.recorded_by_name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="co-cards">
              {rows.map((r) => (
                <button key={r.id} type="button" className="co-mcard" onClick={() => setOpenId(r.id)}>
                  <div className="row"><strong>{r.payee ?? r.payer}</strong><span className="co-money">{fmtMoney(r.amount, r.currency)}</span></div>
                  <div className="co-note">{r.ref_number} · {fmtDay(r.expense_date || r.income_date)}{isExpense ? ` · ${r[label]}` : ''}</div>
                  <div className="chips"><StatusChip status={r.status} /></div>
                </button>
              ))}
            </div>
            <Pagination page={page} pageSize={PAGE} total={total} onPageChange={setPage} />
          </>
        )}
      </div>

      {creating && <NewMovementModal kind={tab} open onClose={() => setCreating(false)} />}
      {openId && <MovementDetailModal kind={tab} id={openId} onClose={() => setOpenId(null)} onConfirm={(r) => setConfirmRow(r)} onVoid={(r) => setVoidRow(r)} />}
      {confirmRow && <SecondConfirmDialog kind={tab} row={confirmRow} onClose={() => setConfirmRow(null)} />}
      {voidRow && <VoidDialog kind={tab} row={voidRow} onClose={() => setVoidRow(null)} />}
    </div>
  );
}
