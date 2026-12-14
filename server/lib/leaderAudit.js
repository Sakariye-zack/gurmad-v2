// Collector money chain, phase 6 — the Cashier / Group leader's AUDIT of one
// of his collectors. STRICTLY READ-ONLY (no write power anywhere in this
// module) and strictly scoped by lib/cashierScope.js: the caller passes the
// scope he resolved for the viewing cashier; every query is additionally
// restricted to customers of the cashier's Sub Zones, so a collector who
// also works another cashier's Sub Zone never exposes that cashier's data.
//
// Everything reuses the single existing definitions:
//   - money received / reversed        lib/moneyReceived (RECEIVED_SQL, PAYMENT_CUSTOMER_FROM)
//   - covered by a live cashout         lib/cashoutCalculations COVERED_SQL
//   - unconfirmed field eDahab / ZAAD   lib/cashoutCalculations FIELD_UNVERIFIED_SQL
//   - debts with aging + follow-ups     routes/debts debtViewSql
//   - company-local days                lib/autoBilling getTimezone / localParts
const { pool } = require('../db');
const moneyReceived = require('./moneyReceived');
const { COVERED_SQL, FIELD_UNVERIFIED_SQL, UNAPPLIED_COVERED_SQL } = require('./cashoutCalculations');
const { getTimezone, localParts, shiftDate } = require('./autoBilling');

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const curOf = (c) => (c === 'SLSH' ? 'SLSH' : 'USD');
const blank = () => ({ USD: 0, SLSH: 0 });

// Flag thresholds. Simple, documented, and sent to the client so the screen
// can state them. All windows are rolling (relative to "now"), independent of
// the date filter the leader chose.
const FLAG_THRESHOLDS = Object.freeze({
  NOT_HANDED_OVER_DAYS: 1,        // received payments older than this and covered by no live cashout
  NOT_HANDED_OVER_CRITICAL_DAYS: 3,
  REVERSED_COUNT: 3,              // this many reversed payments ...
  REVERSED_WINDOW_DAYS: 30,       // ... within this window
  SHORTAGE_COUNT: 2,              // this many level-1 shortages ...
  SHORTAGE_WINDOW_DAYS: 30,       // ... within this window
  ELECTRONIC_UNCONFIRMED_HOURS: 24, // manual eDahab / ZAAD not checked against the statement
  CASH_NO_VISIT_WINDOW_DAYS: 14,  // cash taken from a customer with no serviced visit that day
});
const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;
const RANGE_MAX_DAYS = 366;
const RECON_MAX_DAYS = 92;
const EXPORT_MAX_ROWS = 10000;
const SAMPLE_IDS = 10;
const UNAPPLIED_LIMIT = 200;
const METHODS = ['cash', 'zaad', 'edahab', 'slsh', 'debt'];
const CURRENCIES = ['USD', 'SLSH'];
const PAYMENT_STATUSES = ['recorded', 'reversed'];
const AGE_BUCKETS = ['0_30', '31_60', '61_90', '90_plus'];
const CUSTOMER_STATUSES = ['pending', 'active', 'rejected', 'suspended', 'archived'];
const DATASETS = ['payments', 'reconciliation', 'debts', 'shortages', 'customers'];

const LOCAL_MIDNIGHT = (expr, tzParam) => `((((${expr})::date)::timestamp AT TIME ZONE ${tzParam})::timestamp)`;
const LOCAL_DAY = (col, tzParam) => `((${col})::timestamptz AT TIME ZONE ${tzParam})::date`;

const isoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
  && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

