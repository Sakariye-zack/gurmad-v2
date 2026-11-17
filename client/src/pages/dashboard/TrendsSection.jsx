import React, { useState } from 'react';
import { useDashboardCharts } from '../../hooks/useDashboard.js';
import { useI18n } from '../../i18n/I18nContext.jsx';
import { fmtMoney, fmtMoneyCompact } from '../../lib/money.js';
import ChartCard, { ChartSkeleton, Segmented } from '../../components/charts/ChartCard.jsx';
import ColumnChart from '../../components/charts/ColumnChart.jsx';
import HBarChart from '../../components/charts/HBarChart.jsx';
import DonutChart from '../../components/charts/DonutChart.jsx';
import { Legend } from '../../components/charts/ChartTooltip.jsx';
import { shortDate, longDate, monthLabel, pct } from '../../components/charts/chartUtils.js';
import { Card, ErrorState } from '../../components/ui/index.js';
import '../../components/charts/charts.css';

// Dashboard "Trends" — admin / gudoomiye / zone accountant only (the roles
// whose dashboard already shows finance). Presentation only: every number
// comes from GET /v2/dashboard/charts, nothing is recalculated here.
const DAY_OPTIONS = [7, 30, 90];
const DAYS_KEY = 'gurmad_v2_dash_trend_days';
const METHODS = ['cash', 'zaad', 'edahab'];
const METHOD_COLOR = { cash: 'var(--method-cash)', zaad: 'var(--method-zaad)', edahab: 'var(--method-edahab)' };
const AGE = ['0_30', '31_60', '61_90', '90_plus'];
const num = (v) => Number(v || 0).toLocaleString('en-US');

function readDays() {
  try {
    const v = Number(localStorage.getItem(DAYS_KEY));
    return DAY_OPTIONS.includes(v) ? v : 30;
  } catch {
    return 30;
  }
}
function saveDays(v) {
  try { localStorage.setItem(DAYS_KEY, String(v)); } catch { /* per-device convenience only */ }
}

export default function TrendsSection({ role }) {
  const { t } = useI18n();
  const [days, setDays] = useState(readDays);
  const { data, isLoading, error, refetch, isFetching, isPlaceholderData } = useDashboardCharts(days);
  const d = data?.data;
  const changeDays = (v) => { setDays(v); saveDays(v); };

  return (
    <section style={{ marginBottom: '24px' }} aria-label={t('dch.title')}>
      <div className="ch-toolbar">
        <span className="ch-toolbar-label">
          {t('dch.title')}{d ? ` · ${t('dch.updated', undefined, { from: shortDate(d.from), to: shortDate(d.to) })}` : ''}
        </span>
        <Segmented
          label={t('dch.period')} value={days} onChange={changeDays}
          options={DAY_OPTIONS.map((n) => ({ value: n, label: t('dch.days', undefined, { n }) }))}
        />
      </div>
      {isLoading && !d && (
        <div className="ch-grid">{[0, 1, 2, 3].map((i) => <ChartSkeleton key={i} />)}</div>
      )}
      {error && !d && (
        <Card><ErrorState message={t('dch.loadFailed')} onRetry={refetch} /></Card>
      )}
      {d && (
        <div className={`ch-grid${isFetching && isPlaceholderData ? ' is-refetching' : ''}`} aria-busy={isFetching && isPlaceholderData}>
          <MoneyChart d={d} />
          <VisitsChart d={d} />
          <MethodsChart d={d} />
          <AgingChart d={d} />
          <CollectorsChart d={d} />
          <DistrictsChart d={d} role={role} />
          <SubzonesChart d={d} />
          {d.fleet_by_month && <FleetChart d={d} />}
        </div>
      )}
    </section>
  );
}

function useMethodSeries() {
  const { t } = useI18n();
  return METHODS.map((m) => ({ key: m, label: t(`dch.method.${m}`), color: METHOD_COLOR[m] }));
}

