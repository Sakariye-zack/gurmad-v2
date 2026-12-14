// Collector money chain, phase 2 — the cashier's "My collectors" page and
// his level-1 handover summary. READ-ONLY: nothing here writes, and every
// figure reuses the existing single definitions:
//   - collected per currency / method      lib/moneyReceived (fold + predicates)
//   - to hand over (cash / electronic /     lib/cashoutCalculations
//     unconfirmed / unapplied)               listCollectorHoldings (COVERED_SQL)
//   - customers' debts with aging           routes/debts.js debtViewSql (Debts V2)
//   - customers' total due (invoices+debts) lib/collectorMoney.loadMoneyBlocks
// Scope comes from lib/cashierScope.js (caller-resolved, fail closed): only
// the collectors of the cashier's scope, and only the customers of his Sub
// Zones. Set-based: a fixed number of queries for any number of collectors.
const { pool } = require('../db');
const moneyReceived = require('./moneyReceived');
const { listCollectorHoldings, UNAPPLIED_COVERED_SQL } = require('./cashoutCalculations');
const { getTimezone, localParts } = require('./autoBilling');
const { loadMoneyBlocks } = require('./collectorMoney');
const { EPSILON } = require('./financialCalculations');

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const curOf = (c) => (c === 'SLSH' ? 'SLSH' : 'USD');
const LOCAL_MIDNIGHT = (expr) => `((((${expr})::date)::timestamp AT TIME ZONE $1)::timestamp)`;
const UNAPPLIED_LIMIT = 200;
const SHORTAGE_HISTORY = 10;

function summarise(t) {
  const b = t.by_bucket;
  return {
    count: t.count,
    by_currency: { USD: r2(t.by_currency.USD), SLSH: r2(t.by_currency.SLSH) },
    by_method: {
      USD: { cash: r2(b.USD.cash), zaad: r2(b.USD.zaad), edahab: r2(b.USD.edahab) },
      SLSH: { cash: r2(b.SLSH.cash), zaad: r2(b.SLSH.zaad), edahab: r2(b.SLSH.edahab) },
    },
  };
}

// Money received by each collector in [from, to] (company-local days).
async function collectedByCollector(ids, routeIds, tz, from, to, client) {
  const rows = (await client.query(
    `${moneyReceived.GROUPED_SELECT('p')}, p.cashier_id AS collector_id
     ${moneyReceived.PAYMENT_CUSTOMER_FROM('p')}
     WHERE p.cashier_id = ANY($2::int[]) AND mr_c.route_id = ANY($5::int[])
       AND p.created_at >= ${LOCAL_MIDNIGHT('$3')} AND p.created_at < ${LOCAL_MIDNIGHT('$4::date + 1')}
     GROUP BY 1, 2, 3, 4, 5, 6, 10`, [tz, ids, from, to, routeIds])).rows;
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.collector_id)) by.set(r.collector_id, []);
    by.get(r.collector_id).push(r);
  }
  const out = new Map();
  for (const id of ids) out.set(id, summarise(moneyReceived.foldPaymentRows(by.get(id) || [])));
  return out;
}

