// Collector money chain, phase 4 — the finance cash ledger (core).
//
// finance_ledger_entries is an APPEND-ONLY, signed cash ledger per currency:
//   income_cashout  + the counted money of an APPROVED level-2 cashout (the
//                     cash the Head of Finance team actually received);
//   income_other    + manual income (dual-confirmed above the threshold);
//   expense         - a recorded / confirmed expense (a void posts the
//                     compensating + entry, never deletes anything);
//   adjustment      +/- an admin-only correction with a reason.
// Balance per currency = SUM(amount). Every posting is idempotent through
// UNIQUE (source_type, source_id, currency, kind) and runs INSIDE the
// transaction of the state change it derives from, so the ledger can never
// disagree with its sources after a crash.
const { pool } = require('../db');
const ct = require('./companyTime');
const { getTimezone } = require('./autoBilling');
const { resolveZoneScope } = require('./zoneScope');

const CURRENCIES = ['USD', 'SLSH'];
const DEFAULT_THRESHOLD_USD = 50;
const KINDS = ['income_cashout', 'income_other', 'expense', 'adjustment'];
const MAX_USD = 10000000; // sanity ceiling for one movement (USD value)
const MAX_NATIVE = { USD: 10000000, SLSH: 100000000000 };
const MIN_REASON = 10;
const LATE_POST_DAYS = 7;
const r2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
const fail = (status, code, message) => ({ ok: false, status, error: { code, message } });

const FIN_ROLES = ['admin', 'head_of_cashiers'];
const READ_ROLES = ['admin', 'head_of_cashiers', 'gudoomiye'];
const ZONE_SCOPED = ['gudoomiye', 'zone_accountant'];