// 1. Money received per day — stacked by method.
function MoneyChart({ d }) {
  const { t } = useI18n();
  const [mode, setMode] = useState('usd_eq');
  const series = useMethodSeries();
  const cur = mode === 'slsh' ? 'SLSH' : 'USD';
  const pick = (row) => row[mode];
  const rows = d.money_by_day.map((r) => ({ key: r.date, label: shortDate(r.date), title: longDate(r.date), values: pick(r) }));
  const total = (r) => METHODS.reduce((s, m) => s + Number(pick(r)[m] || 0), 0);
  const empty = d.money_by_day.every((r) => total(r) === 0);
  const sub = { usd_eq: t('dch.money.subUsdEq'), usd: t('dch.money.subUsd'), slsh: t('dch.money.subSlsh') }[mode];
  return (
    <ChartCard
      title={t('dch.money.title')} subtitle={sub}
      actions={<Segmented label={t('dch.money.currency')} value={mode} onChange={setMode} options={[
        { value: 'usd_eq', label: t('dch.money.usdEq') }, { value: 'usd', label: t('dch.money.usd') }, { value: 'slsh', label: t('dch.money.slsh') },
      ]} />}
      legend={<Legend series={series} />}
      empty={empty} emptyText={t('dch.money.empty')}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.money.title'),
        columns: [{ key: 'date', label: t('dch.date') }, ...series.map((s) => ({ key: s.key, label: s.label, num: true })), { key: 'total', label: t('dch.total'), num: true }],
        rows: d.money_by_day.map((r) => ({ key: r.date, cells: {
          date: longDate(r.date), ...Object.fromEntries(METHODS.map((m) => [m, fmtMoney(pick(r)[m], cur)])), total: fmtMoney(total(r), cur),
        } })),
      }}
    >
      <ColumnChart
        rows={rows} series={series} ariaLabel={`${t('dch.money.title')}. ${t('dch.keysHint')}`}
        fmt={(v) => fmtMoney(v, cur)} fmtAxis={(v) => fmtMoneyCompact(v, cur)} totalLabel={t('dch.total')}
      />
    </ChartCard>
  );
}

// 2. Visits per day — serviced vs missed, completion in the tooltip.
function VisitsChart({ d }) {
  const { t } = useI18n();
  const series = [
    { key: 'serviced', label: t('dch.visits.serviced'), color: 'var(--chart-1)' },
    { key: 'missed', label: t('dch.visits.missed'), color: 'var(--chart-2)' },
  ];
  const rows = d.visits_by_day.map((r) => ({
    key: r.date, label: shortDate(r.date), title: longDate(r.date),
    values: { serviced: r.serviced, missed: r.missed },
    extra: [{ label: t('dch.visits.completion'), value: pct(r.completion_rate) }],
  }));
  const empty = d.visits_totals.serviced + d.visits_totals.missed === 0;
  return (
    <ChartCard
      title={t('dch.visits.title')} subtitle={t('dch.visits.sub', undefined, { rate: pct(d.visits_totals.completion_rate) })}
      legend={<Legend series={series} />}
      empty={empty} emptyText={t('dch.visits.empty')} foot={empty ? null : t('dch.visits.foot')}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.visits.title'),
        columns: [{ key: 'date', label: t('dch.date') }, { key: 's', label: t('dch.visits.serviced'), num: true }, { key: 'm', label: t('dch.visits.missed'), num: true }, { key: 'c', label: t('dch.visits.completion'), num: true }],
        rows: d.visits_by_day.map((r) => ({ key: r.date, cells: { date: longDate(r.date), s: num(r.serviced), m: num(r.missed), c: pct(r.completion_rate) } })),
      }}
    >
      <ColumnChart rows={rows} series={series} ariaLabel={`${t('dch.visits.title')}. ${t('dch.keysHint')}`} fmt={num} fmtAxis={num} totalLabel={t('dch.total')} />
    </ChartCard>
  );
}

