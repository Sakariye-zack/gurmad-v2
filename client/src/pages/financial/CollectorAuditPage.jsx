import React, { useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ShieldCheck, Download, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { PageHeader, Button, Pagination, useToast } from '../../components/ui/index.js';
import { useAuditSummary, useAuditDataset, auditExportPath, AUDIT_PAGE_SIZE } from '../../hooks/useLeaderAudit.js';
import { apiClient } from '../../lib/apiClient.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { fmtDate, fmtDateTime } from './financeUtils.js';
import { fmtMoney, fmtPair } from './cashoutUtils.js';
import { Chip } from './CashoutBits.jsx';
import './cashout.css';
import './leaderAudit.css';

// Collector money chain, phase 6 — the Cashier / Group leader's READ-ONLY audit
// of one of his collectors. Everything on this page (scope, figures, flags and
// their thresholds) is computed by the server; the page only shows it. There is
// no write action here.
const TABS = ['payments', 'reconciliation', 'debts', 'customers', 'shortages', 'flags'];
const EXPORTABLE = ['payments', 'reconciliation', 'debts', 'customers', 'shortages'];
const BUCKETS = ['0_30', '31_60', '61_90', '90_plus'];
const METHOD_FILTERS = ['cash', 'zaad', 'edahab'];
const STATUS_TONE = { recorded: 'success', reversed: 'danger', pending: 'warning', active: 'success', rejected: 'danger', unpaid: 'danger', paid: 'success' };

export default function CollectorAuditPage() {
  const { collectorId } = useParams();
  const navigate = useNavigate();
  const { t } = useI18n();
  const toast = useToast();
  const [tab, setTab] = useState('payments');
  const [range, setRange] = useState({ from: '', to: '' });
  const [filters, setFilters] = useState({});
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);
  const tabRefs = useRef({});
  const summary = useAuditSummary(collectorId, range);
  const s = summary.data?.data;

  const changeTab = (next) => { setTab(next); setFilters({}); setPage(1); };
  const setFilter = (k, v) => { setFilters((f) => ({ ...f, [k]: v })); setPage(1); };
  const onTabKey = (e) => {
    const i = TABS.indexOf(tab);
    let n = null;
    if (e.key === 'ArrowRight') n = TABS[(i + 1) % TABS.length];
    else if (e.key === 'ArrowLeft') n = TABS[(i - 1 + TABS.length) % TABS.length];
    else if (e.key === 'Home') n = TABS[0];
    else if (e.key === 'End') n = TABS[TABS.length - 1];
    if (n) { e.preventDefault(); changeTab(n); setTimeout(() => tabRefs.current[n] && tabRefs.current[n].focus(), 0); }
  };

  async function download() {
    setExporting(true);
    try {
      await apiClient.downloadAuthorizedFile(auditExportPath(collectorId, tab, range, filters), `collector-${collectorId}-${tab}.csv`);
    } catch (err) {
      toast.error(err.message || t('ca.audit.exportFailed'));
    } finally {
      setExporting(false);
    }
  }

  const flagCount = s?.flags?.length || 0;
  const critical = (s?.flags || []).some((f) => f.severity === 'critical');

  return (
    <div className="la-page">
      <button type="button" className="la-back" onClick={() => navigate('/financial/my-collectors')}>
        <ArrowLeft size={14} aria-hidden="true" /> {t('ca.audit.back')}
      </button>
      <PageHeader
        icon={ShieldCheck}
        title={s ? t('ca.audit.title', undefined, { name: s.collector.name }) : t('ca.audit.titleLoading')}
        subtitle={s ? [s.collector.subzones, t('ca.audit.period', undefined, { from: fmtDate(s.period.from), to: fmtDate(s.period.to) })].filter(Boolean).join(' · ') : t('ca.audit.subtitle')}
      />

      <div className="la-filters">
        <label>{t('co2.list.from')}
          <input type="date" className="la-input" value={range.from} max={range.to || undefined} onChange={(e) => { setRange((r) => ({ ...r, from: e.target.value })); setPage(1); }} />
        </label>
        <label>{t('co2.list.to')}
          <input type="date" className="la-input" value={range.to} min={range.from || undefined} onChange={(e) => { setRange((r) => ({ ...r, to: e.target.value })); setPage(1); }} />
        </label>
        {(range.from || range.to) && <Button variant="secondary" onClick={() => { setRange({ from: '', to: '' }); setPage(1); }}>{t('co2.list.clear')}</Button>}
        <span className="la-spacer" />
        {EXPORTABLE.includes(tab) && (
          <span className="la-csv">
            <Button icon={Download} variant="secondary" onClick={download} disabled={exporting}>{exporting ? t('ca.saving') : t('ca.audit.csv')}</Button>
          </span>
        )}
      </div>

      {summary.isError && <ErrorBox message={summary.error?.message} onRetry={() => summary.refetch()} />}
      {summary.isLoading && <Skeleton rows={2} />}
      {s && (
        <div className="la-cards" aria-label={t('ca.audit.summary')}>
          <Kpi label={t('ca.audit.kpi.collected')} value={fmtPair(s.totals.by_currency, fmtMoney(0, 'USD'))} sub={t('ca.audit.kpi.count', undefined, { n: s.totals.count })} />
          <Kpi label={t('ca.audit.kpi.outstanding')} value={fmtPair(s.outstanding_to_hand_over, fmtMoney(0, 'USD'))} />
          <Kpi label={t('ca.audit.kpi.unapplied')} value={String(s.unapplied.count)} />
          <Kpi label={t('ca.audit.kpi.visits')} value={`${s.visits.serviced} / ${s.visits.missed}`} sub={t('ca.audit.kpi.visitsHint')} />
          <Kpi label={t('ca.audit.kpi.flags')} value={String(flagCount)} bad={flagCount > 0 && critical} />
        </div>
      )}

      <div className="la-tabs" role="tablist" aria-label={t('ca.audit.tabs')} onKeyDown={onTabKey}>
        {TABS.map((id) => (
          <button
            key={id} type="button" role="tab" id={`la-tab-${id}`} aria-selected={tab === id} aria-controls={`la-panel-${id}`}
            tabIndex={tab === id ? 0 : -1} className="la-tab" ref={(el) => { tabRefs.current[id] = el; }} onClick={() => changeTab(id)}
          >
            {t(`ca.audit.tab.${id}`)}
            {id === 'flags' && flagCount > 0 && <span className="la-badge" aria-label={t('ca.audit.flagsN', undefined, { n: flagCount })}>{flagCount}</span>}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`la-panel-${tab}`} aria-labelledby={`la-tab-${tab}`} className="la-panel" tabIndex={0}>
        {tab === 'flags'
          ? <FlagsPanel loading={summary.isLoading} error={summary.isError} flags={s?.flags || []} thresholds={s?.thresholds} />
          : <DatasetPanel key={tab} collectorId={collectorId} dataset={tab} range={range} filters={filters} setFilter={setFilter} page={page} setPage={setPage} />}
      </div>
    </div>
  );
}

function Kpi({ label, value, sub, bad }) {
  return (
    <div className={`la-kpi${bad ? ' bad' : ''}`}>
      <div className="k">{label}</div>
      <div className="v">{value}</div>
      {sub && <div className="la-sub">{sub}</div>}
    </div>
  );
}

function Skeleton({ rows = 5 }) {
  const { t } = useI18n();
  return <div className="la-skel" role="status" aria-label={t('common.loading')}>{Array.from({ length: rows }, (_, i) => <span key={i} />)}</div>;
}

function ErrorBox({ message, onRetry }) {
  const { t } = useI18n();
  return (
    <div className="la-err" role="alert">
      <span>{message || t('ca.audit.loadFailed')}</span>
      <Button variant="secondary" onClick={onRetry}>{t('common.retry')}</Button>
    </div>
  );
}

// ---------------------------------------------------------------------
// Column definitions (labels come from i18n; no raw codes are shown)
// ---------------------------------------------------------------------
function useColumns(dataset) {
  const { t } = useI18n();
  return useMemo(() => {
    const cust = (r) => <span>{r.customer_name}<br /><span className="co-muted">{r.customer_number}</span></span>;
    const chip = (kind, v) => <Chip tone={STATUS_TONE[v] || 'info'} flat>{t(`ca.audit.${kind}.${v}`, v)}</Chip>;
    switch (dataset) {
      case 'payments': return [
        { key: 'date', label: t('common.date'), render: (r) => fmtDateTime(r.created_at), title: true },
        { key: 'customer', label: t('ca.col.customer'), render: cust },
        { key: 'ref', label: t('ca.audit.col.target'), render: (r) => (r.invoice_number ? t('ca.audit.invoice', undefined, { n: r.invoice_number }) : t('ca.audit.debtN', undefined, { n: r.debt_id })) },
        { key: 'method', label: t('common.method'), render: (r) => t(`co2.m.${r.method}`, r.method) },
        { key: 'amount', label: t('common.amount'), align: 'r', render: (r) => <span className="co-money">{fmtMoney(r.amount, r.currency)}</span> },
        { key: 'status', label: t('common.status'), render: (r) => (
          <span className="la-chips">
            {chip('pay', r.status)}
            {r.electronic_unconfirmed && <Chip tone="warning" flat title={t('ca.audit.unconfirmedHint')}>{t('ca.audit.unconfirmed')}</Chip>}
          </span>) },
        { key: 'handover', label: t('ca.audit.col.handover'), render: (r) => (r.covered_by_cashout ? r.covered_by_cashout : <span className="co-muted">{r.status === 'reversed' ? '—' : t('ca.audit.notHandedOver')}</span>) },
      ];
      case 'reconciliation': return [
        { key: 'date', label: t('common.date'), render: (r) => fmtDate(r.date), title: true },
        { key: 'collected', label: t('ca.audit.col.collected'), align: 'r', render: (r) => <span className="co-money">{fmtPair(r.collected, fmtMoney(0, 'USD'))}</span> },
        { key: 'handed', label: t('ca.audit.col.handed'), align: 'r', render: (r) => <span className="co-money">{fmtPair(r.handed_over, fmtMoney(0, 'USD'))}</span> },
        { key: 'out', label: t('ca.audit.col.outstanding'), align: 'r', render: (r) => <span className={`co-money ${r.outstanding.USD > 0 || r.outstanding.SLSH > 0 ? 'co-neg' : 'co-zero'}`}>{fmtPair(r.outstanding, fmtMoney(0, 'USD'))}</span> },
        { key: 'n', label: t('ca.audit.col.payments'), align: 'r', render: (r) => (r.reversed_count ? `${r.received_count} (${t('ca.audit.reversedN', undefined, { n: r.reversed_count })})` : String(r.received_count)) },
      ];
      case 'debts': return [
        { key: 'customer', label: t('ca.col.customer'), render: cust, title: true },
        { key: 'remaining', label: t('ca.audit.col.remaining'), align: 'r', render: (r) => <span className="co-money">{fmtMoney(r.remaining, r.currency)}</span> },
        { key: 'age', label: t('ho.mc.aging'), render: (r) => `${t('ca.audit.days', undefined, { n: r.age_days })} · ${t(`ho.mc.age.${r.age_bucket}`)}` },
        { key: 'promise', label: t('ca.audit.col.promise'), render: (r) => (r.promise_state && r.promise_state !== 'none' ? <Chip tone={r.promise_state === 'broken' ? 'danger' : 'info'} flat>{t(`ca.audit.promise.${r.promise_state}`, r.promise_state)}{r.promise_date ? ` · ${fmtDate(r.promise_date)}` : ''}</Chip> : '—') },
        { key: 'follow', label: t('ca.audit.col.lastFollowup'), render: (r) => (r.last_followup_at ? fmtDate(r.last_followup_at) : <span className="co-muted">{t('ca.audit.never')}</span>) },
      ];
      case 'customers': return [
        { key: 'name', label: t('ca.col.customer'), render: (r) => <span>{r.name}<br /><span className="co-muted">{r.customer_number}</span></span>, title: true },
        { key: 'status', label: t('common.status'), render: (r) => chip('cust', r.status) },
        { key: 'created', label: t('ca.audit.col.registered'), render: (r) => fmtDate(r.created_at) },
        { key: 'decision', label: t('ca.audit.col.decision'), render: (r) => (r.status === 'rejected' ? (r.rejection_reason || '—') : r.approved_at ? fmtDate(r.approved_at) : '—') },
      ];
      case 'shortages': return [
        { key: 'cashout', label: t('ca.audit.col.handoverNo'), render: (r) => r.cashout_number, title: true },
        { key: 'date', label: t('common.date'), render: (r) => fmtDate(r.created_at) },
        { key: 'amount', label: t('ca.audit.col.shortage'), align: 'r', render: (r) => <span className="co-money co-neg">{fmtMoney(r.shortage_amount, r.currency)}</span> },
        { key: 'status', label: t('common.status'), render: (r) => chip('short', r.status) },
        { key: 'reason', label: t('ca.audit.col.reason'), render: (r) => r.reason || '—' },
      ];
      default: return [];
    }
  }, [dataset, t]);
}

// ---------------------------------------------------------------------
// One dataset tab: filters, summary strip, table (>=760px) / cards (<760px)
// ---------------------------------------------------------------------
function DatasetPanel({ collectorId, dataset, range, filters, setFilter, page, setPage }) {
  const { t } = useI18n();
  const columns = useColumns(dataset);
  const q = useAuditDataset(collectorId, dataset, range, filters, page);
  const d = q.data?.data;
  const rows = dataset === 'reconciliation' ? (d?.days || []) : (d?.rows || []);
  const keyOf = (r, i) => r.id ?? r.date ?? i;

  return (
    <>
      <DatasetFilters dataset={dataset} filters={filters} setFilter={setFilter} />
      {dataset === 'debts' && d?.summary && (
        <div className="la-sub" aria-live="polite">
          {t('ca.audit.debtsSummary', undefined, { out: fmtPair(d.summary.outstanding, fmtMoney(0, 'USD')), n: d.summary.open_count })}
        </div>
      )}
      {dataset === 'reconciliation' && d?.totals && (
        <div className="la-sub" aria-live="polite">
          {t('ca.audit.reconSummary', undefined, { collected: fmtPair(d.totals.collected, fmtMoney(0, 'USD')), handed: fmtPair(d.totals.handed_over, fmtMoney(0, 'USD')), out: fmtPair(d.totals.outstanding, fmtMoney(0, 'USD')) })}
        </div>
      )}
      {dataset === 'shortages' && d?.summary && d.summary.unpaid_count > 0 && (
        <div className="la-sub">{t('ca.audit.shortSummary', undefined, { n: d.summary.unpaid_count, amt: fmtMoney(d.summary.unpaid_total, 'USD') })}</div>
      )}
      {dataset === 'customers' && d?.counts && (
        <div className="la-chips">
          <Chip tone="warning" flat>{t('ca.audit.cust.pending')}: {d.counts.pending}</Chip>
          <Chip tone="success" flat>{t('ca.audit.cust.active')}: {d.counts.approved}</Chip>
          <Chip tone="danger" flat>{t('ca.audit.cust.rejected')}: {d.counts.rejected}</Chip>
        </div>
      )}

      {q.isLoading ? <Skeleton />
        : q.isError ? <ErrorBox message={q.error?.message} onRetry={() => q.refetch()} />
          : rows.length === 0 ? <div className="la-empty">{t(`ca.audit.empty.${dataset}`)}</div>
            : (
              <>
                <div className="la-table-wrap">
                  <table className="la-table">
                    <caption className="la-sr">{t(`ca.audit.tab.${dataset}`)}</caption>
                    <thead><tr>{columns.map((c) => <th key={c.key} scope="col" className={c.align === 'r' ? 'r' : undefined}>{c.label}</th>)}</tr></thead>
                    <tbody>
                      {rows.map((r, i) => <tr key={keyOf(r, i)}>{columns.map((c) => <td key={c.key} className={c.align === 'r' ? 'r' : undefined}>{c.render(r)}</td>)}</tr>)}
                    </tbody>
                  </table>
                </div>
                <div className="la-mobile">
                  {rows.map((r, i) => {
                    const titleCol = columns.find((c) => c.title) || columns[0];
                    return (
                      <article key={keyOf(r, i)} className="la-row-card">
                        <div className="title">{titleCol.render(r)}</div>
                        <dl>{columns.filter((c) => c !== titleCol).map((c) => <React.Fragment key={c.key}><dt>{c.label}</dt><dd>{c.render(r)}</dd></React.Fragment>)}</dl>
                      </article>
                    );
                  })}
                </div>
                {dataset !== 'reconciliation' && <Pagination page={page} pageSize={AUDIT_PAGE_SIZE} total={d?.total || 0} onPageChange={setPage} />}
              </>
            )}
    </>
  );
}

function DatasetFilters({ dataset, filters, setFilter }) {
  const { t } = useI18n();
  const sel = (key, label, options, render) => (
    <label>{label}
      <select className="la-input" value={filters[key] || ''} onChange={(e) => setFilter(key, e.target.value)}>
        <option value="">{t('ca.audit.filter.all')}</option>
        {options.map((o) => <option key={o} value={o}>{render(o)}</option>)}
      </select>
    </label>
  );
  if (dataset === 'payments') {
    return (
      <div className="la-filters">
        {sel('method', t('common.method'), METHOD_FILTERS, (o) => t(`co2.m.${o}`, o))}
        {sel('status', t('common.status'), ['recorded', 'reversed'], (o) => t(`ca.audit.pay.${o}`))}
        {sel('currency', t('ca.audit.filter.currency'), ['USD', 'SLSH'], (o) => o)}
      </div>
    );
  }
  if (dataset === 'debts') {
    return (
      <div className="la-filters">
        {sel('bucket', t('ho.mc.aging'), BUCKETS, (o) => t(`ho.mc.age.${o}`))}
        {sel('currency', t('ca.audit.filter.currency'), ['USD', 'SLSH'], (o) => o)}
      </div>
    );
  }
  if (dataset === 'customers') {
    return <div className="la-filters">{sel('customer_status', t('common.status'), ['pending', 'active', 'rejected'], (o) => t(`ca.audit.cust.${o}`))}</div>;
  }
  return null;
}

// ---------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------
function FlagsPanel({ loading, error, flags, thresholds }) {
  const { t } = useI18n();
  if (loading) return <Skeleton rows={3} />;
  if (error) return <div className="la-err" role="alert">{t('ca.audit.loadFailed')}</div>;
  if (!flags.length) return <div className="la-ok" role="status"><CheckCircle2 size={18} aria-hidden="true" /> {t('ca.audit.flags.none')}</div>;
  const vars = thresholds ? {
    days: thresholds.NOT_HANDED_OVER_DAYS, n: thresholds.REVERSED_COUNT, window: thresholds.REVERSED_WINDOW_DAYS,
    shortN: thresholds.SHORTAGE_COUNT, shortWindow: thresholds.SHORTAGE_WINDOW_DAYS, hours: thresholds.ELECTRONIC_UNCONFIRMED_HOURS, visitWindow: thresholds.CASH_NO_VISIT_WINDOW_DAYS,
  } : {};
  return (
    <>
      {flags.map((f) => (
        <section key={f.code} className={`la-flag ${f.severity}`} aria-label={t(`ca.flag.${f.code}.title`)}>
          <AlertTriangle size={20} aria-hidden="true" color={f.severity === 'critical' ? 'var(--danger)' : 'var(--warning)'} />
          <div>
            <h4>{t(`ca.flag.${f.code}.title`)} <Chip tone={f.severity === 'critical' ? 'danger' : 'warning'} flat>{t(`ca.sev.${f.severity}`)}</Chip></h4>
            <p>{t(`ca.flag.${f.code}.desc`, undefined, vars)}</p>
            <div className="meta">
              <span><b>{f.count}</b> {t('ca.audit.items')}</span>
              {f.amounts && (f.amounts.USD > 0 || f.amounts.SLSH > 0) && <span>{fmtPair(f.amounts)}</span>}
              {f.oldest_at && <span>{t('ca.audit.oldest', undefined, { d: fmtDateTime(f.oldest_at) })}</span>}
            </div>
          </div>
        </section>
      ))}
    </>
  );
}