// Validates + defaults the query (date range, paging, filters). Returns
// { value } or { error }. `maxDays` bounds the range.
function parseQuery(q, { today, defaultDays = 30, maxDays = RANGE_MAX_DAYS } = {}) {
  const out = {};
  const from = q.date_from === undefined || q.date_from === '' ? null : q.date_from;
  const to = q.date_to === undefined || q.date_to === '' ? null : q.date_to;
  if ((from !== null && !isoDate(from)) || (to !== null && !isoDate(to))) return { error: 'date_from / date_to must be YYYY-MM-DD.' };
  out.to = to || today;
  out.from = from || shiftDate(out.to, -(defaultDays - 1));
  if (out.from > out.to) return { error: 'date_from must not be after date_to.' };
  if (daysBetween(out.from, out.to) + 1 > maxDays) return { error: `The date range may not exceed ${maxDays} days.` };
  const page = q.page === undefined ? 1 : Number(q.page);
  const pageSize = q.page_size === undefined ? PAGE_DEFAULT : Number(q.page_size);
  if (!Number.isInteger(page) || page < 1 || page > 100000) return { error: 'page must be a positive integer.' };
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_MAX) return { error: `page_size must be 1-${PAGE_MAX}.` };
  out.page = page; out.pageSize = pageSize; out.offset = (page - 1) * pageSize;
  const pick = (key, allowed) => {
    const v = q[key];
    if (v === undefined || v === '') return null;
    return typeof v === 'string' && allowed.includes(v) ? v : undefined;
  };
  for (const [key, allowed] of [['method', METHODS], ['currency', CURRENCIES], ['status', PAYMENT_STATUSES], ['bucket', AGE_BUCKETS]]) {
    const v = pick(key, allowed);
    if (v === undefined) return { error: `Invalid ${key} filter.` };
    out[key] = v;
  }
  return { value: out };
}

async function context(scope, collectorId, receiverId, client) {
  const tz = await getTimezone();
  const today = localParts(new Date(), tz).date;
  return { tz, today, routeIds: scope.routeIds || [], collectorId: Number(collectorId), receiverId: Number(receiverId), client };
}

// The collector of the cashier's scope, or null (a missing collector and one
// outside the scope look the same: the caller answers 404).
async function loadCollector(scope, collectorId, client = pool) {
  if (!scope || !Array.isArray(scope.collectorUserIds) || !scope.collectorUserIds.includes(Number(collectorId))) return null;
  const r = await client.query(
    `SELECT u.id, u.username, u.full_name, u.is_active,
            (SELECT string_agg(COALESCE(r.name, r.code), ', ' ORDER BY r.id) FROM routes r WHERE r.collector_user_id = u.id AND r.id = ANY($2::int[])) AS subzones
     FROM v2_users u WHERE u.id = $1 AND u.role = 'collector'`, [collectorId, scope.routeIds || []]);
  const u = r.rows[0];
  return u ? { collector_id: u.id, name: u.full_name || u.username, username: u.username, is_active: u.is_active, subzones: u.subzones || null } : null;
}

const paged = (rows, q) => ({
  rows, page: q.page, page_size: q.pageSize,
  total: rows.length ? Number(rows[0].total_count) : 0,
});
const stripTotal = ({ total_count: _t, ...rest }) => rest;

// ---------------------------------------------------------------------
// Collections: every payment the collector recorded for customers of the
// cashier's Sub Zones, with the audit columns.
// ---------------------------------------------------------------------
const PAYMENT_SELECT = `
  SELECT p.id, p.created_at, p.method, p.currency, p.amount, p.amount_usd, p.status, p.reference_code, p.channel,
         p.reversed_at, p.reversed_reason, p.invoice_id, mr_i.invoice_number, p.debt_id,
         mr_c.id AS customer_id, COALESCE(mr_c.business_name, mr_c.name) AS customer_name, mr_c.customer_number,
         (${FIELD_UNVERIFIED_SQL('p')} AND p.status = 'recorded' AND NOT ${COVERED_SQL('p')}) AS electronic_unconfirmed,
         cov.cashout_number AS covered_by_cashout, cov.status AS covered_by_status,
         COUNT(*) OVER()::int AS total_count`;
const PAYMENT_FROM = `${moneyReceived.PAYMENT_CUSTOMER_FROM('p')}
  LEFT JOIN LATERAL (SELECT co.cashout_number, co.status FROM cashouts co
                     WHERE co.level = 1 AND co.cashier_id = p.cashier_id AND co.status IN ('pending', 'approved')
                       AND co.covered_payment_ids @> ARRAY[p.id] ORDER BY co.id DESC LIMIT 1) cov ON TRUE`;

function paymentWhere(ctx, q) {
  const params = [ctx.tz, ctx.collectorId, ctx.routeIds, q.from, q.to];
  const where = [
    'p.cashier_id = $2', 'mr_c.route_id = ANY($3::int[])',
    `p.created_at >= ${LOCAL_MIDNIGHT('$4', '$1')}`, `p.created_at < ${LOCAL_MIDNIGHT('$5::date + 1', '$1')}`,
  ];
  if (q.method) { params.push(q.method); where.push(`p.method = $${params.length}`); }
  if (q.currency) { params.push(q.currency); where.push(`p.currency = $${params.length}`); }
  if (q.status) { params.push(q.status); where.push(`p.status = $${params.length}`); }
  return { params, where };
}