// 3. Payments by method — donut + legend with totals.
function MethodsChart({ d }) {
  const { t } = useI18n();
  const pm = d.payments_by_method;
  const total = Number(pm.total_usd_eq || 0);
  const share = (v) => (total > 0 ? `${Math.round((v / total) * 1000) / 10}%` : '—');
  const nativeText = (m) => [pm[m].usd > 0 ? fmtMoney(pm[m].usd, 'USD') : null, pm[m].slsh > 0 ? fmtMoney(pm[m].slsh, 'SLSH') : null].filter(Boolean).join(' + ');
  const parts = METHODS.map((m) => ({
    key: m, label: t(`dch.method.${m}`), color: METHOD_COLOR[m], value: pm[m].usd_eq, valueText: fmtMoney(pm[m].usd_eq, 'USD'),
    sub: [share(pm[m].usd_eq), t('dch.methods.count', undefined, { n: num(pm[m].count) }), nativeText(m)].filter(Boolean).join(' · '),
  }));
  return (
    <ChartCard
      title={t('dch.methods.title')} subtitle={t('dch.methods.sub')}
      empty={total === 0} emptyText={t('dch.money.empty')}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.methods.title'),
        columns: [{ key: 'm', label: t('dch.payments') }, { key: 'v', label: t('dch.money.usdEq'), num: true }, { key: 's', label: t('dch.share'), num: true }, { key: 'n', label: '#', num: true }, { key: 'u', label: 'USD', num: true }, { key: 'l', label: 'SLSH', num: true }],
        rows: [...METHODS.map((m) => ({ key: m, cells: { m: t(`dch.method.${m}`), v: fmtMoney(pm[m].usd_eq, 'USD'), s: share(pm[m].usd_eq), n: num(pm[m].count), u: fmtMoney(pm[m].usd, 'USD'), l: fmtMoney(pm[m].slsh, 'SLSH') } })),
          { key: 'total', cells: { m: t('dch.total'), v: fmtMoney(total, 'USD'), s: total > 0 ? '100%' : '—', n: num(pm.count), u: '', l: '' } }],
      }}
    >
      <DonutChart
        parts={parts} total={total} totalText={fmtMoneyCompact(total, 'USD')} caption={t('dch.methods.received')}
        ariaLabel={`${t('dch.methods.title')}: ${parts.map((p) => `${p.label} ${p.valueText}`).join(', ')}`}
      />
    </ChartCard>
  );
}

// 4. Debts aging — buckets per currency (never mixed).
function AgingChart({ d }) {
  const { t } = useI18n();
  const hasSlsh = AGE.some((b) => d.debts_aging.SLSH[b].amount > 0);
  const hasUsd = AGE.some((b) => d.debts_aging.USD[b].amount > 0);
  const [cur, setCur] = useState(null);
  const shown = cur || (hasUsd || !hasSlsh ? 'USD' : 'SLSH');
  const a = d.debts_aging[shown];
  const series = [{ key: 'amount', label: t('dch.aging.amount'), color: 'var(--chart-1)' }];
  const rows = AGE.map((b) => ({
    key: b, label: t(`dch.aging.b.${b}`), title: t(`dch.aging.b.${b}`), values: { amount: a[b].amount },
    extra: [{ label: t('dch.aging.debts'), value: num(a[b].count) }],
  }));
  return (
    <ChartCard
      title={t('dch.aging.title')} subtitle={t('dch.aging.sub')}
      actions={<Segmented label={t('dch.money.currency')} value={shown} onChange={setCur} options={[{ value: 'USD', label: 'USD' }, { value: 'SLSH', label: 'SLSH' }]} />}
      empty={!hasUsd && !hasSlsh} emptyText={t('dch.aging.empty')} foot={t('dch.aging.foot')}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.aging.title'),
        columns: [{ key: 'b', label: t('dch.aging.age') }, { key: 'u', label: 'USD', num: true }, { key: 'un', label: t('dch.aging.debts'), num: true }, { key: 's', label: 'SLSH', num: true }, { key: 'sn', label: t('dch.aging.debts'), num: true }],
        rows: AGE.map((b) => ({ key: b, cells: { b: t(`dch.aging.b.${b}`), u: fmtMoney(d.debts_aging.USD[b].amount, 'USD'), un: num(d.debts_aging.USD[b].count), s: fmtMoney(d.debts_aging.SLSH[b].amount, 'SLSH'), sn: num(d.debts_aging.SLSH[b].count) } })),
      }}
    >
      <ColumnChart
        rows={rows} series={series} height={190} ariaLabel={`${t('dch.aging.title')} (${shown}). ${t('dch.keysHint')}`}
        fmt={(v) => fmtMoney(v, shown)} fmtAxis={(v) => fmtMoneyCompact(v, shown)} showTotal={false}
      />
    </ChartCard>
  );
}

