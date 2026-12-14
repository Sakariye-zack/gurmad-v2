import React, { useState } from 'react';
import { FileBarChart2, Download, FileText, Printer } from 'lucide-react';
import { PageHeader, Button, ErrorState, EmptyState, useToast } from '../../components/ui/index.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import { apiClient } from '../../lib/apiClient.js';
import { fmtMoney } from '../../lib/money.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { useFinanceReport, reportQuery } from '../../hooks/useFinanceLedger.js';
import { Skeleton, fmtDay, firstOfMonthIso, lastOfMonthIso, todayIso } from './FinanceBits.jsx';
import '../financial/cashout.css';
import './finance3.css';

const GROUPS = ['day', 'week', 'month'];
const dayDiff = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
const shift = (iso, days) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

export default function FinanceReportPage() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const { user } = useAuth();
  const isAdmin = (user?.role || '').toLowerCase() === 'admin';
  const [range, setRange] = useState({ from: firstOfMonthIso(), to: todayIso(), group: 'day' });
  const [busy, setBusy] = useState('');
  const valid = range.from && range.to && range.from <= range.to && dayDiff(range.from, range.to) <= 366;
  const q = useFinanceReport(range, valid);
  const r = q.data?.data;
  const set = (patch) => setRange((x) => ({ ...x, ...patch }));
  const quick = (from, to) => set({ from, to });

  async function download(kind) {
    if (busy || !valid) return;
    setBusy(kind);
    try {
      const path = kind === 'csv' ? 'export.csv' : 'document.docx';
      await apiClient.downloadAuthorizedFile(`/v2/finance/reports/finance/${path}${reportQuery(range)}`, `finance-${range.from}_${range.to}.${kind === 'csv' ? 'csv' : 'docx'}`);
    } catch (e) { toast.error(`${t('fin3.rep.exportFailed')}: ${e.message}`); } finally { setBusy(''); }
  }

  const cats = {};
  for (const c of r?.expenses_by_category || []) {
    const row = cats[c.category_id] || (cats[c.category_id] = { name: lang === 'so' ? c.name_so : c.name_en, USD: 0, SLSH: 0 });
    row[c.currency] += c.amount;
  }
  const pending = r?.awaiting_second_confirmation?.count || 0;

  return (
    <div>
      <PageHeader icon={FileBarChart2} title={t('fin3.rep.title')} subtitle={t('fin3.rep.subtitle')}
        actions={(
          <div className="f3-rep-actions f3-noprint">
            <Button variant="secondary" icon={Download} onClick={() => download('csv')} disabled={!valid || !!busy}>{busy === 'csv' ? t('common.working') : t('fin3.rep.csv')}</Button>
            <Button variant="secondary" icon={FileText} onClick={() => download('docx')} disabled={!valid || !!busy}>{busy === 'docx' ? t('common.working') : t('fin3.rep.word')}</Button>
            <Button variant="secondary" icon={Printer} onClick={() => window.print()} disabled={!r}>{t('fin3.rep.print')}</Button>
          </div>
        )} />
      <div className="co-chiprow f3-noprint">
        <button type="button" className="co-fchip" onClick={() => quick(firstOfMonthIso(), todayIso())}>{t('fin3.rep.quickMonth')}</button>
        <button type="button" className="co-fchip" onClick={() => quick(firstOfMonthIso(-1), lastOfMonthIso(-1))}>{t('fin3.rep.quickLast')}</button>
        <button type="button" className="co-fchip" onClick={() => quick(shift(todayIso(), -29), todayIso())}>{t('fin3.rep.quick30')}</button>
        <button type="button" className="co-fchip" onClick={() => quick(`${todayIso().slice(0, 4)}-01-01`, todayIso())}>{t('fin3.rep.quickYear')}</button>
      </div>
      <div className="co-filters f3-noprint" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
        <label className="co-field"><span>{t('fin3.from')}</span><input type="date" className="co-input" value={range.from} max={range.to || undefined} onChange={(e) => set({ from: e.target.value })} /></label>
        <label className="co-field"><span>{t('fin3.to')}</span><input type="date" className="co-input" value={range.to} min={range.from || undefined} max={todayIso()} onChange={(e) => set({ to: e.target.value })} /></label>
        <label className="co-field"><span>{t('fin3.rep.group')}</span>
          <select className="co-input" value={range.group} onChange={(e) => set({ group: e.target.value })}>{GROUPS.map((g) => <option key={g} value={g}>{t(`fin3.rep.${g}`)}</option>)}</select>
        </label>
      </div>
      {!valid && <div className="co-warn" role="alert" style={{ marginBottom: 12 }}>{t('fin3.rep.invalidRange')}</div>}

      {valid && q.isLoading && <div aria-busy="true" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>{[0, 1, 2, 3].map((i) => <Skeleton key={i} h={44} />)}</div>}
      {valid && q.error && <ErrorState message={q.error.message} onRetry={q.refetch} />}
      {valid && r && (
        <>
          {r.backdated_posted_after_period > 0 && <div className="f3-banner" role="status">{t('fin3.rep.backdated', undefined, { n: r.backdated_posted_after_period })}</div>}
          {pending > 0 && <div className="f3-banner" role="status">{t('fin3.rep.pendingWarn', undefined, { n: pending })}</div>}
          <div className="f3-bal">
            {['USD', 'SLSH'].map((cur) => {
              const s = r.summary.currencies[cur];
              return (
                <section key={cur} className="f3-card" style={{ '--accent-c': cur === 'USD' ? 'var(--brand)' : 'var(--info)' }} aria-label={cur}>
                  <div className="k">{t('fin3.closing')} · {cur}</div>
                  <div className={`v${s.closing < 0 ? ' neg' : ''}`}>{fmtMoney(s.closing, cur)}</div>
                  <dl className="f3-mini">
                    <dt>{t('fin3.opening')}</dt><dd>{fmtMoney(s.opening, cur)}</dd>
                    <dt>{t('fin3.incomeCashout')}</dt><dd>{fmtMoney(s.income_cashout, cur)}</dd>
                    <dt>{t('fin3.incomeOther')}</dt><dd>{fmtMoney(s.income_other, cur)}</dd>
                    <dt>{t('fin3.expenses')}</dt><dd>{fmtMoney(s.expenses, cur)}</dd>
                    <dt>{t('fin3.adjustments')}</dt><dd>{fmtMoney(s.adjustments, cur)}</dd>
                    <dt>{t('fin3.net')}</dt><dd>{fmtMoney(s.net, cur)}</dd>
                  </dl>
                </section>
              );
            })}
          </div>
          {r.summary.converted_usd?.closing != null && <div className="co-note" style={{ marginBottom: 14 }}>{t('fin3.totalUsd')}: {fmtMoney(r.summary.converted_usd.closing, 'USD')} · {r.summary.rate_note?.note}</div>}

          <div className="co-card" style={{ marginBottom: 16 }}>
            <div className="co-card-head"><h3>{t('fin3.rep.byPeriod')}</h3></div>
            {r.periods.length === 0 ? <EmptyState title={t('fin3.rep.noRows')} /> : (
              <div className="co-table-wrap" style={{ display: 'block' }}>
                <table className="co-table">
                  <thead><tr><th>{t('fin3.rep.period')}</th><th className="r">{t('fin3.income')} USD</th><th className="r">{t('fin3.expenses')} USD</th><th className="r">{t('fin3.closing')} USD</th><th className="r">{t('fin3.income')} SLSH</th><th className="r">{t('fin3.expenses')} SLSH</th><th className="r">{t('fin3.closing')} SLSH</th></tr></thead>
                  <tbody>
                    {r.periods.map((p) => (
                      <tr key={p.period_start} style={{ cursor: 'default' }}>
                        <td>{p.period_start === p.period_end ? fmtDay(p.period_start) : `${fmtDay(p.period_start)} – ${fmtDay(p.period_end)}`}</td>
                        <td className="r co-money">{fmtMoney(p.currencies.USD.income, 'USD')}</td><td className="r co-money">{fmtMoney(p.currencies.USD.expenses, 'USD')}</td><td className="r co-money">{fmtMoney(p.currencies.USD.closing, 'USD')}</td>
                        <td className="r co-money">{fmtMoney(p.currencies.SLSH.income, 'SLSH')}</td><td className="r co-money">{fmtMoney(p.currencies.SLSH.expenses, 'SLSH')}</td><td className="r co-money">{fmtMoney(p.currencies.SLSH.closing, 'SLSH')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="co-card" style={{ marginBottom: 16 }}>
            <div className="co-card-head"><h3>{t('fin3.rep.byCategory')}</h3></div>
            {Object.keys(cats).length === 0 ? <EmptyState title={t('fin3.rep.noRows')} /> : (
              <div className="co-card-body">
                {Object.values(cats).map((c) => (
                  <div className="f3-cat-row" key={c.name}><span>{c.name}</span><span className="co-money">{[c.USD ? fmtMoney(c.USD, 'USD') : null, c.SLSH ? fmtMoney(c.SLSH, 'SLSH') : null].filter(Boolean).join(' + ')}</span></div>
                ))}
              </div>
            )}
          </div>

          {isAdmin && Array.isArray(r.by_district) && r.by_district.length > 0 && (
            <div className="co-card">
              <div className="co-card-head"><h3>{t('fin3.rep.byDistrict')}</h3></div>
              <div className="co-table-wrap" style={{ display: 'block' }}>
                <table className="co-table">
                  <thead><tr><th>{t('fin3.col.district')}</th><th className="r">{t('fin3.income')} USD</th><th className="r">{t('fin3.expenses')} USD</th><th className="r">{t('fin3.closing')} USD</th><th className="r">{t('fin3.income')} SLSH</th><th className="r">{t('fin3.expenses')} SLSH</th><th className="r">{t('fin3.closing')} SLSH</th></tr></thead>
                  <tbody>
                    {r.by_district.map((d) => (
                      <tr key={d.zone_id ?? 'none'} style={{ cursor: 'default' }}>
                        <td>{d.zone_name || t('fin3.form.companyWide')}</td>
                        <td className="r co-money">{fmtMoney(d.currencies.USD.income, 'USD')}</td><td className="r co-money">{fmtMoney(d.currencies.USD.expenses, 'USD')}</td><td className="r co-money">{fmtMoney(d.currencies.USD.closing, 'USD')}</td>
                        <td className="r co-money">{fmtMoney(d.currencies.SLSH.income, 'SLSH')}</td><td className="r co-money">{fmtMoney(d.currencies.SLSH.expenses, 'SLSH')}</td><td className="r co-money">{fmtMoney(d.currencies.SLSH.closing, 'SLSH')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <div className="co-note" style={{ marginTop: 12 }}>{t('fin3.scopeHint')}{r.generated_at_local ? ` ${t('fin3.rep.generated', undefined, { at: r.generated_at_local, tz: r.timezone || '' })}` : ''}</div>
        </>
      )}
    </div>
  );
}
