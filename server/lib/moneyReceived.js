// ONE definition of "money received" (risk fix 6).
//
// A payment row is MONEY RECEIVED when
//   - status = 'recorded'      (a reversed row is not money held), and
//   - method <> 'debt'         (a debt-marked row only moves an invoice into
//                               a receivable — accounting, no money changed
//                               hands; it is reported apart as "debt-marked").
// It does not matter what the payment targets or who recorded it: invoice
// payments, standalone-debt payments (Debts V2), customer-portal ZAAD
// payments (channel 'portal_zaad', no cashier) and staff payments all count.
// Figures are kept per currency (the amount in the payment's own currency)
// and as a USD equivalent (the payment's stored amount_usd — the historical
// rate at the time, never re-converted). Periods are company-timezone days.
//
// DEBT-MARKED (shown next to "received", never inside it): a method='debt'
// row counted in the period it was recorded — including one a later debt
// collection CONVERTED (reversed with converted_by_payment_id), and
// excluding the leftover row a conversion re-records (its value is already
// in the original row) — so a conversion never changes any period's figures.
//
// Every place that shows a "collected / received" figure (Transactions
// summary, Reports revenue, Dashboard, payments-summary report, cashout
// money buckets) uses these fragments / helpers. The cashout's legacy
// expected_amount (which includes debt-marked rows as "accounted for") is
// unchanged and is NOT a money-received figure.

// SQL predicate: payment alias `p` is money received.
const RECEIVED_SQL = (p = 'p') => `(${p}.status = 'recorded' AND ${p}.method <> 'debt')`;
// SQL predicate: payment alias `p` counts as debt-marked in its own period.
const DEBT_MARKED_SQL = (p = 'p') =>
  `(${p}.method = 'debt' AND ${p}.leftover_of_payment_id IS NULL AND (${p}.status = 'recorded' OR ${p}.converted_by_payment_id IS NOT NULL))`;
// The customer of a payment comes from its invoice or its standalone debt
// (payments_target_check: exactly one is set).
const PAYMENT_CUSTOMER_FROM = (p = 'p') => `FROM payments ${p}
  LEFT JOIN invoices mr_i ON mr_i.id = ${p}.invoice_id
  LEFT JOIN debts mr_d ON mr_d.id = ${p}.debt_id
  JOIN customers mr_c ON mr_c.id = COALESCE(mr_i.customer_id, mr_d.customer_id)`;

// Payment method -> money bucket. 'slsh' is the legacy "cash in shillings"
// method: physical cash, bucketed by the payment's own currency. 'debt' is
// not money and has no bucket.
function bucketForMethod(method) {
  if (method === 'zaad' || method === 'edahab') return method;
  if (method === 'cash' || method === 'slsh') return 'cash';
  return null;
}

// JS twin of the SQL predicates, for code that folds already-loaded rows.
// row: { status, method, converted_by_payment_id?, leftover_of_payment_id? }
// (or the boolean shorthands conv / lo). Returns one of
// 'received' | 'debt_marked' | 'reversed' | 'ignored'.
function classifyPayment(row) {
  const conv = row.conv !== undefined ? !!row.conv : row.converted_by_payment_id != null;
  const lo = row.lo !== undefined ? !!row.lo : row.leftover_of_payment_id != null;
  if (row.method === 'debt') {
    if (lo) return 'ignored';
    if (row.status === 'recorded' || conv) return 'debt_marked';
    return 'reversed';
  }
  if (row.status === 'recorded') return 'received';
  return 'reversed';
}
const isMoneyReceived = (row) => classifyPayment(row) === 'received';

const curOf = (c) => (c === 'SLSH' ? 'SLSH' : 'USD');

function emptyTotals() {
  return {
    count: 0, total_usd: 0,
    by_currency: { USD: 0, SLSH: 0 },
    by_currency_usd: { USD: 0, SLSH: 0 },
    by_method: { cash: 0, zaad: 0, edahab: 0, slsh: 0 },
    by_bucket: { USD: { cash: 0, zaad: 0, edahab: 0 }, SLSH: { cash: 0, zaad: 0, edahab: 0 } },
    by_channel: { staff: 0, portal: 0 },
    debt_usd: 0, reversed_usd: 0, reversed_count: 0,
  };
}

// Folds grouped rows { status, method, currency, portal, conv, lo, n, amount, usd }
// into the shared totals shape. Pure.
function foldPaymentRows(rows) {
  const out = emptyTotals();
  for (const r of rows) {
    const usd = Number(r.usd);
    const amount = Number(r.amount);
    const n = Number(r.n);
    const kind = classifyPayment(r);
    if (kind === 'ignored') continue;
    if (kind === 'debt_marked') { out.debt_usd += usd; continue; }
    if (kind === 'reversed') { out.reversed_usd += usd; out.reversed_count += n; continue; }
    const cur = curOf(r.currency);
    out.count += n;
    out.total_usd += usd;
    out.by_currency[cur] += amount;
    out.by_currency_usd[cur] += usd;
    out.by_method[r.method] = (out.by_method[r.method] || 0) + usd;
    const b = bucketForMethod(r.method);
    if (b) out.by_bucket[cur][b] += amount;
    out.by_channel[r.portal ? 'portal' : 'staff'] += usd;
  }
  return out;
}

// The grouped SELECT every summary uses (FROM / WHERE supplied by caller).
const GROUPED_SELECT = (p = 'p') => `SELECT ${p}.status, ${p}.method, ${p}.currency, (${p}.channel = 'portal_zaad') AS portal,
  (${p}.converted_by_payment_id IS NOT NULL) AS conv, (${p}.leftover_of_payment_id IS NOT NULL) AS lo,
  COUNT(*)::int AS n, COALESCE(SUM(${p}.amount), 0) AS amount, COALESCE(SUM(${p}.amount_usd), 0) AS usd`;
const GROUPED_BY = 'GROUP BY 1, 2, 3, 4, 5, 6';

module.exports = {
  RECEIVED_SQL, DEBT_MARKED_SQL, PAYMENT_CUSTOMER_FROM, GROUPED_SELECT, GROUPED_BY,
  bucketForMethod, classifyPayment, isMoneyReceived, foldPaymentRows, emptyTotals,
};