// 5. Top collectors — serviced visits, completion % at the bar tip.
function CollectorsChart({ d }) {
  const { t } = useI18n();
  const list = d.top_collectors;
  return (
    <ChartCard
      title={t('dch.collectors.title')} subtitle={t('dch.collectors.sub')}
      empty={list.length === 0} emptyText={t('dch.collectors.empty')}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.collectors.title'),
        columns: [{ key: 'n', label: t('dch.collectors.collector') }, { key: 's', label: t('dch.visits.serviced'), num: true }, { key: 'm', label: t('dch.visits.missed'), num: true }, { key: 'a', label: t('dch.collectors.assigned'), num: true }, { key: 'c', label: t('dch.visits.completion'), num: true }],
        rows: list.map((c) => ({ key: String(c.employee_id), cells: { n: c.name || `#${c.employee_id}`, s: num(c.serviced), m: num(c.missed), a: num(c.assigned), c: pct(c.completion_rate) } })),
      }}
    >
      <HBarChart
        ariaLabel={t('dch.collectors.title')}
        rows={list.map((c) => ({
          key: String(c.employee_id), label: c.name || `#${c.employee_id}`, value: c.serviced, valueText: num(c.serviced), note: pct(c.completion_rate),
          tip: [{ label: t('dch.visits.serviced'), value: num(c.serviced) }, { label: t('dch.visits.missed'), value: num(c.missed) }, { label: t('dch.collectors.assigned'), value: num(c.assigned) }, { label: t('dch.visits.completion'), value: pct(c.completion_rate) }],
        }))}
      />
    </ChartCard>
  );
}

// 6. District comparison — two aligned small multiples (money, serviced):
// two measures of different units never share one axis. A single district
// (gudoomiye / zone accountant) is two numbers, not a one-bar chart.
function DistrictsChart({ d, role }) {
  const { t } = useI18n();
  const list = d.districts;
  const own = role !== 'admin' || list.length <= 1;
  const empty = list.length === 0 || list.every((x) => x.received_usd_eq === 0 && x.serviced === 0);
  const byMoney = [...list].sort((a, b) => b.received_usd_eq - a.received_usd_eq);
  return (
    <ChartCard
      title={t('dch.districts.title')} subtitle={own ? t('dch.districts.subOwn') : t('dch.districts.sub')}
      empty={empty} emptyText={t('dch.districts.empty')}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.districts.title'),
        columns: [{ key: 'n', label: t('dch.districts.district') }, { key: 'r', label: t('dch.districts.money'), num: true }, { key: 's', label: t('dch.visits.serviced'), num: true }, { key: 'm', label: t('dch.visits.missed'), num: true }],
        rows: byMoney.map((x) => ({ key: String(x.zone_id), cells: { n: x.name, r: fmtMoney(x.received_usd_eq, 'USD'), s: num(x.serviced), m: num(x.missed) } })),
      }}
    >
      {own ? (
        <div className="ch-stats">
          {list.slice(0, 1).map((x) => (
            <React.Fragment key={x.zone_id}>
              <div className="ch-stat"><div className="k">{t('dch.districts.money')} · {x.name}</div><div className="v">{fmtMoney(x.received_usd_eq, 'USD')}</div></div>
              <div className="ch-stat"><div className="k">{t('dch.visits.serviced')}</div><div className="v">{num(x.serviced)}</div></div>
              <div className="ch-stat"><div className="k">{t('dch.visits.missed')}</div><div className="v">{num(x.missed)}</div></div>
            </React.Fragment>
          ))}
        </div>
      ) : (
        <div className="ch-multiples">
          <div>
            <div className="ch-multiple-title">{t('dch.districts.money')} (USD-eq)</div>
            <HBarChart ariaLabel={t('dch.districts.money')} rows={byMoney.map((x) => ({ key: String(x.zone_id), label: x.name, value: x.received_usd_eq, valueText: fmtMoneyCompact(x.received_usd_eq, 'USD'), tip: [{ label: t('dch.districts.money'), value: fmtMoney(x.received_usd_eq, 'USD') }] }))} />
          </div>
          <div>
            <div className="ch-multiple-title">{t('dch.visits.serviced')}</div>
            <HBarChart ariaLabel={t('dch.visits.serviced')} rows={byMoney.map((x) => ({ key: String(x.zone_id), label: x.name, value: x.serviced, valueText: num(x.serviced), tip: [{ label: t('dch.visits.serviced'), value: num(x.serviced) }, { label: t('dch.visits.missed'), value: num(x.missed) }] }))} />
          </div>
        </div>
      )}
    </ChartCard>
  );
}

