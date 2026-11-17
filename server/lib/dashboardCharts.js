// Dashboard "Trends" charts — READ-ONLY series for GET /api/v2/dashboard/charts.
//
// Presentation layer only: every figure reuses the definition that already
// owns it, nothing here invents a new calculation.
//   - money received ........ lib/moneyReceived.js (RECEIVED_SQL, bucketForMethod,
//                             PAYMENT_CUSTOMER_FROM) — the same rows the
//                             Transactions summary / Reports count; USD-eq =
//                             each payment's stored amount_usd.
//   - visits ................ batch_customers by status_at, company-timezone day.
//   - debts aging ........... THE debt view of routes/debts.js (remaining,
//                             state, age_bucket) — the debts register only,
//                             never invoice balances (no double counting).
//   - top collectors ........ lib/reportsCalculations.getCollectorPerformance
//                             (the Reports collector tab's own function).
//   - top owing Sub Zones ... open invoice balances from
//                             lib/financialCalculations.getInvoiceBalancesBulk
//                             (the Customers page balance rule), USD-eq at the
//                             current rate (dualBlocks).
//   - fleet cost per month .. the Fleet overview's own month rule (fuel by
//                             record_date, completed maintenance by
//                             COALESCE(completed_at, created_at), non-retired
//                             trucks in scope, SLSH -> USD at the current rate).
// Days are company-timezone calendar days (lib/companyTime.js); timestamps
// are naive UTC (UTC DB sessions), hence AT TIME ZONE 'UTC' AT TIME ZONE tz.
// Every query is set-based (one GROUP BY per series, no per-row queries).
const { pool } = require('../db');
const ct = require('./companyTime');
const { RECEIVED_SQL, PAYMENT_CUSTOMER_FROM, bucketForMethod } = require('./moneyReceived');
const { getCollectorPerformance } = require('./reportsCalculations');
const { getInvoiceBalancesBulk } = require('./financialCalculations');
const { toUsd, currentRate } = require('./fleetInsights');
const { districtLabel, groupLabel } = require('./hierarchy');

const ALLOWED_DAYS = [7, 30, 90];
const DEFAULT_DAYS = 30;
const METHODS = ['cash', 'zaad', 'edahab'];
const AGE_BUCKETS = ['0_30', '31_60', '61_90', '90_plus'];
const TOP_N = 8;
const FLEET_MONTHS = 6;

const r2 = (v) => Math.round(Number(v || 0) * 100) / 100;
const curOf = (c) => (c === 'SLSH' ? 'SLSH' : 'USD');
const localDay = (col) => `to_char(((${col}) AT TIME ZONE 'UTC' AT TIME ZONE $1::text)::date, 'YYYY-MM-DD')`;

// days query parameter -> 7 | 30 | 90 (missing = 30), or null when invalid.
function parseDays(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_DAYS;
  if (!/^\d{1,3}$/.test(String(raw))) return null;
  const n = Number(raw);
  return ALLOWED_DAYS.includes(n) ? n : null;
}

// Company-local window of `days` days ending today (inclusive), plus the
// absolute instants of its bounds and the zero-filled list of day keys.
function resolveWindow(days, tz, now = new Date()) {
  const to = ct.localDate(now, tz);
  const from = ct.addDays(to, -(days - 1));
  const dates = [];
  for (let i = 0; i < days; i++) dates.push(ct.addDays(from, i));
  return { from, to, dates, start: ct.zonedMidnight(from, tz), end: ct.zonedMidnight(ct.addDays(to, 1), tz) };
}

