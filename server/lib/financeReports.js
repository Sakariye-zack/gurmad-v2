// Collector money chain, phase 4 — owner reports over the finance ledger.
// Everything is derived from finance_ledger_entries (the ONE source of truth
// for cash in / out); nothing here writes.
const { pool } = require('../db');
const ct = require('./companyTime');
const L = require('./financeLedger');
const { getTimezone } = require('./autoBilling');

// "14 Dec 2026, 09:30" in the company's timezone (never the server's).
function formatLocal(date, tz) {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'Africa/Mogadishu', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  } catch {
    return date.toISOString();
  }
}

const { CURRENCIES, r2 } = L;
const GROUPS = ['day', 'week', 'month'];
const MAX_RANGE_DAYS = 366;

const BUCKET_SQL = {
  day: 'e.entry_date',
  // Weeks start on Sunday, like the existing "this week" report period.
  week: '(e.entry_date - EXTRACT(DOW FROM e.entry_date)::int)',
  month: `date_trunc('month', e.entry_date)::date`,
};

function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}
function bucketStart(date, group) {
  if (group === 'day') return date;
  if (group === 'week') return ct.addDays(date, -ct.weekday(date));
  return `${date.slice(0, 7)}-01`;
}
function nextBucket(start, group) {
  if (group === 'day') return ct.addDays(start, 1);
  if (group === 'week') return ct.addDays(start, 7);
  const [y, m] = start.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

// Validates { from, to, group }; defaults to the company's current month.
async function resolveRange(q) {
  const today = await L.localToday();
  const group = q.group === undefined ? 'day' : q.group;
  if (!GROUPS.includes(group)) return { error: 'group must be day, week or month.' };
  const from = q.from === undefined || q.from === '' ? `${today.slice(0, 7)}-01` : q.from;
  const to = q.to === undefined || q.to === '' ? today : q.to;
  if (!L.isIsoDate(from) || !L.isIsoDate(to)) return { error: 'from and to must be valid dates (YYYY-MM-DD).' };
  if (from > to) return { error: 'from cannot be after to.' };
  if (daysBetween(from, to) > MAX_RANGE_DAYS) return { error: `The range cannot be longer than ${MAX_RANGE_DAYS} days.` };
  return { from, to, group };
}

const blank = () => ({ income_cashout: 0, income_other: 0, income: 0, expenses: 0, adjustments: 0, net: 0, closing: 0 });

async function buildFinanceReport(scope, { from, to, group }, { withDistricts = false } = {}) {
  const sParams = [];
  const sw = L.scopeWhere(scope, 'e', sParams);
  const scopeSql = sw ? ` AND ${sw}` : '';
  const bucket = BUCKET_SQL[group];
  const summary = await L.ledgerSummary(scope, { from, to });

  const pParams = [...sParams, from, to];
  const fi = sParams.length + 1; const ti = sParams.length + 2;
  const agg = (await pool.query(
    `SELECT ${bucket} AS bucket, e.currency,
            COALESCE(SUM(e.amount) FILTER (WHERE e.kind = 'income_cashout'), 0) AS income_cashout,
            COALESCE(SUM(e.amount) FILTER (WHERE e.kind = 'income_other'), 0) AS income_other,
            COALESCE(SUM(e.amount) FILTER (WHERE e.kind = 'expense'), 0) AS expense_net,
            COALESCE(SUM(e.amount) FILTER (WHERE e.kind = 'adjustment'), 0) AS adjustments
     FROM finance_ledger_entries e WHERE e.entry_date >= $${fi} AND e.entry_date <= $${ti}${scopeSql}
     GROUP BY bucket, e.currency`, pParams)).rows;
  const cats = (await pool.query(
    `SELECT ${bucket} AS bucket, c.id AS category_id, c.name_en, c.name_so, e.currency, COALESCE(SUM(-e.amount), 0) AS amount
     FROM finance_ledger_entries e
     JOIN finance_expenses fx ON fx.id = e.source_id AND e.source_type IN ('expense', 'expense_void')
     JOIN finance_expense_categories c ON c.id = fx.category_id
     WHERE e.kind = 'expense' AND e.entry_date >= $${fi} AND e.entry_date <= $${ti}${scopeSql}
     GROUP BY bucket, c.id, c.name_en, c.name_so, e.currency HAVING SUM(e.amount) <> 0`, pParams)).rows;

  const aggBy = new Map(agg.map((r) => [`${String(r.bucket).slice(0, 10)}|${r.currency}`, r]));
  const catBy = new Map();
  for (const c of cats) {
    const k = String(c.bucket).slice(0, 10);
    if (!catBy.has(k)) catBy.set(k, []);
    catBy.get(k).push({ category_id: c.category_id, name_en: c.name_en, name_so: c.name_so, currency: c.currency, amount: r2(c.amount) });
  }
  const periods = [];
  const running = { USD: summary.currencies.USD.opening, SLSH: summary.currencies.SLSH.opening };
  for (let b = bucketStart(from, group); b <= to; b = nextBucket(b, group)) {
    const end = ct.addDays(nextBucket(b, group), -1);
    const cur = {};
    for (const c of CURRENCIES) {
      const r = aggBy.get(`${b}|${c}`);
      const x = blank();
      if (r) {
        x.income_cashout = r2(r.income_cashout); x.income_other = r2(r.income_other);
        x.expenses = r2(-Number(r.expense_net)); x.adjustments = r2(r.adjustments);
      }
      x.income = r2(x.income_cashout + x.income_other);
      x.net = r2(x.income - x.expenses + x.adjustments);
      running[c] = r2(running[c] + x.net);
      x.closing = running[c];
      cur[c] = x;
    }
    periods.push({ period_start: b < from ? from : b, period_end: end > to ? to : end, bucket: b, currencies: cur, expenses_by_category: (catBy.get(b) || []).sort((p, q) => q.amount - p.amount) });
  }

  // Whole-range totals per category.
  const totalCats = new Map();
  for (const c of cats) {
    const k = `${c.category_id}|${c.currency}`;
    const prev = totalCats.get(k) || { category_id: c.category_id, name_en: c.name_en, name_so: c.name_so, currency: c.currency, amount: 0 };
    prev.amount = r2(prev.amount + Number(c.amount));
    totalCats.set(k, prev);
  }

  let districts = null;
  if (withDistricts) {
    const dRows = (await pool.query(
      `SELECT e.zone_id, z.name AS zone_name, e.currency,
              COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date >= $${fi} AND e.entry_date <= $${ti} AND e.kind IN ('income_cashout', 'income_other')), 0) AS income,
              COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date >= $${fi} AND e.entry_date <= $${ti} AND e.kind = 'expense'), 0) AS expense_net,
              COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date >= $${fi} AND e.entry_date <= $${ti} AND e.kind = 'adjustment'), 0) AS adjustments,
              COALESCE(SUM(e.amount) FILTER (WHERE e.entry_date <= $${ti}), 0) AS closing
       FROM finance_ledger_entries e LEFT JOIN zones z ON z.id = e.zone_id WHERE TRUE${scopeSql}
       GROUP BY e.zone_id, z.name, e.currency ORDER BY z.name NULLS LAST`, pParams)).rows;
    const byZone = new Map();
    for (const r of dRows) {
      const k = r.zone_id === null ? 'none' : String(r.zone_id);
      if (!byZone.has(k)) byZone.set(k, { zone_id: r.zone_id, zone_name: r.zone_name, currencies: { USD: blank(), SLSH: blank() } });
      const x = byZone.get(k).currencies[r.currency];
      x.income = r2(r.income); x.expenses = r2(-Number(r.expense_net)); x.adjustments = r2(r.adjustments);
      x.net = r2(x.income - x.expenses + x.adjustments); x.closing = r2(r.closing);
    }
    districts = [...byZone.values()].filter((d) => CURRENCIES.some((c) => d.currencies[c].income || d.currencies[c].expenses || d.currencies[c].adjustments || d.currencies[c].closing));
  }

  const pendParams = [];
  const pw = L.scopeWhere(scope, 'm', pendParams);
  const pend = (await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(m.amount_usd), 0) AS usd FROM finance_expenses m WHERE m.status = 'pending_second'${pw ? ` AND ${pw}` : ''}`, pendParams)).rows[0];

  const tz = await getTimezone();
  const generatedAt = new Date();
  return {
    from, to, group, generated_at: generatedAt.toISOString(), generated_at_local: formatLocal(generatedAt, tz), timezone: tz,
    backdated_posted_after_period: await L.backdatedPostedAfter(scope, { from, to }),
    summary, periods,
    expenses_by_category: [...totalCats.values()].sort((p, q) => q.amount - p.amount),
    by_district: districts,
    awaiting_second_confirmation: { count: pend.n, amount_usd: r2(pend.usd) },
  };
}

// ---- CSV (formula-injection safe) ----

// A cell starting with = + - @ (or a tab / carriage return) is executed as a
// formula by spreadsheet programs; user-entered TEXT is prefixed with an
// apostrophe. Numbers are written as plain digits and never prefixed (a
// negative balance must stay a number).
// Spreadsheet formula starters: ASCII = + - @, control whitespace, and the
// full-width / minus-sign look-alikes Excel and Sheets also honour. A starter
// hidden behind leading whitespace or zero-width characters counts too.
const STARTERS = '=+\\-@\\uFF1D\\uFF0B\\uFF0D\\uFF20\\u2212\\uFE62\\uFE63\\uFE6B';
const GUARD_RE = new RegExp(`^[\\s\\u200B-\\u200F\\u2060\\uFEFF]*[${STARTERS}]`);
const needsCsvGuard = (s) => /^[\t\r\n]/.test(s) || GUARD_RE.test(s);
function csvCell(v) {
  if (v === null || v === undefined) return '""';
  let s;
  if (typeof v === 'number') s = Number.isFinite(v) ? String(v) : '';
  else {
    s = String(v);
    if (needsCsvGuard(s)) s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}
function csvOf(columns, rows) {
  const head = columns.map((c) => csvCell(c.label)).join(',');
  const lines = rows.map((r) => columns.map((c) => csvCell(r[c.key])).join(','));
  return `﻿${[head, ...lines].join('\r\n')}`;
}

const REPORT_COLUMNS = [
  { key: 'section', label: 'Section' }, { key: 'label', label: 'Period / label' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' },
  { key: 'currency', label: 'Currency' }, { key: 'income_cashout', label: 'Income from cashouts' }, { key: 'income_other', label: 'Other income' }, { key: 'income', label: 'Total income' },
  { key: 'expenses', label: 'Expenses' }, { key: 'adjustments', label: 'Adjustments' }, { key: 'net', label: 'Net' }, { key: 'closing', label: 'Closing balance' },
];

function reportCsvRows(report) {
  const rows = [];
  for (const p of report.periods) {
    for (const c of CURRENCIES) {
      const x = p.currencies[c];
      rows.push({ section: 'period', label: p.bucket, from: p.period_start, to: p.period_end, currency: c, ...x });
    }
  }
  for (const c of report.expenses_by_category) {
    rows.push({ section: 'expense_category', label: c.name_en, from: report.from, to: report.to, currency: c.currency, expenses: c.amount });
  }
  for (const d of report.by_district || []) {
    for (const c of CURRENCIES) {
      const x = d.currencies[c];
      if (x.income || x.expenses || x.adjustments || x.closing) rows.push({ section: 'district', label: d.zone_name || 'Company-wide', from: report.from, to: report.to, currency: c, income: x.income, expenses: x.expenses, adjustments: x.adjustments, net: x.net, closing: x.closing });
    }
  }
  if (report.backdated_posted_after_period > 0) {
    rows.push({ section: 'note', label: `Includes ${report.backdated_posted_after_period} back-dated entries posted after period end`, from: report.from, to: report.to });
  }
  rows.push({ section: 'note', label: 'The ledger shows cash and electronic money received by Finance through approved cashouts, plus recorded expenses and other income. Cashout shortage settlements are not posted automatically: post an adjustment.', from: report.from, to: report.to });
  return rows;
}
const reportToCsv = (report) => csvOf(REPORT_COLUMNS, reportCsvRows(report));

module.exports = { needsCsvGuard, formatLocal, GROUPS, MAX_RANGE_DAYS, resolveRange, buildFinanceReport, csvCell, csvOf, reportToCsv, reportCsvRows, REPORT_COLUMNS };