// Audit row on the SAME connection / transaction as the change it records.
async function auditFin(client, { actorId, actorUsername, action, entityType, entityId, before = null, after = null }) {
  await client.query(
    `INSERT INTO v2_audit_log (actor_id, actor_username, action, entity_type, entity_id, before_data, after_data)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [actorId ?? null, actorUsername || 'system', action, entityType, entityId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]);
}

function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// The dual-confirmation threshold in USD (admin-editable setting).
async function getDualThreshold(client = pool) {
  const r = await client.query('SELECT finance_expense_dual_threshold_usd AS t FROM company_settings WHERE id = 1');
  const v = r.rows[0] && r.rows[0].t !== null && r.rows[0].t !== undefined ? Number(r.rows[0].t) : DEFAULT_THRESHOLD_USD;
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_THRESHOLD_USD;
}

const DEFAULT_ADMIN_THRESHOLD_USD = 500;
// Second tier (admin-editable): above it the second confirmer must be an ADMIN.
// Never below the first tier (a smaller stored value is lifted to it).
async function getAdminThreshold(client = pool) {
  const r = await client.query('SELECT finance_expense_admin_threshold_usd AS a FROM company_settings WHERE id = 1');
  const raw = r.rows[0] && r.rows[0].a !== null && r.rows[0].a !== undefined ? Number(r.rows[0].a) : DEFAULT_ADMIN_THRESHOLD_USD;
  const v = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_ADMIN_THRESHOLD_USD;
  return Math.max(v, await getDualThreshold(client));
}

async function localToday(now = new Date()) {
  return ct.localDate(now, await getTimezone());
}

// Zone visibility: company-wide finance roles see everything; a zone-scoped
// role (gudoomiye) only his own district; a scoped role without a resolvable
// zone sees nothing (fail closed).
async function resolveScope(user, client = pool) {
  return resolveZoneScope(user, { scopedRoles: ZONE_SCOPED, client });
}

// WHERE fragment for a table alias; pushes onto params.
function scopeWhere(scope, alias, params) {
  if (scope.mode === 'all') return null;
  if (scope.mode === 'zone') { params.push(scope.zoneId); return `${alias}.zone_id = $${params.length}`; }
  return 'FALSE';
}

// What an approved level-2 cashout brought in, per currency: the counted
// (actual) totals of its breakdown. A legacy row without a counted breakdown
// only has the USD-equivalent actual_amount.
function cashoutIncomeLines(co) {
  const b = co && co.breakdown;
  const t = b && b.totals;
  // Only a COUNTED breakdown carries real per-currency received amounts; any
  // other shape (expected_only, missing) is a legacy row valued by actual_amount.
  if (b && b.mode === 'counted' && t && (t.USD || t.SLSH)) {
    return { USD: r2(Number((t.USD && t.USD.actual) || 0)), SLSH: r2(Number((t.SLSH && t.SLSH.actual) || 0)), legacy: false };
  }
  return { USD: r2(Number((co && co.actual_amount) || 0)), SLSH: 0, legacy: true };
}

// Inserts one ledger entry; returns the row, or null when it already exists
// (idempotent). Never updates or deletes.
async function postEntry(client, e) {
  if (!CURRENCIES.includes(e.currency)) throw new Error(`bad ledger currency ${e.currency}`);
  if (!KINDS.includes(e.kind)) throw new Error(`bad ledger kind ${e.kind}`);
  const amount = r2(e.amount);
  if (!Number.isFinite(amount) || amount === 0) return null;
  const r = await client.query(
    `INSERT INTO finance_ledger_entries (entry_date, kind, currency, amount, source_type, source_id, zone_id, created_by, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (source_type, source_id, currency, kind) DO NOTHING RETURNING *`,
    [e.entry_date, e.kind, e.currency, amount, e.source_type, e.source_id, e.zone_id ?? null, e.created_by ?? null, e.memo ? String(e.memo).slice(0, 500) : null]);
  return r.rows[0] || null;
}

// Income of an approved level-2 cashout (hooked into every approval path).
// Idempotent: calling it twice posts once. Level-1 hand-overs and
// cashouts that are not approved never post.
async function postCashoutIncome(client, cashout, actor = null) {
  if (!cashout || Number(cashout.level) !== 2 || cashout.status !== 'approved') return [];
  const lines = cashoutIncomeLines(cashout);
  const tz = await getTimezone();
  const when = cashout.approved_at ? new Date(cashout.approved_at) : new Date();
  const entry_date = ct.localDate(when, tz);
  const posted = [];
  for (const currency of CURRENCIES) {
    const row = await postEntry(client, {
      entry_date, kind: 'income_cashout', currency, amount: lines[currency], source_type: 'cashout', source_id: cashout.id,
      zone_id: cashout.zone_id, created_by: actor ? actor.id : null,
      memo: `Cashout ${cashout.cashout_number}${lines.legacy ? ' (legacy: no counted breakdown, USD equivalent of the recorded actual amount)' : ''}`,
    });
    if (row) posted.push(row);
  }
  if (posted.length) {
    await auditFin(client, {
      actorId: actor ? actor.id : null, actorUsername: actor ? actor.username : 'system', action: 'finance.income_posted', entityType: 'cashout', entityId: cashout.id,
      before: null, after: { cashout_number: cashout.cashout_number, entries: posted.map((p) => ({ currency: p.currency, amount: Number(p.amount) })) },
    });
  }
  return posted;
}

// One-off, idempotent: approved level-2 cashouts that predate the ledger (or
// were approved by any path that did not post). Each cashout is its own
// transaction; a re-run posts nothing new.
async function backfillCashoutIncome(actor = null) {
  const todo = (await pool.query(
    `SELECT co.* FROM cashouts co WHERE co.level = 2 AND co.status = 'approved'
       AND NOT EXISTS (SELECT 1 FROM finance_ledger_entries e WHERE e.source_type = 'cashout' AND e.source_id = co.id)
     ORDER BY co.id`)).rows;
  let cashouts = 0; let entries = 0;
  for (const co of todo) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = (await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [co.id])).rows[0];
      const posted = locked ? await postCashoutIncome(client, locked, actor) : [];
      await client.query('COMMIT');
      if (posted.length) { cashouts += 1; entries += posted.length; }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  if (cashouts > 0) {
    await auditFin(pool, { actorId: actor ? actor.id : null, actorUsername: actor ? actor.username : 'system', action: 'finance.ledger_backfill', entityType: 'finance_ledger', entityId: null, after: { cashouts, entries } });
  }
  return { cashouts, entries, scanned: todo.length };
}

// ---- reads ----

function ledgerFilters(f, params, scope) {
  const where = [];
  const w = scopeWhere(scope, 'e', params);
  if (w) where.push(w);
  if (f.currency) { params.push(f.currency); where.push(`e.currency = $${params.length}`); }
  if (f.zone_id !== undefined && f.zone_id !== null && scope.mode === 'all') { params.push(f.zone_id); where.push(`e.zone_id = $${params.length}`); }
  return where;
}

// Paginated ledger with a RUNNING BALANCE per currency. The running balance
// is computed over every entry the caller may see (scope + currency), THEN
// the display filters (dates / kind / source) are applied, so a filtered view
// still shows the true balance after each row.
async function listLedger(scope, f, { page, limit }) {
  const params = [];
  const base = ledgerFilters(f, params, scope);
  const outer = [];
  if (f.date_from) { params.push(f.date_from); outer.push(`r.entry_date >= $${params.length}`); }
  if (f.date_to) { params.push(f.date_to); outer.push(`r.entry_date <= $${params.length}`); }
  if (f.kind) { params.push(f.kind); outer.push(`r.kind = $${params.length}`); }
  if (f.source_type) { params.push(f.source_type); outer.push(`r.source_type = $${params.length}`); }
  const cte = `WITH r AS (
      SELECT e.*, SUM(e.amount) OVER (PARTITION BY e.currency ORDER BY e.entry_date, e.id) AS balance_after
      FROM finance_ledger_entries e ${base.length ? `WHERE ${base.join(' AND ')}` : ''})`;
  const whereOuter = outer.length ? `WHERE ${outer.join(' AND ')}` : '';
  const total = Number((await pool.query(`${cte} SELECT COUNT(*)::int AS n FROM r ${whereOuter}`, params)).rows[0].n);
  const tzParams = [...params, await getTimezone()];
  const rows = (await pool.query(
    `${cte}
     SELECT r.id, r.entry_date, r.kind, r.currency, r.amount, r.balance_after, r.source_type, r.source_id, r.zone_id, r.created_by, r.memo, r.created_at,
            CASE r.source_type
              WHEN 'cashout' THEN (SELECT cashout_number FROM cashouts WHERE id = r.source_id)
              WHEN 'expense' THEN (SELECT ref_number FROM finance_expenses WHERE id = r.source_id)
              WHEN 'expense_void' THEN (SELECT ref_number FROM finance_expenses WHERE id = r.source_id)
              WHEN 'other_income' THEN (SELECT ref_number FROM finance_other_income WHERE id = r.source_id)
              WHEN 'other_income_void' THEN (SELECT ref_number FROM finance_other_income WHERE id = r.source_id)
              ELSE NULL END AS source_ref,
            (SELECT name FROM zones WHERE id = r.zone_id) AS zone_name,
            ((r.created_at AT TIME ZONE $${tzParams.length})::date > r.entry_date + ${LATE_POST_DAYS}) AS posted_late
     FROM r ${whereOuter} ORDER BY r.entry_date DESC, r.id DESC
     LIMIT ${Number(limit)} OFFSET ${Number((page - 1) * limit)}`, tzParams)).rows;
  return { rows: rows.map(shapeEntry), total };
}

function shapeEntry(r) {
  return { ...r, amount: Number(r.amount), balance_after: Number(r.balance_after) };
}

// Current exchange rate with a human note (USD conversion of SLSH figures).
async function rateNote(client = pool) {
  const r = await client.query(`SELECT id, rate, effective_from FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1`);
  const row = r.rows[0];
  if (!row) return null;
  return { id: row.id, rate: Number(row.rate), effective_from: row.effective_from, note: `1 USD = ${Number(row.rate).toLocaleString('en-US', { maximumFractionDigits: 2 })} SLSH (current rate)` };
}

const toUsd = (amount, currency, rate) => (currency === 'USD' ? amount : (rate && rate > 0 ? amount / rate : null));

// Per-currency opening / income / expenses / adjustments / closing for a
// date range, plus USD-converted totals (current rate, stated in rate_note).
async function ledgerSummary(scope, { from, to }) {
  const params = [];
  const sw = scopeWhere(scope, 'e', params);
  const scopeSql = sw ? ` AND ${sw}` : '';
  params.push(from); const pf = params.length;
  params.push(to); const pt = params.length;
  const rows = (await pool.query(
    `SELECT e.currency,
            COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date < $${pf}), 0) AS opening,
            COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date >= $${pf} AND e.entry_date <= $${pt} AND e.kind IN ('income_cashout')), 0) AS income_cashout,
            COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date >= $${pf} AND e.entry_date <= $${pt} AND e.kind = 'income_other'), 0) AS income_other,
            COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date >= $${pf} AND e.entry_date <= $${pt} AND e.kind = 'expense'), 0) AS expense_net,
            COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date >= $${pf} AND e.entry_date <= $${pt} AND e.kind = 'adjustment'), 0) AS adjustments,
            COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date <= $${pt}), 0) AS closing
     FROM finance_ledger_entries e WHERE TRUE${scopeSql} GROUP BY e.currency`, params)).rows;
  const rate = await rateNote();
  const byCur = {};
  for (const cur of CURRENCIES) {
    const x = rows.find((r) => r.currency === cur) || {};
    const income = r2(Number(x.income_cashout || 0) + Number(x.income_other || 0));
    byCur[cur] = {
      opening: r2(x.opening || 0), income, income_cashout: r2(x.income_cashout || 0), income_other: r2(x.income_other || 0),
      expenses: r2(-Number(x.expense_net || 0)), adjustments: r2(x.adjustments || 0), net: r2(income + Number(x.expense_net || 0) + Number(x.adjustments || 0)),
      closing: r2(x.closing || 0),
    };
  }
  const usd = {};
  for (const k of ['opening', 'income', 'expenses', 'adjustments', 'net', 'closing']) {
    const parts = CURRENCIES.map((c) => toUsd(byCur[c][k], c, rate && rate.rate));
    usd[k] = parts.some((p) => p === null) ? null : r2(parts.reduce((s, p) => s + p, 0));
  }
  return { from, to, currencies: byCur, converted_usd: usd, rate_note: rate };
}

// Entries dated inside [from, to] that were POSTED after the period ended
// (company-local date of created_at > to): the "closed period" footnote.
async function backdatedPostedAfter(scope, { from, to }) {
  const params = [];
  const sw = scopeWhere(scope, 'e', params);
  params.push(from); const pf = params.length;
  params.push(to); const pt = params.length;
  params.push(await getTimezone()); const pz = params.length;
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n FROM finance_ledger_entries e
     WHERE e.entry_date >= $${pf} AND e.entry_date <= $${pt} AND (e.created_at AT TIME ZONE $${pz})::date > $${pt}::date${sw ? ` AND ${sw}` : ''}`, params);
  return r.rows[0].n;
}

// Live balance per currency (scoped).
async function balances(scope, client = pool) {
  const params = [];
  const sw = scopeWhere(scope, 'e', params);
  const rows = (await client.query(`SELECT e.currency, COALESCE(SUM(e.amount), 0) AS balance FROM finance_ledger_entries e ${sw ? `WHERE ${sw}` : ''} GROUP BY e.currency`, params)).rows;
  const out = { USD: 0, SLSH: 0 };
  for (const r of rows) out[r.currency] = r2(r.balance);
  return out;
}

module.exports = {
  CURRENCIES, KINDS, DEFAULT_THRESHOLD_USD, DEFAULT_ADMIN_THRESHOLD_USD, LATE_POST_DAYS, MAX_USD, MAX_NATIVE, MIN_REASON, FIN_ROLES, READ_ROLES, ZONE_SCOPED, r2, fail,
  auditFin, isIsoDate, getDualThreshold, getAdminThreshold, backdatedPostedAfter, localToday, resolveScope, scopeWhere, cashoutIncomeLines, postEntry, postCashoutIncome,
  backfillCashoutIncome, listLedger, ledgerSummary, balances, rateNote, toUsd,
};