const blankAging = () => ({ '0_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0 });

async function buildMyCollectors(scope, { dateFrom = null, dateTo = null, receiverId = null, client = pool } = {}) {
  const tz = await getTimezone();
  const today = localParts(new Date(), tz).date;
  const from = dateFrom || today;
  const to = dateTo || today;
  const base = { date: today, timezone: tz, period: { from, to }, collectors: [] };
  const ids = scope && Array.isArray(scope.collectorUserIds) ? scope.collectorUserIds : [];
  if (!ids.length) return base;
  const routeIds = scope.routeIds || [];

  const users = (await client.query(
    `SELECT u.id, u.username, u.full_name, u.is_active,
            (SELECT string_agg(COALESCE(r.name, r.code), ', ' ORDER BY r.id) FROM routes r WHERE r.collector_user_id = u.id AND r.id = ANY($2::int[])) AS subzones
     FROM v2_users u WHERE u.id = ANY($1::int[]) ORDER BY u.full_name, u.username`, [ids, routeIds])).rows;

  const todayTotals = await collectedByCollector(ids, routeIds, tz, today, today, client);
  const periodTotals = from === today && to === today ? todayTotals : await collectedByCollector(ids, routeIds, tz, from, to, client);
  const holdings = new Map((await listCollectorHoldings({ collectorUserIds: ids, leaderUserId: receiverId, client })).map((h) => [h.collector_id, h]));

  const unapplied = (await client.query(
    `SELECT f.id, f.collector_user_id, f.customer_id, COALESCE(fc.business_name, fc.name) AS customer_name, fc.customer_number,
            f.invoice_id, f.debt_id, f.amount, f.currency, f.method, f.reference_code, f.captured_at, f.reject_code, f.created_at,
            ${UNAPPLIED_COVERED_SQL('f')} AS in_handover
     FROM field_collections_unapplied f LEFT JOIN customers fc ON fc.id = f.customer_id
     WHERE f.collector_user_id = ANY($1::int[]) AND f.status = 'open'
     ORDER BY f.created_at ASC, f.id ASC LIMIT ${UNAPPLIED_LIMIT}`, [ids])).rows;

  // Debts V2 register, read-only: customers of the cashier's Sub Zones whose
  // Sub Zone collector is this collector.
  const debtsRouter = require('../routes/debts');
  const debtParams = [tz, today, routeIds, ids];
  const debtRows = (await client.query(
    `${debtsRouter.debtViewSql(['c.route_id = ANY($3::int[])', 'r.collector_user_id = ANY($4::int[])'])}
     SELECT rr.collector_user_id AS collector_id, dv.currency, dv.age_bucket,
            COALESCE(SUM(dv.remaining), 0) AS remaining, COUNT(*)::int AS n, COUNT(DISTINCT dv.customer_id)::int AS customers
     FROM dv JOIN routes rr ON rr.id = dv.route_id
     WHERE dv.state IN ('unpaid', 'partial')
     GROUP BY 1, 2, 3`, debtParams)).rows;

  // Total due per collector (open invoices + collectable debts, each amount
  // once — the collector app's own money-block rule).
  const owing = (await client.query(
    `SELECT c.id, r.collector_user_id FROM customers c JOIN routes r ON r.id = c.route_id
     WHERE r.id = ANY($1::int[]) AND r.collector_user_id = ANY($2::int[]) AND c.status NOT IN ('archived', 'pending', 'rejected')
       AND (EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = c.id AND i.status IN ('unpaid', 'partial'))
            OR EXISTS (SELECT 1 FROM debts d WHERE d.customer_id = c.id AND d.status = 'unpaid' AND (d.invoice_id IS NULL OR d.source = 'auto_invoice')))`,
    [routeIds, ids])).rows;
  const blocks = await loadMoneyBlocks(owing.map((o) => o.id), client);

  const shortages = (await client.query(
    `SELECT * FROM (
       SELECT cs.id, cs.cashier_id AS collector_id, cs.cashout_id, co.cashout_number, co.status AS cashout_status, co.level,
              cs.shortage_amount, cs.status, cs.reason, cs.created_at, cs.resolved_amount, cs.resolved_at,
              ROW_NUMBER() OVER (PARTITION BY cs.cashier_id ORDER BY cs.created_at DESC, cs.id DESC) AS rn
       FROM cashout_shortages cs JOIN cashouts co ON co.id = cs.cashout_id
       WHERE cs.cashier_id = ANY($1::int[]) AND co.level = 1 AND co.receiver_user_id = $2) x
     WHERE x.rn <= ${SHORTAGE_HISTORY} ORDER BY x.created_at DESC`, [ids, receiverId])).rows;
  const unpaidShort = new Map((await client.query(
    `SELECT cs.cashier_id AS collector_id, COALESCE(SUM(cs.shortage_amount), 0) AS total, COUNT(*)::int AS n
     FROM cashout_shortages cs JOIN cashouts co ON co.id = cs.cashout_id
     WHERE cs.cashier_id = ANY($1::int[]) AND cs.status = 'unpaid' AND co.status IN ('pending', 'approved') AND co.level = 1 AND co.receiver_user_id = $2
     GROUP BY 1`, [ids, receiverId])).rows.map((x) => [x.collector_id, x]));

  const handovers = new Map((await client.query(
    `SELECT cashier_id AS collector_id,
            COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
            COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'disputed')::int AS disputed,
            MAX(created_at) FILTER (WHERE status IN ('pending', 'approved')) AS last_at,
            MAX(period_end) FILTER (WHERE status IN ('pending', 'approved')) AS last_period_end
     FROM cashouts WHERE level = 1 AND cashier_id = ANY($1::int[]) ${receiverId ? 'AND receiver_user_id = $2' : ''}
     GROUP BY 1`, receiverId ? [ids, receiverId] : [ids])).rows.map((x) => [x.collector_id, x]));

  base.collectors = users.map((u) => {
    const h = holdings.get(u.id);
    const empty2 = { USD: 0, SLSH: 0 };
    const debts = { outstanding: { USD: 0, SLSH: 0 }, open_count: 0, customers_owing: 0, aging: { USD: blankAging(), SLSH: blankAging() } };
    for (const d of debtRows.filter((x) => x.collector_id === u.id)) {
      const c = curOf(d.currency);
      debts.outstanding[c] = r2(debts.outstanding[c] + Number(d.remaining));
      debts.aging[c][d.age_bucket] = r2((debts.aging[c][d.age_bucket] || 0) + Number(d.remaining));
      debts.open_count += d.n;
    }
    const due = { USD: 0, SLSH: 0 };
    let owingCustomers = 0;
    for (const o of owing.filter((x) => x.collector_user_id === u.id)) {
      const b = blocks.get(o.id);
      if (!b) continue;
      if (b.customer_total_due.USD > EPSILON || b.customer_total_due.SLSH > EPSILON) owingCustomers += 1;
      due.USD += b.customer_total_due.USD; due.SLSH += b.customer_total_due.SLSH;
    }
    debts.customers_owing = owingCustomers;
    const hv = handovers.get(u.id);
    const us = unpaidShort.get(u.id);
    const electronic = h ? h.electronic : empty2;
    const unconf = h ? h.electronic_unconfirmed : { USD: 0, SLSH: 0, count: 0 };
    return {
      collector_id: u.id, name: u.full_name || u.username, username: u.username, is_active: u.is_active, subzones: u.subzones || null,
      collected_today: todayTotals.get(u.id),
      collected_period: periodTotals.get(u.id),
      to_hand_over: {
        payment_count: h ? h.payment_count : 0,
        total: h ? h.amounts : empty2,
        cash: h ? h.cash : empty2,
        electronic_confirmed: { USD: r2(electronic.USD - unconf.USD), SLSH: r2(electronic.SLSH - unconf.SLSH) },
        electronic_unconfirmed: unconf,
        unapplied: h ? h.unapplied : { count: 0, amounts: empty2 },
        oldest_at: h ? h.oldest_at : null,
      },
      unapplied_items: unapplied.filter((x) => x.collector_user_id === u.id).map((x) => ({ ...x, amount: Number(x.amount) })),
      customers_due: { total_due: { USD: r2(due.USD), SLSH: r2(due.SLSH) }, debts },
      shortages: {
        unpaid_total_usd: us ? r2(us.total) : 0, unpaid_count: us ? us.n : 0,
        history: shortages.filter((x) => x.collector_id === u.id).map(({ rn: _rn, ...x }) => ({ ...x, shortage_amount: Number(x.shortage_amount), resolved_amount: x.resolved_amount === null ? null : Number(x.resolved_amount) })),
      },
      handovers: { pending: hv ? hv.pending : 0, disputed: hv ? hv.disputed : 0, last_at: hv ? hv.last_at : null, last_period_end: hv ? hv.last_period_end : null },
    };
  });
  return base;
}

// The cashier's level-1 summary on his Cashout page: status counts and
// "Cash I hold" = APPROVED, not yet settled (phase 3) level-1 receipts per
// currency and method (the counted actual amounts), plus what is counted
// but still pending.
async function cashierHandoverSummary(receiverId, client = pool) {
  const counts = (await client.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'pending')::int AS awaiting_ack,
            COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'disputed')::int AS disputed,
            COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'acknowledged')::int AS awaiting_approval,
            COUNT(*) FILTER (WHERE status = 'approved' AND settled_in_cashout_id IS NULL)::int AS approved_unsettled
     FROM cashouts WHERE level = 1 AND receiver_user_id = $1`, [receiverId])).rows[0];
  const rows = (await client.query(
    `SELECT status, breakdown FROM cashouts
     WHERE level = 1 AND receiver_user_id = $1 AND ((status = 'approved' AND settled_in_cashout_id IS NULL) OR status = 'pending')`, [receiverId])).rows;
  const blank = () => ({ USD: { cash: 0, zaad: 0, edahab: 0, total: 0 }, SLSH: { cash: 0, zaad: 0, edahab: 0, total: 0 } });
  const hold = blank();
  const pending = blank();
  for (const r of rows) {
    const b = r.breakdown;
    if (!b || !b.currencies) continue;
    const target = r.status === 'approved' ? hold : pending;
    for (const cur of ['USD', 'SLSH']) for (const m of ['cash', 'zaad', 'edahab']) {
      const v = Number((b.currencies[cur] && b.currencies[cur][m] && b.currencies[cur][m].actual) || 0);
      target[cur][m] += v; target[cur].total += v;
    }
  }
  for (const t of [hold, pending]) for (const cur of ['USD', 'SLSH']) for (const k of Object.keys(t[cur])) t[cur][k] = r2(t[cur][k]);
  // Phase 3: what he hands to Finance (his dual-control level-2 cashouts).
  const handingOver = (await client.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'pending')::int AS awaiting_my_confirmation,
            COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'acknowledged' AND second_confirmer_id IS NULL)::int AS awaiting_second_confirmation,
            COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'disputed')::int AS disputed,
            COUNT(*) FILTER (WHERE status = 'approved')::int AS approved
     FROM cashouts WHERE level = 2 AND dual_control AND cashier_id = $1`, [receiverId])).rows[0];
  return { level: 1, ...counts, cash_i_hold: hold, pending_receipts: pending, handing_over: handingOver };
}

module.exports = { buildMyCollectors, cashierHandoverSummary };