// 7. Top owing Sub Zones — open invoice balance, USD-eq.
function SubzonesChart({ d }) {
  const { t } = useI18n();
  const list = d.top_subzones;
  const nativeText = (s) => [s.usd > 0 ? fmtMoney(s.usd, 'USD') : null, s.slsh > 0 ? fmtMoney(s.slsh, 'SLSH') : null].filter(Boolean).join(' + ');
  return (
    <ChartCard
      title={t('dch.subzones.title')} subtitle={t('dch.subzones.sub')}
      empty={list.length === 0} emptyText={t('dch.subzones.empty')}
      foot={d.top_subzones_unconverted > 0 ? t('dch.subzones.unconverted', undefined, { n: d.top_subzones_unconverted }) : null}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.subzones.title'),
        columns: [{ key: 'n', label: t('dch.subzones.subzone') }, { key: 'b', label: t('dch.subzones.balance'), num: true }, { key: 'u', label: 'USD', num: true }, { key: 's', label: 'SLSH', num: true }, { key: 'i', label: t('dch.subzones.openInvoices'), num: true }],
        rows: list.map((s) => ({ key: String(s.route_id), cells: { n: s.path ? `${s.name} (${s.path})` : s.name, b: fmtMoney(s.usd_eq, 'USD'), u: fmtMoney(s.usd, 'USD'), s: fmtMoney(s.slsh, 'SLSH'), i: num(s.invoices) } })),
      }}
    >
      <HBarChart
        ariaLabel={t('dch.subzones.title')}
        rows={list.map((s) => ({
          key: String(s.route_id), label: s.name, sublabel: s.path, value: s.usd_eq, valueText: fmtMoneyCompact(s.usd_eq, 'USD'),
          tip: [{ label: t('dch.subzones.balance'), value: fmtMoney(s.usd_eq, 'USD') }, { label: t('dch.subzones.openInvoices'), value: num(s.invoices) }, ...(nativeText(s) ? [{ label: t('dch.money.currency'), value: nativeText(s) }] : [])],
        }))}
      />
    </ChartCard>
  );
}

// 8. Fleet cost per month — fuel + maintenance stacked.
function FleetChart({ d }) {
  const { t } = useI18n();
  const list = d.fleet_by_month;
  const series = [
    { key: 'fuel_usd', label: t('dch.fleet.fuel'), color: 'var(--chart-1)' },
    { key: 'maintenance_usd', label: t('dch.fleet.maintenance'), color: 'var(--chart-2)' },
  ];
  const empty = list.every((m) => m.fuel_usd === 0 && m.maintenance_usd === 0);
  const unconverted = list.some((m) => m.unconverted > 0);
  return (
    <ChartCard
      title={t('dch.fleet.title')} subtitle={t('dch.fleet.sub')}
      legend={<Legend series={series} />}
      empty={empty} emptyText={t('dch.fleet.empty')} foot={unconverted ? t('dch.fleet.unconverted') : null}
      tableLabel={t('dch.table')} chartLabel={t('dch.chart')}
      table={{
        caption: t('dch.fleet.title'),
        columns: [{ key: 'm', label: t('dch.fleet.month') }, { key: 'f', label: t('dch.fleet.fuel'), num: true }, { key: 'x', label: t('dch.fleet.maintenance'), num: true }, { key: 't', label: t('dch.total'), num: true }],
        rows: list.map((m) => ({ key: m.month, cells: { m: monthLabel(m.month), f: fmtMoney(m.fuel_usd, 'USD'), x: fmtMoney(m.maintenance_usd, 'USD'), t: fmtMoney(m.fuel_usd + m.maintenance_usd, 'USD') } })),
      }}
    >
      <ColumnChart
        rows={list.map((m) => ({ key: m.month, label: shortDate(`${m.month}-01`, { month: 'short' }), title: monthLabel(m.month), values: { fuel_usd: m.fuel_usd, maintenance_usd: m.maintenance_usd } }))}
        series={series} height={190} ariaLabel={`${t('dch.fleet.title')}. ${t('dch.keysHint')}`}
        fmt={(v) => fmtMoney(v, 'USD')} fmtAxis={(v) => fmtMoneyCompact(v, 'USD')} totalLabel={t('dch.total')}
      />
    </ChartCard>
  );
}