async function listPayments(ctx, q, { limit = q.pageSize, offset = q.offset } = {}) {
  const { params, where } = paymentWhere(ctx, q);
  params.push(limit, offset);
  const rows = (await ctx.client.query(
    `${PAYMENT_SELECT} ${PAYMENT_FROM} WHERE ${where.join(' AND ')}
     ORDER BY p.created_at DESC, p.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  const view = rows.map((r) => ({ ...stripTotal(r), amount: Number(r.amount), amount_usd: Number(r.amount_usd) }));
  return { ...paged(rows, q), rows: view };
}

// Totals for the same filter (not just the page), through the one shared fold.
async function paymentTotals(ctx, q) {
  const { params, where } = paymentWhere(ctx, { ...q, method: null, currency: null, status: null });
  const rows = (await ctx.client.query(
    `${moneyReceived.GROUPED_SELECT('p')} ${PAYMENT_FROM} WHERE ${where.join(' AND ')} GROUP BY 1, 2, 3, 4, 5, 6`, params)).rows;
  const t = moneyReceived.foldPaymentRows(rows);
  return {
    count: t.count, by_currency: { USD: r2(t.by_currency.USD), SLSH: r2(t.by_currency.SLSH) },
    reversed_count: t.reversed_count, debt_marked_usd: r2(t.debt_usd),
  };
}

// ---------------------------------------------------------------------
// Daily reconciliation: per company-local day and currency — collected,
// handed over (covered by a live level-1 cashout), still to hand over.
// ---------------------------------------------------------------------
async function reconciliation(ctx, q) {
  const rows = (await ctx.client.query(
    `SELECT to_char(${LOCAL_DAY('p.created_at', '$1')}, 'YYYY-MM-DD') AS day, p.currency,
            COALESCE(SUM(p.amount) FILTER (WHERE ${moneyReceived.RECEIVED_SQL('p')}), 0) AS collected,
            COALESCE(SUM(p.amount) FILTER (WHERE ${moneyReceived.RECEIVED_SQL('p')} AND ${COVERED_SQL('p')}), 0) AS handed_over,
            COUNT(*) FILTER (WHERE ${moneyReceived.RECEIVED_SQL('p')})::int AS received_count,
            COUNT(*) FILTER (WHERE p.status = 'reversed')::int AS reversed_count
     ${PAYMENT_FROM}
     WHERE p.cashier_id = $2 AND mr_c.route_id = ANY($3::int[])
       AND p.created_at >= ${LOCAL_MIDNIGHT('$4', '$1')} AND p.created_at < ${LOCAL_MIDNIGHT('$5::date + 1', '$1')}
     GROUP BY 1, 2 ORDER BY 1 DESC`, [ctx.tz, ctx.collectorId, ctx.routeIds, q.from, q.to])).rows;
  const byDay = new Map();
  const totals = { collected: blank(), handed_over: blank(), outstanding: blank() };
  for (const r of rows) {
    if (!byDay.has(r.day)) byDay.set(r.day, { date: r.day, collected: blank(), handed_over: blank(), outstanding: blank(), received_count: 0, reversed_count: 0 });
    const d = byDay.get(r.day);
    const c = curOf(r.currency);
    const collected = Number(r.collected); const handed = Number(r.handed_over);
    d.collected[c] = r2(d.collected[c] + collected);
    d.handed_over[c] = r2(d.handed_over[c] + handed);
    d.outstanding[c] = r2(d.collected[c] - d.handed_over[c]);
    d.received_count += r.received_count; d.reversed_count += r.reversed_count;
    totals.collected[c] = r2(totals.collected[c] + collected);
    totals.handed_over[c] = r2(totals.handed_over[c] + handed);
  }
  for (const c of CURRENCIES) totals.outstanding[c] = r2(totals.collected[c] - totals.handed_over[c]);
  return { days: [...byDay.values()], totals };
}

// ---------------------------------------------------------------------
// Debts of the customers of this collector's Sub Zones, with aging and the
// last follow-up. Open debts only (unpaid / partial).
// ---------------------------------------------------------------------
async function debts(ctx, q) {
  const debtsRouter = require('../routes/debts');
  const base = [ctx.tz, ctx.today, ctx.routeIds, ctx.collectorId];
  const scopeWhere = ['c.route_id = ANY($3::int[])', 'r.collector_user_id = $4'];
  const view = debtsRouter.debtViewSql(scopeWhere);
  const aging = (await ctx.client.query(
    `${view} SELECT dv.currency, dv.age_bucket, COALESCE(SUM(dv.remaining), 0) AS remaining, COUNT(*)::int AS n, COUNT(DISTINCT dv.customer_id)::int AS customers
     FROM dv WHERE dv.state IN ('unpaid', 'partial') GROUP BY 1, 2`, base)).rows;
  const summary = { outstanding: blank(), open_count: 0, aging: { USD: {}, SLSH: {} } };
  for (const c of CURRENCIES) for (const b of AGE_BUCKETS) summary.aging[c][b] = 0;
  for (const a of aging) {
    const c = curOf(a.currency);
    summary.outstanding[c] = r2(summary.outstanding[c] + Number(a.remaining));
    summary.aging[c][a.age_bucket] = r2(summary.aging[c][a.age_bucket] + Number(a.remaining));
    summary.open_count += a.n;
  }
  const params = [...base];
  const extra = [`dv.state IN ('unpaid', 'partial')`];
  if (q.bucket) { params.push(q.bucket); extra.push(`dv.age_bucket = $${params.length}`); }
  if (q.currency) { params.push(q.currency); extra.push(`dv.currency = $${params.length}`); }
  params.push(q.pageSize, q.offset);
  const rows = (await ctx.client.query(
    `${view} SELECT dv.id, dv.customer_id, COALESCE(dv.business_name, dv.customer_name) AS customer_name, dv.customer_number,
            dv.currency, dv.remaining, dv.state, dv.age_days, dv.age_bucket, dv.source, dv.promise_state, dv.promise_date, dv.last_followup_at,
            COUNT(*) OVER()::int AS total_count
     FROM dv WHERE ${extra.join(' AND ')} ORDER BY dv.age_days DESC, dv.id ASC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return { ...paged(rows, q), rows: rows.map((r) => ({ ...stripTotal(r), remaining: Number(r.remaining), age_days: Number(r.age_days) })), summary };
}

// ---------------------------------------------------------------------
// Customers this collector registered in the field (status counts + list).
// ---------------------------------------------------------------------
async function registeredCustomers(ctx, q) {
  const baseWhere = `c.registered_by = $1 AND c.registered_via = 'collector' AND c.route_id = ANY($2::int[])
    AND c.created_at >= ${LOCAL_MIDNIGHT('$3', '$5')} AND c.created_at < ${LOCAL_MIDNIGHT('$4::date + 1', '$5')}`;
  const baseParams = [ctx.collectorId, ctx.routeIds, q.from, q.to, ctx.tz];
  const counts = { pending: 0, approved: 0, rejected: 0, other: 0, total: 0 };
  for (const r of (await ctx.client.query(`SELECT c.status, COUNT(*)::int AS n FROM customers c WHERE ${baseWhere} GROUP BY 1`, baseParams)).rows) {
    const k = r.status === 'pending' ? 'pending' : r.status === 'rejected' ? 'rejected' : r.status === 'active' ? 'approved' : 'other';
    counts[k] += r.n; counts.total += r.n;
  }
  const params = [...baseParams];
  let statusWhere = '';
  if (q.statusFilter) { params.push(q.statusFilter); statusWhere = ` AND c.status = $${params.length}`; }
  params.push(q.pageSize, q.offset);
  const rows = (await ctx.client.query(
    `SELECT c.id, c.customer_number, COALESCE(c.business_name, c.name) AS name, c.status, c.created_at, c.approved_at, c.rejected_at, c.rejection_reason,
            COUNT(*) OVER()::int AS total_count
     FROM customers c WHERE ${baseWhere}${statusWhere}
     ORDER BY c.created_at DESC, c.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return { ...paged(rows, q), rows: rows.map(stripTotal), counts };
}

// ---------------------------------------------------------------------
// Shortage history (level-1 handovers HE received from this collector).
// ---------------------------------------------------------------------
async function shortages(ctx, q) {
  const rows = (await ctx.client.query(
    `SELECT cs.id, cs.cashout_id, co.cashout_number, co.status AS cashout_status, cs.shortage_amount, cs.currency, cs.status, cs.reason,
            cs.created_at, cs.resolved_amount, cs.resolved_at, COUNT(*) OVER()::int AS total_count
     FROM cashout_shortages cs JOIN cashouts co ON co.id = cs.cashout_id
     WHERE cs.cashier_id = $1 AND co.level = 1 AND co.receiver_user_id = $2
     ORDER BY cs.created_at DESC, cs.id DESC LIMIT $3 OFFSET $4`, [ctx.collectorId, ctx.receiverId, q.pageSize, q.offset])).rows;
  const unpaid = (await ctx.client.query(
    `SELECT COALESCE(SUM(cs.shortage_amount), 0) AS total, COUNT(*)::int AS n
     FROM cashout_shortages cs JOIN cashouts co ON co.id = cs.cashout_id
     WHERE cs.cashier_id = $1 AND cs.status = 'unpaid' AND co.status IN ('pending', 'approved') AND co.level = 1 AND co.receiver_user_id = $2`,
    [ctx.collectorId, ctx.receiverId])).rows[0];
  return {
    ...paged(rows, q),
    rows: rows.map((r) => ({ ...stripTotal(r), shortage_amount: Number(r.shortage_amount), resolved_amount: r.resolved_amount === null ? null : Number(r.resolved_amount) })),
    summary: { unpaid_total: r2(unpaid.total), unpaid_count: unpaid.n },
  };
}

// Unapplied field collections (cash he took that the system could not apply).
async function unappliedItems(ctx) {
  const rows = (await ctx.client.query(
    `SELECT f.id, f.customer_id, COALESCE(fc.business_name, fc.name) AS customer_name, fc.customer_number, f.amount, f.currency, f.method,
            f.reference_code, f.reject_code, f.captured_at, f.created_at, ${UNAPPLIED_COVERED_SQL('f')} AS in_handover
     FROM field_collections_unapplied f LEFT JOIN customers fc ON fc.id = f.customer_id
     WHERE f.collector_user_id = $1 AND f.status = 'open' AND (f.customer_id IS NULL OR fc.route_id = ANY($2::int[]))
     ORDER BY f.created_at ASC, f.id ASC LIMIT ${UNAPPLIED_LIMIT}`, [ctx.collectorId, ctx.routeIds])).rows;
  return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
}

// Visit / proof-of-service summary: his serviced / missed marks on the
// cashier's Sub Zones in the period, and how many were geofence overrides.
async function visitSummary(ctx, q) {
  const rows = (await ctx.client.query(
    `SELECT bc.status, bc.proof_flag, COUNT(*)::int AS n
     FROM batch_customers bc JOIN batches b ON b.id = bc.batch_id
     WHERE b.route_id = ANY($2::int[]) AND bc.status <> 'pending'
       AND bc.status_at >= ${LOCAL_MIDNIGHT('$3', '$1')} AND bc.status_at < ${LOCAL_MIDNIGHT('$4::date + 1', '$1')}
       AND EXISTS (SELECT 1 FROM tasks t
                   JOIN task_resources tr ON tr.task_id = t.id AND tr.resource_type = 'collector'
                   JOIN employees e ON e.id = tr.resource_id
                   WHERE t.batch_id = b.id AND e.user_id = $5)
     GROUP BY 1, 2`, [ctx.tz, ctx.routeIds, q.from, q.to, ctx.collectorId])).rows;
  const out = { serviced: 0, missed: 0, skipped: 0, rescheduled: 0, geofence_override: 0, no_customer_location: 0 };
  for (const r of rows) {
    if (out[r.status] !== undefined) out[r.status] += r.n;
    if (r.status === 'serviced' && r.proof_flag === 'override') out.geofence_override += r.n;
    if (r.status === 'serviced' && r.proof_flag === 'no_customer_location') out.no_customer_location += r.n;
  }
  return out;
}

// ---------------------------------------------------------------------
// Flags (server computed, thresholds in FLAG_THRESHOLDS). Only the flags that
// are RAISED are returned.
// ---------------------------------------------------------------------
async function flags(ctx, now = new Date()) {
  const T = FLAG_THRESHOLDS;
  const nowIso = now.toISOString();
  const base = [ctx.tz, ctx.collectorId, ctx.routeIds, nowIso];
  // Queries that do not need the time zone use their own numbering (an unused
  // $1 would have no inferable type).
  const plain = [ctx.collectorId, ctx.routeIds, nowIso];
  const sums = (rows) => {
    const amounts = blank();
    for (const r of rows) amounts[curOf(r.currency)] = r2(amounts[curOf(r.currency)] + Number(r.amount));
    return amounts;
  };
  const sample = (rows) => rows.slice(0, SAMPLE_IDS).map((r) => r.id);
  const out = [];

  // 1. Received money older than a day that no live cashout covers.
  const notHanded = (await ctx.client.query(
    `SELECT p.id, p.currency, p.amount, p.created_at ${PAYMENT_FROM}
     WHERE p.cashier_id = $1 AND mr_c.route_id = ANY($2::int[]) AND ${moneyReceived.RECEIVED_SQL('p')} AND NOT ${COVERED_SQL('p')}
       AND p.created_at < ($3::timestamptz - make_interval(days => ${T.NOT_HANDED_OVER_DAYS}))
     ORDER BY p.created_at ASC, p.id ASC`, plain)).rows;
  if (notHanded.length) {
    const oldestDays = Math.floor((now.getTime() - new Date(notHanded[0].created_at).getTime()) / 86400000);
    out.push({
      code: 'not_handed_over', severity: oldestDays >= T.NOT_HANDED_OVER_CRITICAL_DAYS ? 'critical' : 'warning',
      count: notHanded.length, threshold: T.NOT_HANDED_OVER_DAYS, amounts: sums(notHanded), oldest_at: notHanded[0].created_at, oldest_days: oldestDays, sample_payment_ids: sample(notHanded),
    });
  }

  // 2. Cash with no serviced visit to that customer on that local day.
  const noVisit = (await ctx.client.query(
    `SELECT p.id, p.currency, p.amount ${PAYMENT_FROM}
     WHERE p.cashier_id = $2 AND mr_c.route_id = ANY($3::int[]) AND ${moneyReceived.RECEIVED_SQL('p')} AND p.method IN ('cash', 'slsh')
       AND p.created_at >= ($4::timestamptz - make_interval(days => ${T.CASH_NO_VISIT_WINDOW_DAYS}))
       AND NOT EXISTS (SELECT 1 FROM batch_customers bc WHERE bc.customer_id = mr_c.id AND bc.status = 'serviced'
                       AND ${LOCAL_DAY('bc.status_at', '$1')} = ${LOCAL_DAY('p.created_at', '$1')})
     ORDER BY p.created_at DESC, p.id DESC`, base)).rows;
  if (noVisit.length) {
    out.push({ code: 'cash_without_visit', severity: 'warning', count: noVisit.length, threshold: 1, window_days: T.CASH_NO_VISIT_WINDOW_DAYS, amounts: sums(noVisit), sample_payment_ids: sample(noVisit) });
  }

  // 3. Many reversed payments.
  const reversed = (await ctx.client.query(
    `SELECT p.id, p.currency, p.amount ${PAYMENT_FROM}
     WHERE p.cashier_id = $1 AND mr_c.route_id = ANY($2::int[]) AND p.status = 'reversed' AND p.method <> 'debt'
       AND p.created_at >= ($3::timestamptz - make_interval(days => ${T.REVERSED_WINDOW_DAYS}))
     ORDER BY p.created_at DESC, p.id DESC`, plain)).rows;
  if (reversed.length >= T.REVERSED_COUNT) {
    out.push({ code: 'many_reversed', severity: 'warning', count: reversed.length, threshold: T.REVERSED_COUNT, window_days: T.REVERSED_WINDOW_DAYS, amounts: sums(reversed), sample_payment_ids: sample(reversed) });
  }

  // 4. Repeated shortages on his level-1 handovers.
  const shorts = (await ctx.client.query(
    `SELECT cs.id, cs.currency, cs.shortage_amount AS amount FROM cashout_shortages cs JOIN cashouts co ON co.id = cs.cashout_id
     WHERE cs.cashier_id = $1 AND co.level = 1 AND co.receiver_user_id = $2
       AND cs.created_at >= ($3::timestamptz - make_interval(days => ${T.SHORTAGE_WINDOW_DAYS}))`, [ctx.collectorId, ctx.receiverId, nowIso])).rows;
  if (shorts.length >= T.SHORTAGE_COUNT) {
    out.push({ code: 'repeated_shortages', severity: 'critical', count: shorts.length, threshold: T.SHORTAGE_COUNT, window_days: T.SHORTAGE_WINDOW_DAYS, amounts: sums(shorts), sample_payment_ids: [] });
  }

  // 5. Manual eDahab / ZAAD still unconfirmed against the statement.
  const unconfirmed = (await ctx.client.query(
    `SELECT p.id, p.currency, p.amount, p.created_at ${PAYMENT_FROM}
     WHERE p.cashier_id = $1 AND mr_c.route_id = ANY($2::int[]) AND ${moneyReceived.RECEIVED_SQL('p')} AND ${FIELD_UNVERIFIED_SQL('p')} AND NOT ${COVERED_SQL('p')}
       AND p.created_at < ($3::timestamptz - make_interval(hours => ${T.ELECTRONIC_UNCONFIRMED_HOURS}))
     ORDER BY p.created_at ASC, p.id ASC`, plain)).rows;
  if (unconfirmed.length) {
    out.push({ code: 'electronic_unconfirmed', severity: 'warning', count: unconfirmed.length, threshold: T.ELECTRONIC_UNCONFIRMED_HOURS, amounts: sums(unconfirmed), oldest_at: unconfirmed[0].created_at, sample_payment_ids: sample(unconfirmed) });
  }
  return out;
}

// The header screen: who, totals, flags, unapplied items, customers
// registered, visits. Everything cheap; the lists are separate endpoints.
async function summary(scope, collectorId, receiverId, query, client = pool) {
  const collector = await loadCollector(scope, collectorId, client);
  if (!collector) return { notFound: true };
  const ctx = await context(scope, collectorId, receiverId, client);
  const q = parseQuery(query, { today: ctx.today, defaultDays: 30 });
  if (q.error) return { error: q.error };
  const [totals, recon, flagList, unapplied, registered, visits] = await Promise.all([
    paymentTotals(ctx, q.value), reconciliation(ctx, { ...q.value, from: q.value.from }), flags(ctx), unappliedItems(ctx),
    registeredCustomers(ctx, { ...q.value, pageSize: 1, offset: 0, page: 1 }), visitSummary(ctx, q.value),
  ]);
  return {
    data: {
      collector, period: { from: q.value.from, to: q.value.to }, timezone: ctx.tz, date: ctx.today,
      totals, outstanding_to_hand_over: recon.totals.outstanding,
      flags: flagList, thresholds: FLAG_THRESHOLDS,
      unapplied: { count: unapplied.length, items: unapplied },
      customers_registered: registered.counts, visits,
    },
  };
}

// One dataset page (or, with `all`, up to EXPORT_MAX_ROWS + 1 rows for CSV).
async function dataset(name, scope, collectorId, receiverId, query, client = pool, { all = false } = {}) {
  const collector = await loadCollector(scope, collectorId, client);
  if (!collector) return { notFound: true };
  const ctx = await context(scope, collectorId, receiverId, client);
  const maxDays = name === 'reconciliation' ? RECON_MAX_DAYS : RANGE_MAX_DAYS;
  const q = parseQuery(query, { today: ctx.today, defaultDays: name === 'reconciliation' ? 14 : 30, maxDays });
  if (q.error) return { error: q.error };
  const v = q.value;
  if (name === 'customers') {
    const sf = query.customer_status === undefined || query.customer_status === '' ? null : query.customer_status;
    if (sf !== null && !CUSTOMER_STATUSES.includes(sf)) return { error: 'Invalid customer_status filter.' };
    v.statusFilter = sf;
  }
  if (all) { v.page = 1; v.pageSize = EXPORT_MAX_ROWS + 1; v.offset = 0; }
  const fn = { payments: listPayments, reconciliation, debts, shortages, customers: registeredCustomers }[name];
  const data = await fn(ctx, v);
  return { data: { ...data, period: { from: v.from, to: v.to }, timezone: ctx.tz }, collector, ctx };
}

module.exports = {
  FLAG_THRESHOLDS, PAGE_DEFAULT, PAGE_MAX, EXPORT_MAX_ROWS, DATASETS, RECON_MAX_DAYS,
  parseQuery, loadCollector, summary, dataset, flags, context,
};