// Last FLEET_MONTHS company-local months ending with the current one.
function fleetMonths(today) {
  const [y, m] = today.split('-').map(Number);
  const out = [];
  for (let i = FLEET_MONTHS - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}
const nextMonthStart = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

const emptyMethods = () => ({ cash: 0, zaad: 0, edahab: 0 });

// ---------- money received (charts 1, 3 and district money) ----------
// One grouped query: received rows only (RECEIVED_SQL), grouped by company
// day, customer district, method and currency. Folded per day / method /
// district in JS. 'slsh' (legacy cash in shillings) is bucketed as cash.
async function moneySeries({ tz, win, zoneId }, client = pool) {
  const params = [tz, win.start, win.end];
  let zoneSql = '';
  if (zoneId !== null) { params.push(zoneId); zoneSql = ` AND mr_c.zone_id = $${params.length}`; }
  const rows = (await client.query(
    `SELECT ${localDay('p.created_at')} AS day, mr_c.zone_id, p.method, p.currency,
            COUNT(*)::int AS n, COALESCE(SUM(p.amount), 0) AS amount, COALESCE(SUM(p.amount_usd), 0) AS usd
     ${PAYMENT_CUSTOMER_FROM('p')}
     WHERE ${RECEIVED_SQL('p')} AND p.created_at >= $2 AND p.created_at < $3${zoneSql}
     GROUP BY 1, 2, 3, 4`, params)).rows;

  const byDay = new Map(win.dates.map((d) => [d, { date: d, usd_eq: emptyMethods(), usd: emptyMethods(), slsh: emptyMethods(), total_usd_eq: 0, count: 0 }]));
  const methods = {};
  for (const m of METHODS) methods[m] = { usd_eq: 0, usd: 0, slsh: 0, count: 0 };
  const byZone = new Map();
  let total = 0; let count = 0;
  for (const r of rows) {
    const b = bucketForMethod(r.method);
    if (!b) continue;
    const usd = Number(r.usd); const amount = Number(r.amount); const n = Number(r.n);
    const cur = curOf(r.currency);
    const d = byDay.get(r.day);
    if (d) {
      d.usd_eq[b] += usd;
      d[cur === 'SLSH' ? 'slsh' : 'usd'][b] += amount;
      d.total_usd_eq += usd;
      d.count += n;
    }
    methods[b].usd_eq += usd;
    methods[b][cur === 'SLSH' ? 'slsh' : 'usd'] += amount;
    methods[b].count += n;
    total += usd; count += n;
    byZone.set(r.zone_id, (byZone.get(r.zone_id) || 0) + usd);
  }
  const days = [...byDay.values()].map((d) => {
    for (const k of ['usd_eq', 'usd', 'slsh']) for (const m of METHODS) d[k][m] = r2(d[k][m]);
    d.total_usd_eq = r2(d.total_usd_eq);
    return d;
  });
  for (const m of METHODS) { methods[m].usd_eq = r2(methods[m].usd_eq); methods[m].usd = r2(methods[m].usd); methods[m].slsh = r2(methods[m].slsh); }
  return { days, methods: { ...methods, total_usd_eq: r2(total), count }, byZone };
}

// ---------- visits (chart 2 and district serviced) ----------
// Resolved visits by the company day of status_at, per batch district.
async function visitSeries({ tz, win, zoneId }, client = pool) {
  const params = [tz, win.start, win.end];
  let zoneSql = '';
  if (zoneId !== null) { params.push(zoneId); zoneSql = ` AND b.zone_id = $${params.length}`; }
  const rows = (await client.query(
    `SELECT ${localDay('bc.status_at')} AS day, b.zone_id,
            COUNT(*) FILTER (WHERE bc.status = 'serviced')::int AS serviced,
            COUNT(*) FILTER (WHERE bc.status = 'missed')::int AS missed
     FROM batch_customers bc JOIN batches b ON b.id = bc.batch_id
     WHERE bc.status IN ('serviced', 'missed') AND bc.status_at >= $2 AND bc.status_at < $3${zoneSql}
     GROUP BY 1, 2`, params)).rows;
  const byDay = new Map(win.dates.map((d) => [d, { date: d, serviced: 0, missed: 0, completion_rate: null }]));
  const byZone = new Map();
  for (const r of rows) {
    const d = byDay.get(r.day);
    if (d) { d.serviced += r.serviced; d.missed += r.missed; }
    const z = byZone.get(r.zone_id) || { serviced: 0, missed: 0 };
    z.serviced += r.serviced; z.missed += r.missed;
    byZone.set(r.zone_id, z);
  }
  const rate = (s, m) => (s + m > 0 ? Math.round((s / (s + m)) * 1000) / 10 : null);
  const days = [...byDay.values()].map((d) => ({ ...d, completion_rate: rate(d.serviced, d.missed) }));
  const serviced = days.reduce((a, d) => a + d.serviced, 0);
  const missed = days.reduce((a, d) => a + d.missed, 0);
  return { days, totals: { serviced, missed, completion_rate: rate(serviced, missed) }, byZone };
}

// ---------- debts aging (chart 4) ----------
// Open debts (unpaid + partial) of the debts register by age bucket, per
// currency, remaining amounts — the Debts page's own view and rules.
async function debtsAging({ tz, today, zoneId }, client = pool) {
  const { debtViewSql } = require('../routes/debts');
  const params = [tz, today];
  const scopeWhere = [];
  if (zoneId !== null) { params.push(zoneId); scopeWhere.push(`c.zone_id = $${params.length}`); }
  const rows = (await client.query(
    `${debtViewSql(scopeWhere)}
     SELECT dv.currency, dv.age_bucket, COALESCE(SUM(dv.remaining), 0) AS amount, COUNT(*)::int AS n
     FROM dv WHERE dv.state IN ('unpaid', 'partial') GROUP BY 1, 2`, params)).rows;
  const out = emptyAging();
  for (const r of rows) {
    const cell = out[curOf(r.currency)][r.age_bucket];
    if (!cell) continue;
    cell.amount = r2(cell.amount + Number(r.amount));
    cell.count += r.n;
  }
  return out;
}
function emptyAging() {
  const one = () => Object.fromEntries(AGE_BUCKETS.map((b) => [b, { amount: 0, count: 0 }]));
  return { USD: one(), SLSH: one() };
}

// ---------- top collectors (chart 5) ----------
// getCollectorPerformance rows are per (collector, district): merged per
// collector, ranked by serviced.
async function topCollectors({ win, zoneId }, client = pool) {
  const rows = await getCollectorPerformance({ zoneId, employeeId: null, periodStart: win.start, periodEnd: win.end }, client);
  const by = new Map();
  for (const r of rows) {
    const x = by.get(r.employee_id) || { employee_id: r.employee_id, name: r.collector_name || null, serviced: 0, missed: 0, assigned: 0 };
    x.serviced += r.serviced; x.missed += r.missed; x.assigned += r.assigned;
    by.set(r.employee_id, x);
  }
  return [...by.values()]
    .filter((x) => x.assigned > 0)
    .map((x) => ({ ...x, completion_rate: x.assigned > 0 ? Math.round((x.serviced / x.assigned) * 1000) / 10 : null }))
    .sort((a, b) => b.serviced - a.serviced || (b.completion_rate ?? 0) - (a.completion_rate ?? 0) || a.employee_id - b.employee_id)
    .slice(0, TOP_N);
}

// ---------- district comparison (chart 6) ----------
async function districtRows({ zoneId, money, visits }, client = pool) {
  const params = [];
  let where = '';
  if (zoneId !== null) { params.push(zoneId); where = 'WHERE z.id = $1'; }
  const zones = (await client.query(`SELECT z.id, z.name FROM zones z ${where} ORDER BY z.name`, params)).rows;
  return zones.map((z) => {
    const v = visits.byZone.get(z.id) || { serviced: 0, missed: 0 };
    return { zone_id: z.id, name: districtLabel(z.name) || z.name, received_usd_eq: r2(money.byZone.get(z.id) || 0), serviced: v.serviced, missed: v.missed };
  });
}

// ---------- top owing Sub Zones (chart 7) ----------
async function topSubzones({ zoneId }, client = pool) {
  const params = [];
  let zoneSql = '';
  if (zoneId !== null) { params.push(zoneId); zoneSql = ` AND c.zone_id = $${params.length}`; }
  const inv = (await client.query(
    `SELECT i.id, c.route_id FROM invoices i JOIN customers c ON c.id = i.customer_id
     WHERE i.status IN ('unpaid', 'partial') AND c.route_id IS NOT NULL${zoneSql}`, params)).rows;
  if (!inv.length) return { rows: [], unconverted: 0 };
  const balances = await getInvoiceBalancesBulk(inv.map((r) => r.id), client);
  const by = new Map();
  let unconverted = 0;
  for (const i of inv) {
    const b = balances.get(i.id);
    if (!b || !(b.outstanding > 0.005)) continue;
    const x = by.get(i.route_id) || { route_id: i.route_id, usd_eq: 0, usd: 0, slsh: 0, invoices: 0 };
    x[b.currency === 'SLSH' ? 'slsh' : 'usd'] += b.outstanding;
    if (b.usd) x.usd_eq += b.usd.outstanding; else unconverted += 1;
    x.invoices += 1;
    by.set(i.route_id, x);
  }
  const top = [...by.values()].sort((a, b) => b.usd_eq - a.usd_eq || a.route_id - b.route_id).slice(0, TOP_N);
  if (!top.length) return { rows: [], unconverted };
  const names = new Map((await client.query(
    `SELECT r.id, r.name, r.code, g.code AS group_code, g.name AS group_name, z.name AS zone_name
     FROM routes r JOIN groups g ON g.id = r.group_id JOIN zones z ON z.id = g.zone_id
     WHERE r.id = ANY($1::int[])`, [top.map((x) => x.route_id)])).rows.map((r) => [r.id, r]));
  return {
    unconverted,
    rows: top.map((x) => {
      const n = names.get(x.route_id) || {};
      return {
        route_id: x.route_id,
        name: (n.name || '').trim() || (n.code || '').trim() || `#${x.route_id}`,
        path: [districtLabel(n.zone_name), groupLabel(n.group_code, n.group_name)].filter(Boolean).join(' › '),
        usd_eq: r2(x.usd_eq), usd: r2(x.usd), slsh: r2(x.slsh), invoices: x.invoices,
      };
    }),
  };
}

// ---------- fleet cost per month (chart 8) ----------
async function fleetCosts({ today, zoneId, rate }, client = pool) {
  const months = fleetMonths(today);
  const first = `${months[0]}-01`;
  const end = nextMonthStart(months[months.length - 1]);
  const params = [first, end];
  let zoneSql = '';
  if (zoneId !== null) { params.push(zoneId); zoneSql = ` AND t.zone_id = $${params.length}`; }
  const truckScope = `JOIN trucks t ON t.id = x.truck_id AND t.status <> 'retired'${zoneSql}`;
  const [fuel, maint] = await Promise.all([
    client.query(
      `SELECT to_char(x.record_date, 'YYYY-MM') AS month, x.currency, SUM(x.cost) AS total
       FROM truck_fuel_records x ${truckScope}
       WHERE x.record_date >= $1::date AND x.record_date < $2::date GROUP BY 1, 2`, params),
    client.query(
      `SELECT to_char(COALESCE(x.completed_at, x.created_at), 'YYYY-MM') AS month, x.currency, SUM(x.cost) AS total
       FROM truck_maintenance_records x ${truckScope}
       WHERE x.status = 'completed' AND COALESCE(x.completed_at, x.created_at) >= $1::date
         AND COALESCE(x.completed_at, x.created_at) < $2::date GROUP BY 1, 2`, params),
  ]);
  const by = new Map(months.map((m) => [m, { month: m, fuel_usd: 0, maintenance_usd: 0, unconverted: 0 }]));
  const add = (rows, key) => {
    for (const r of rows) {
      const m = by.get(r.month);
      if (!m) continue;
      const u = toUsd(r.total, r.currency === 'SLSH' ? 'SLSH' : 'USD', rate);
      if (u === null) m.unconverted += 1; else m[key] += u;
    }
  };
  add(fuel.rows, 'fuel_usd');
  add(maint.rows, 'maintenance_usd');
  return [...by.values()].map((m) => ({ ...m, fuel_usd: r2(m.fuel_usd), maintenance_usd: r2(m.maintenance_usd) }));
}

// Zero-filled response for a scoped user without a district (fail closed).
function emptyCharts({ days, win, tz, includeFleet, today }) {
  const money = { days: win.dates.map((d) => ({ date: d, usd_eq: emptyMethods(), usd: emptyMethods(), slsh: emptyMethods(), total_usd_eq: 0, count: 0 })) };
  const methods = {};
  for (const m of METHODS) methods[m] = { usd_eq: 0, usd: 0, slsh: 0, count: 0 };
  return {
    days, from: win.from, to: win.to, timezone: tz, zone_id: null, exchange_rate: null,
    money_by_day: money.days,
    payments_by_method: { ...methods, total_usd_eq: 0, count: 0 },
    visits_by_day: win.dates.map((d) => ({ date: d, serviced: 0, missed: 0, completion_rate: null })),
    visits_totals: { serviced: 0, missed: 0, completion_rate: null },
    debts_aging: emptyAging(),
    top_collectors: [],
    districts: [],
    top_subzones: [], top_subzones_unconverted: 0,
    fleet_by_month: includeFleet ? fleetMonths(today).map((m) => ({ month: m, fuel_usd: 0, maintenance_usd: 0, unconverted: 0 })) : null,
  };
}

// Every series for one scope. zoneId: null = company-wide, else a district.
async function buildCharts({ days, tz, zoneId, includeFleet, now = new Date() }, client = pool) {
  const win = resolveWindow(days, tz, now);
  const today = win.to;
  const rate = await currentRate(client);
  const [money, visits, aging, collectors, subzones, fleet] = await Promise.all([
    moneySeries({ tz, win, zoneId }, client),
    visitSeries({ tz, win, zoneId }, client),
    debtsAging({ tz, today, zoneId }, client),
    topCollectors({ win, zoneId }, client),
    topSubzones({ zoneId }, client),
    includeFleet ? fleetCosts({ today, zoneId, rate }, client) : Promise.resolve(null),
  ]);
  const districts = await districtRows({ zoneId, money, visits }, client);
  return {
    days, from: win.from, to: win.to, timezone: tz, zone_id: zoneId, exchange_rate: rate,
    money_by_day: money.days,
    payments_by_method: money.methods,
    visits_by_day: visits.days,
    visits_totals: visits.totals,
    debts_aging: aging,
    top_collectors: collectors,
    districts,
    top_subzones: subzones.rows, top_subzones_unconverted: subzones.unconverted,
    fleet_by_month: fleet,
  };
}

module.exports = { ALLOWED_DAYS, DEFAULT_DAYS, AGE_BUCKETS, parseDays, resolveWindow, fleetMonths, buildCharts, emptyCharts };
