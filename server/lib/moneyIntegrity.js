const crypto = require('crypto');
const { pool } = require('../db');
const { EPSILON } = require('./financialCalculations');
const { requiredDeposit, needsStatement } = require('./cashoutCalculations');

// Money integrity checker (risk fix 8). READ-ONLY consistency checks over the
// money tables. Every check returns violations { check, entity, id, message,
// link, data }; nothing here ever writes a money row. runIntegrityChecks()
// runs all of them and returns { ok, count, violations, checks, hash,
// checked_at }. The hash is over the sorted violation keys (check + entity +
// id) so the daily monitor can notify only when the SET changes.
//
// Tolerances: USD EPSILON (0.005, the Paid/Partial rule); SLSH 0.5 (whole
// shillings). A violation is a fact to look at, not an automatic error —
// e.g. legacy data from before a fix may show up and be explained.

const TOL = { USD: EPSILON, SLSH: 0.5 };
const tolOf = (cur) => (cur === 'SLSH' ? TOL.SLSH : TOL.USD);
const n = (x) => (x === null || x === undefined ? null : Number(x));
const r2 = (x) => Math.round(Number(x) * 100) / 100;
const MAX_PER_CHECK = 200;

// Paid in the invoice's own currency — same expression as
// financialCalculations.paidInInvoiceCurrency / getInvoiceBalancesBulk
// (frozen amount_invoice_currency, legacy fallback at the payment's own rate,
// else the current rate $1).
const PAID_IN_INVOICE_CUR = `CASE WHEN i.currency = 'SLSH'
  THEN COALESCE(p.amount_invoice_currency, CASE WHEN p.currency = 'SLSH' THEN p.amount ELSE p.amount_usd * COALESCE(er.rate, $1::numeric) END)
  ELSE p.amount_usd END`;

async function currentRate(db) {
  const r = await db.query('SELECT rate FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1');
  return r.rows[0] ? Number(r.rows[0].rate) : null;
}

// (1) A payment targets exactly one of invoice / standalone debt.
async function checkPaymentTargets(db) {
  const r = await db.query(
    `SELECT id, invoice_id, debt_id FROM payments WHERE (invoice_id IS NULL) = (debt_id IS NULL) ORDER BY id LIMIT ${MAX_PER_CHECK}`);
  return r.rows.map((p) => ({
    check: 'payment_target', entity: 'payment', id: p.id,
    message: p.invoice_id === null ? `Payment #${p.id} targets neither an invoice nor a debt.` : `Payment #${p.id} targets both invoice #${p.invoice_id} and debt #${p.debt_id}.`,
    link: '/financial/transactions', data: { invoice_id: p.invoice_id, debt_id: p.debt_id },
  }));
}

// (2) Per invoice: recorded payments (incl. debt-marked) in the invoice's
// currency never exceed its net total, and the stored status matches the
// balance (paid / partial / unpaid; voided is left alone).
// Review round:
//  P2-15 skipped (treated as consistent): invoices with a net total <=
//        EPSILON (nothing to pay), and SLSH invoices with any payment whose
//        SLSH value depends only on the CURRENT-rate fallback (no frozen
//        amount_invoice_currency and no payment exchange_rate_id) — their
//        "paid" moves with today's rate, so a mismatch is not a fact.
//  P2-16 the comparison runs in SQL; only the first MAX_PER_CHECK
//        violations come back, with the total count.
const INVOICE_FACTS_SQL = `WITH f AS (
    SELECT i.id, i.invoice_number, i.status, CASE WHEN i.currency = 'SLSH' THEN 'SLSH' ELSE 'USD' END AS currency,
           (i.invoice_total - i.discount_amount) AS net,
           COALESCE(SUM(${PAID_IN_INVOICE_CUR}) FILTER (WHERE p.id IS NOT NULL), 0) AS paid,
           BOOL_OR(i.currency = 'SLSH' AND p.id IS NOT NULL AND p.amount_invoice_currency IS NULL AND p.exchange_rate_id IS NULL AND p.currency <> 'SLSH') AS rate_dependent
    FROM invoices i
    LEFT JOIN payments p ON p.invoice_id = i.id AND p.status = 'recorded'
    LEFT JOIN exchange_rates er ON er.id = p.exchange_rate_id
    GROUP BY i.id
  ), g AS (
    SELECT f.*, CASE WHEN f.paid >= f.net - ${EPSILON} THEN 'paid' WHEN f.paid > ${EPSILON} THEN 'partial' ELSE 'unpaid' END AS expected
    FROM f WHERE f.net > ${EPSILON} AND NOT COALESCE(f.rate_dependent, FALSE)
  ), v AS (
    SELECT 'invoice_overpaid' AS kind, g.* FROM g WHERE g.paid > g.net + (CASE WHEN g.currency = 'SLSH' THEN ${TOL.SLSH} ELSE ${TOL.USD} END)
    UNION ALL
    SELECT 'invoice_status', g.* FROM g WHERE g.status <> 'voided' AND g.status <> g.expected
  )`;
async function checkInvoices(db, rate) {
  const [rows, cnt] = await Promise.all([
    db.query(`${INVOICE_FACTS_SQL} SELECT * FROM v ORDER BY kind, id LIMIT ${MAX_PER_CHECK}`, [rate]),
    db.query(`${INVOICE_FACTS_SQL} SELECT COUNT(*)::int AS n FROM v`, [rate]),
  ]);
  const violations = rows.rows.map((i) => {
    const net = Number(i.net); const paid = Number(i.paid);
    return i.kind === 'invoice_overpaid'
      ? { check: 'invoice_overpaid', entity: 'invoice', id: i.id, link: `/financial/invoices/${i.id}`,
        message: `Invoice ${i.invoice_number}: recorded payments ${r2(paid)} ${i.currency} exceed its net total ${r2(net)}.`, data: { net, paid, currency: i.currency } }
      : { check: 'invoice_status', entity: 'invoice', id: i.id, link: `/financial/invoices/${i.id}`,
        message: `Invoice ${i.invoice_number} is '${i.status}' but its balance says '${i.expected}' (paid ${r2(paid)} of ${r2(net)} ${i.currency}).`, data: { status: i.status, expected: i.expected, net, paid } };
  });
  return { violations, total: cnt.rows[0].n };
}

// (3) Auto debts mirror the invoice's TRUE outstanding (debt-marked rows
// excluded): an unpaid auto debt must equal it (EPSILON, in the invoice
// currency), there is none on a voided invoice or once the true outstanding
// is zero, and an invoice has at most one unpaid auto debt.
async function checkAutoDebts(db, rate) {
  const r = await db.query(
    `SELECT d.id, d.amount, CASE WHEN d.currency = 'SLSH' THEN 'SLSH' ELSE 'USD' END AS debt_currency, d.invoice_id,
            i.invoice_number, i.status AS invoice_status, CASE WHEN i.currency = 'SLSH' THEN 'SLSH' ELSE 'USD' END AS currency,
            (i.invoice_total - i.discount_amount) - COALESCE((
              SELECT SUM(${PAID_IN_INVOICE_CUR}) FROM payments p LEFT JOIN exchange_rates er ON er.id = p.exchange_rate_id
              WHERE p.invoice_id = i.id AND p.status = 'recorded' AND p.method <> 'debt'), 0) AS true_outstanding,
            COUNT(*) OVER (PARTITION BY d.invoice_id) AS siblings
     FROM debts d JOIN invoices i ON i.id = d.invoice_id
     WHERE d.source = 'auto_invoice' AND d.status = 'unpaid'
     ORDER BY d.id`, [rate]);
  const out = [];
  for (const d of r.rows) {
    const base = { entity: 'debt', id: d.id, link: `/financial/invoices/${d.invoice_id}` };
    const trueOut = Number(d.true_outstanding);
    if (d.invoice_status === 'voided') {
      out.push({ ...base, check: 'auto_debt', message: `Unpaid auto debt #${d.id} on voided invoice ${d.invoice_number}.`, data: { invoice_id: d.invoice_id } });
      continue;
    }
    if (Number(d.siblings) > 1) {
      out.push({ ...base, check: 'auto_debt', message: `Invoice ${d.invoice_number} has ${d.siblings} unpaid auto debts (expected one).`, data: { invoice_id: d.invoice_id } });
    }
    if (trueOut <= EPSILON) {
      out.push({ ...base, check: 'auto_debt', message: `Unpaid auto debt #${d.id} on invoice ${d.invoice_number}, which is fully paid in real money.`, data: { amount: Number(d.amount), true_outstanding: trueOut } });
    } else if (Math.abs(Number(d.amount) - trueOut) > tolOf(d.currency) || d.debt_currency !== d.currency) {
      out.push({ ...base, check: 'auto_debt', message: `Auto debt #${d.id} is ${r2(d.amount)} ${d.debt_currency} but invoice ${d.invoice_number}'s true outstanding is ${r2(trueOut)} ${d.currency}.`, data: { amount: Number(d.amount), true_outstanding: trueOut } });
    }
  }
  return out.slice(0, MAX_PER_CHECK);
}

// (4) Standalone debts: paid + remaining = amount (never overpaid), and the
// status agrees (unpaid while something remains, paid once nothing does).
// (P2-16: compared in SQL; first MAX_PER_CHECK rows + total count.)
const DEBT_FACTS_SQL = `WITH f AS (
    SELECT d.id, d.amount, d.status, CASE WHEN d.currency = 'SLSH' THEN 'SLSH' ELSE 'USD' END AS currency, d.customer_id,
           COALESCE((SELECT SUM(p.amount_debt_currency) FROM payments p WHERE p.debt_id = d.id AND p.status = 'recorded'), 0) AS paid
    FROM debts d WHERE d.invoice_id IS NULL
  ), g AS (
    SELECT f.*, GREATEST(f.amount - f.paid, 0) AS remaining, CASE WHEN f.currency = 'SLSH' THEN ${TOL.SLSH} ELSE ${TOL.USD} END AS tol FROM f
  ), v AS (
    SELECT CASE WHEN g.paid > g.amount + g.tol THEN 'overpaid'
                WHEN g.status = 'unpaid' AND g.remaining <= g.tol AND g.paid > 0 THEN 'unpaid_but_paid'
                ELSE 'paid_but_open' END AS kind, g.*
    FROM g
    WHERE g.paid > g.amount + g.tol OR (g.status = 'unpaid' AND g.remaining <= g.tol AND g.paid > 0) OR (g.status = 'paid' AND g.remaining > g.tol)
  )`;
async function checkStandaloneDebts(db) {
  const [rows, cnt] = await Promise.all([
    db.query(`${DEBT_FACTS_SQL} SELECT * FROM v ORDER BY id LIMIT ${MAX_PER_CHECK}`),
    db.query(`${DEBT_FACTS_SQL} SELECT COUNT(*)::int AS n FROM v`),
  ]);
  const violations = rows.rows.map((d) => {
    const amount = Number(d.amount); const paid = Number(d.paid); const remaining = Number(d.remaining);
    const base = { check: 'standalone_debt', entity: 'debt', id: d.id, link: `/customers/${d.customer_id}`, data: { amount, paid, remaining, status: d.status } };
    if (d.kind === 'overpaid') return { ...base, message: `Debt #${d.id}: payments ${r2(paid)} exceed the debt ${r2(amount)} ${d.currency}.` };
    if (d.kind === 'unpaid_but_paid') return { ...base, message: `Debt #${d.id} is fully paid (${r2(paid)} ${d.currency}) but still 'unpaid'.` };
    return { ...base, message: `Debt #${d.id} is 'paid' but ${r2(remaining)} ${d.currency} remains.` };
  });
  return { violations, total: cnt.rows[0].n };
}

// (5) Cashouts: a non-void cashout's stored expected_amount equals the
// recomputation from its covered_payment_ids (same SUM(amount_usd) over the
// exact ids as computeExpectedForPeriod) — for a level-1 handover plus the
// stored USD value of the unapplied cash items it took over; no payment is
// covered by two live (pending / approved) cashouts of either level.
async function checkCashouts(db) {
  const out = [];
  const r = await db.query(
    `SELECT co.id, co.cashout_number, co.expected_amount,
            (SELECT COALESCE(SUM(p.amount_usd), 0) FROM payments p WHERE p.id = ANY(co.covered_payment_ids))
              + COALESCE((co.breakdown->'unapplied'->>'usd_total')::numeric, 0)
              + COALESCE((co.breakdown->'handed_in'->>'usd_total')::numeric, 0) AS recomputed,
            (SELECT COUNT(*) FROM payments p WHERE p.id = ANY(co.covered_payment_ids))::int AS found,
            cardinality(co.covered_payment_ids) AS covered
     FROM cashouts co WHERE co.status <> 'voided' AND co.covered_payment_ids IS NOT NULL ORDER BY co.id`);
  for (const c of r.rows) {
    if (Math.abs(Number(c.expected_amount) - Number(c.recomputed)) > TOL.USD || c.found !== c.covered) {
      out.push({ check: 'cashout_expected', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
        message: `Cashout ${c.cashout_number}: stored expected ${r2(c.expected_amount)} USD, recomputed from its ${c.covered} covered payments ${r2(c.recomputed)} USD${c.found !== c.covered ? ` (${c.covered - c.found} payment ids missing)` : ''}.`,
        data: { expected: Number(c.expected_amount), recomputed: Number(c.recomputed) } });
    }
  }
  const d = await db.query(
    `SELECT x.pid, array_agg(x.id ORDER BY x.id) AS cashout_ids, array_agg(x.cashout_number ORDER BY x.id) AS numbers
     FROM (SELECT co.id, co.cashout_number, unnest(co.covered_payment_ids) AS pid FROM cashouts co
           WHERE co.status IN ('pending', 'approved') AND co.covered_payment_ids IS NOT NULL) x
     GROUP BY x.pid HAVING COUNT(DISTINCT x.id) > 1 ORDER BY x.pid LIMIT ${MAX_PER_CHECK}`);
  for (const p of d.rows) {
    out.push({ check: 'cashout_double_cover', entity: 'payment', id: p.pid, link: `/financial/cashouts/${p.cashout_ids[0]}`,
      message: `Payment #${p.pid} is covered by ${p.cashout_ids.length} live cashouts (${p.numbers.join(', ')}).`, data: { cashout_ids: p.cashout_ids } });
  }
  return out;
}

// (5b) Level-1 collector handovers (collector money chain, phase 2):
//   - an unapplied field collection is taken over by at most one live
//     handover, and only by a handover of its own collector;
//   - acknowledgement consistency: an APPROVED level-1 handover was
//     acknowledged by the collector, or approved with an audited override
//     reason; an auto-approved one was acknowledged; the acknowledger is the
//     subject collector and never the person who counted / received it;
//   - the receiver is never the subject.
async function checkHandovers(db) {
  const out = [];
  const d = await db.query(
    `SELECT x.fid, array_agg(x.id ORDER BY x.id) AS cashout_ids, array_agg(x.cashout_number ORDER BY x.id) AS numbers
     FROM (SELECT co.id, co.cashout_number, unnest(co.covered_unapplied_ids) AS fid FROM cashouts co
           WHERE co.status IN ('pending', 'approved') AND co.covered_unapplied_ids IS NOT NULL) x
     GROUP BY x.fid HAVING COUNT(DISTINCT x.id) > 1 ORDER BY x.fid LIMIT ${MAX_PER_CHECK}`);
  for (const f of d.rows) {
    out.push({ check: 'handover_unapplied_double', entity: 'field_collection_unapplied', id: f.fid, link: `/financial/cashouts/${f.cashout_ids[0]}`,
      message: `Unapplied field collection #${f.fid} is taken over by ${f.cashout_ids.length} live handovers (${f.numbers.join(', ')}).`, data: { cashout_ids: f.cashout_ids } });
  }
  const foreign = await db.query(
    `SELECT co.id, co.cashout_number, f.id AS fid, f.collector_user_id
     FROM cashouts co CROSS JOIN LATERAL unnest(co.covered_unapplied_ids) AS u(fid)
     LEFT JOIN field_collections_unapplied f ON f.id = u.fid
     WHERE co.status <> 'voided' AND co.covered_unapplied_ids IS NOT NULL AND (f.id IS NULL OR f.collector_user_id <> co.cashier_id)
     ORDER BY co.id LIMIT ${MAX_PER_CHECK}`);
  for (const c of foreign.rows) {
    out.push({ check: 'handover_unapplied_foreign', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
      message: `Handover ${c.cashout_number} takes over unapplied item #${c.fid ?? '?'}, which ${c.fid === null ? 'does not exist' : 'belongs to another collector'}.`, data: { collector_user_id: c.collector_user_id } });
  }
  const ack = await db.query(
    `SELECT id, cashout_number, status, ack_status, auto_approved, acknowledged_by, cashier_id, receiver_user_id, head_of_cashiers_id, ack_override_reason
     FROM cashouts
     WHERE level = 1 AND (
       (status = 'approved' AND ack_status <> 'acknowledged' AND ack_override_reason IS NULL)
       OR (auto_approved AND ack_status <> 'acknowledged')
       OR (ack_status = 'acknowledged' AND (acknowledged_by IS DISTINCT FROM cashier_id OR acknowledged_by = receiver_user_id OR acknowledged_by = head_of_cashiers_id))
       OR receiver_user_id = cashier_id)
     ORDER BY id LIMIT ${MAX_PER_CHECK}`);
  for (const c of ack.rows) {
    let why;
    if (c.receiver_user_id === c.cashier_id) why = 'its receiver is its own collector';
    else if (c.status === 'approved' && c.ack_status !== 'acknowledged' && !c.ack_override_reason) why = `it is approved but the collector's acknowledgement is '${c.ack_status}' and there is no override reason`;
    else if (c.auto_approved && c.ack_status !== 'acknowledged') why = 'it was auto-approved without an acknowledgement';
    else why = 'it was acknowledged by someone other than its collector, or by the person who counted it';
    out.push({ check: 'handover_ack', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
      message: `Handover ${c.cashout_number}: ${why}.`, data: { status: c.status, ack_status: c.ack_status } });
  }
  return out;
}

// (5c) Level-2 dual control (collector money chain, phase 3):
//   - every settled level-1 cashout is APPROVED, was received by the level-2
//     cashout's cashier and is settled by a LIVE dual-control level 2 (at
//     most one: the column holds one id, and a level 2's breakdown lists it);
//   - a level 2's handed-in total (breakdown.handed_in) equals the sum of the
//     level-1 cashouts settled in it, and no level-1 cashout is listed by two
//     live level-2 cashouts;
//   - an APPROVED dual-control level 2 has a second confirmer distinct from
//     its creator and subject (or an audited admin dual override) and an
//     acknowledgement by its subject (or an audited acknowledgement override);
//   - a second confirmer is never the creator, preparer or subject.
async function checkLevel2(db) {
  const out = [];
  const settled = await db.query(
    `SELECT l1.id, l1.cashout_number, l1.status, l1.level, l1.receiver_user_id, l2.id AS l2_id, l2.cashout_number AS l2_number, l2.cashier_id AS l2_cashier,
            l2.status AS l2_status, l2.level AS l2_level, l2.dual_control
     FROM cashouts l1 JOIN cashouts l2 ON l2.id = l1.settled_in_cashout_id
     WHERE l1.settled_in_cashout_id IS NOT NULL AND (
       l1.level <> 1 OR l1.status <> 'approved' OR l1.receiver_user_id IS DISTINCT FROM l2.cashier_id
       OR l2.level <> 2 OR NOT l2.dual_control OR l2.status NOT IN ('pending', 'approved'))
     ORDER BY l1.id LIMIT ${MAX_PER_CHECK}`);
  for (const c of settled.rows) {
    out.push({ check: 'level2_settled_link', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
      message: `Cashout ${c.cashout_number} is settled in ${c.l2_number}, which is not a live dual-control level-2 cashout of the cashier who received it (or it is not an approved level-1 cashout).`,
      data: { settled_in: c.l2_id, level2_status: c.l2_status } });
  }
  const sums = await db.query(
    `SELECT l2.id, l2.cashout_number, COALESCE((l2.breakdown->'handed_in'->>'usd_total')::numeric, 0) AS stored,
            COALESCE((SELECT SUM(COALESCE((SELECT SUM((v.value->>'actual_usd')::numeric) FROM jsonb_each(c.value) v), 0))
                      FROM cashouts l1, jsonb_each(l1.breakdown->'currencies') c WHERE l1.settled_in_cashout_id = l2.id), 0) AS recomputed,
            (SELECT COUNT(*) FROM cashouts l1 WHERE l1.settled_in_cashout_id = l2.id)::int AS n,
            COALESCE(jsonb_array_length(l2.breakdown->'handed_in'->'items'), 0) AS listed
     FROM cashouts l2 WHERE l2.level = 2 AND l2.dual_control AND l2.status IN ('pending', 'approved') AND l2.breakdown ? 'handed_in'
     ORDER BY l2.id`);
  for (const c of sums.rows) {
    if (Math.abs(Number(c.stored) - Number(c.recomputed)) > TOL.USD || Number(c.n) !== Number(c.listed)) {
      out.push({ check: 'level2_handed_in', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
        message: `Cashout ${c.cashout_number}: handed-in ${r2(c.stored)} USD over ${c.listed} handover(s), but the handovers settled in it are ${r2(c.recomputed)} USD over ${c.n}.`,
        data: { stored: Number(c.stored), recomputed: Number(c.recomputed) } });
    }
  }
  const dup = await db.query(
    `SELECT x.hid, array_agg(x.id ORDER BY x.id) AS ids, array_agg(x.cashout_number ORDER BY x.id) AS numbers
     FROM (SELECT co.id, co.cashout_number, (i->>'id')::int AS hid FROM cashouts co, jsonb_array_elements(co.breakdown->'handed_in'->'items') i
           WHERE co.level = 2 AND co.dual_control AND co.status IN ('pending', 'approved')) x
     GROUP BY x.hid HAVING COUNT(DISTINCT x.id) > 1 ORDER BY x.hid LIMIT ${MAX_PER_CHECK}`);
  for (const d of dup.rows) {
    out.push({ check: 'level2_handed_in_double', entity: 'cashout', id: d.hid, link: `/financial/cashouts/${d.ids[0]}`,
      message: `Handover #${d.hid} is taken over by ${d.ids.length} live level-2 cashouts (${d.numbers.join(', ')}).`, data: { cashout_ids: d.ids } });
  }
  const dual = await db.query(
    `SELECT id, cashout_number, status, ack_status, second_confirmer_id, created_by, cashier_id, head_of_cashiers_id, dual_override_reason, ack_override_reason, auto_approved
     FROM cashouts
     WHERE level = 2 AND dual_control AND (
       (status = 'approved' AND second_confirmer_id IS NULL AND dual_override_reason IS NULL)
       OR (status = 'approved' AND ack_status <> 'acknowledged' AND ack_override_reason IS NULL)
       OR (auto_approved AND (ack_status <> 'acknowledged' OR second_confirmer_id IS NULL))
       OR second_confirmer_id IN (created_by, cashier_id, head_of_cashiers_id)
       OR (ack_status = 'acknowledged' AND acknowledged_by IS DISTINCT FROM cashier_id))
     ORDER BY id LIMIT ${MAX_PER_CHECK}`);
  for (const c of dual.rows) {
    let why;
    if (c.second_confirmer_id !== null && [c.created_by, c.cashier_id, c.head_of_cashiers_id].includes(c.second_confirmer_id)) why = 'its second confirmer is its creator, preparer or subject';
    else if (c.status === 'approved' && c.second_confirmer_id === null && !c.dual_override_reason) why = 'it is approved without a second finance confirmation or an audited override';
    else if (c.status === 'approved' && c.ack_status !== 'acknowledged' && !c.ack_override_reason) why = `it is approved but the cashier's acknowledgement is '${c.ack_status}' and there is no override reason`;
    else if (c.auto_approved) why = 'it was auto-approved without both confirmations';
    else why = 'it was acknowledged by someone other than its cashier';
    out.push({ check: 'level2_dual_control', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`, message: `Cashout ${c.cashout_number}: ${why}.`, data: { status: c.status, ack_status: c.ack_status } });
  }
  // Approved by a person (not auto) => the approver must be recorded.
  const noApprover = await db.query(
    `SELECT id, cashout_number FROM cashouts WHERE level = 2 AND dual_control AND status = 'approved' AND NOT auto_approved AND approved_by IS NULL
     ORDER BY id LIMIT ${MAX_PER_CHECK}`);
  for (const c of noApprover.rows) {
    out.push({ check: 'level2_dual_control', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
      message: `Cashout ${c.cashout_number}: it is approved by a person but no approver is recorded.`, data: { reason: 'approved_by_missing' } });
  }
  // Auto-completed with manual ZAAD / eDahab => an independent, live statement must exist.
  const autos = await db.query(
    `SELECT id, cashout_number, breakdown, cashier_id, created_by, head_of_cashiers_id FROM cashouts
     WHERE level = 2 AND dual_control AND status = 'approved' AND auto_approved ORDER BY id LIMIT 2000`);
  for (const c of autos.rows) {
    if (!needsStatement(c)) continue;
    const st = await db.query(
      `SELECT 1 FROM cashout_attachments WHERE cashout_id = $1 AND kind = 'statement' AND voided_at IS NULL
         AND uploaded_by IS NOT NULL AND uploaded_by <> ALL($2::int[]) LIMIT 1`,
      [c.id, [c.cashier_id, c.created_by, c.head_of_cashiers_id].filter((x) => x != null)]);
    if (!st.rows.length) {
      out.push({ check: 'level2_dual_control', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
        message: `Cashout ${c.cashout_number}: it was auto-completed with manual ZAAD / eDahab but has no independent, live merchant statement.`, data: { reason: 'statement_missing' } });
    }
  }
  return out;
}

// (6) Debt conversion links: converted_by_payment_id points to an existing,
// recorded, real (non-debt) payment; a leftover row's parent exists.
async function checkConversionLinks(db) {
  const r = await db.query(
    `SELECT p.id, 'converted' AS kind, p.converted_by_payment_id AS ref, t.status AS ref_status, t.method AS ref_method, (t.id IS NULL) AS missing
     FROM payments p LEFT JOIN payments t ON t.id = p.converted_by_payment_id
     WHERE p.converted_by_payment_id IS NOT NULL AND (t.id IS NULL OR t.status <> 'recorded' OR t.method = 'debt')
     UNION ALL
     SELECT p.id, 'leftover', p.leftover_of_payment_id, t.status, t.method, (t.id IS NULL)
     FROM payments p LEFT JOIN payments t ON t.id = p.leftover_of_payment_id
     WHERE p.leftover_of_payment_id IS NOT NULL AND t.id IS NULL
     ORDER BY 1 LIMIT ${MAX_PER_CHECK}`);
  return r.rows.map((x) => ({
    check: 'conversion_link', entity: 'payment', id: x.id, link: '/financial/transactions',
    message: x.kind === 'converted'
      ? (x.missing ? `Payment #${x.id} was converted by payment #${x.ref}, which does not exist.` : `Payment #${x.id} was converted by payment #${x.ref}, which is ${x.ref_status}${x.ref_method === 'debt' ? ' and debt-marked' : ''} (expected a recorded real payment).`)
      : `Leftover payment #${x.id} points to parent payment #${x.ref}, which does not exist.`,
    data: { kind: x.kind, ref: x.ref },
  }));
}

// (6b) Collector-registered customers (phase 5): a pending / rejected customer
// must have NO invoice, debt, payment or open list membership (nothing is
// generated until approval), and an ACTIVE customer a collector registered
// must carry the approver (approved_by).
async function checkCustomerRegistration(db) {
  const out = [];
  const unapproved = await db.query(
    `SELECT c.id, c.customer_number, c.status,
            EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = c.id) AS has_invoice,
            EXISTS (SELECT 1 FROM debts d WHERE d.customer_id = c.id) AS has_debt,
            EXISTS (SELECT 1 FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.customer_id = c.id) AS has_payment,
            EXISTS (SELECT 1 FROM batch_customers bc WHERE bc.customer_id = c.id) AS on_list
     FROM customers c WHERE c.status IN ('pending', 'rejected')
       AND (EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = c.id)
         OR EXISTS (SELECT 1 FROM debts d WHERE d.customer_id = c.id)
         OR EXISTS (SELECT 1 FROM batch_customers bc WHERE bc.customer_id = c.id))
     ORDER BY c.id LIMIT ${MAX_PER_CHECK}`);
  for (const x of unapproved.rows) {
    const what = [x.has_invoice && 'an invoice', x.has_debt && 'a debt', x.has_payment && 'a payment', x.on_list && 'a collection list entry'].filter(Boolean).join(', ');
    out.push({ check: 'customer_registration', entity: 'customer', id: x.id, link: '/customers', message: `Customer ${x.customer_number} is ${x.status} (not approved) but has ${what}.`, data: { status: x.status } });
  }
  const noApprover = await db.query(
    `SELECT id, customer_number FROM customers WHERE registered_via = 'collector' AND status IN ('active', 'suspended') AND approved_by IS NULL ORDER BY id LIMIT ${MAX_PER_CHECK}`);
  for (const x of noApprover.rows) {
    out.push({ check: 'customer_registration', entity: 'customer', id: x.id, link: '/customers', message: `Customer ${x.customer_number} was registered by a collector and is active, but nobody approved it.`, data: { reason: 'approved_by_missing' } });
  }
  return out;
}

// (7) ZAAD attempts not resolved: 'pending' for more than 10 minutes, or an
// 'unknown' / 'reconciliation_required' outcome nobody has resolved.
async function checkZaadAttempts(db) {
  const r = await db.query(
    `SELECT id, invoice_id, status, source, created_at, transaction_id FROM portal_zaad_attempts
     WHERE (status = 'pending' AND created_at < NOW() - INTERVAL '10 minutes') OR status IN ('unknown', 'reconciliation_required')
     ORDER BY id LIMIT ${MAX_PER_CHECK}`);
  return r.rows.map((a) => ({
    check: 'zaad_stuck', entity: 'zaad_attempt', id: a.id, link: `/financial/invoices/${a.invoice_id}`,
    message: a.status === 'pending'
      ? `ZAAD attempt #${a.id} (${a.source}) has been pending since ${new Date(a.created_at).toISOString()}.`
      : `ZAAD attempt #${a.id} (${a.source}) is '${a.status}'${a.transaction_id ? ` (transaction ${a.transaction_id})` : ''} and needs resolving.`,
    data: { status: a.status, invoice_id: a.invoice_id },
  }));
}

// (8) Deposits: verified deposits never exceed the cash approved for deposit
// (per currency; a deposit on a cashout that is not approved is flagged too).
async function checkDeposits(db) {
  const r = await db.query(
    `SELECT co.id, co.cashout_number, co.status, co.breakdown, co.cash_amount, co.slsh_amount, co.deposit_exempt,
            (SELECT er.rate FROM exchange_rates er WHERE er.effective_from <= co.created_at ORDER BY er.effective_from DESC LIMIT 1) AS legacy_rate,
            COALESCE(SUM(dp.amount) FILTER (WHERE dp.currency = 'USD'), 0) AS usd,
            COALESCE(SUM(dp.amount) FILTER (WHERE dp.currency = 'SLSH'), 0) AS slsh
     FROM cashouts co JOIN cashout_deposits dp ON dp.cashout_id = co.id AND dp.verified_at IS NOT NULL AND dp.voided_at IS NULL
     GROUP BY co.id ORDER BY co.id`);
  const out = [];
  for (const c of r.rows) {
    const link = `/financial/cashouts/${c.id}`;
    if (c.status !== 'approved') {
      out.push({ check: 'deposit_excess', entity: 'cashout', id: c.id, link, message: `Cashout ${c.cashout_number} is '${c.status}' but has verified deposits.`, data: { status: c.status } });
      continue;
    }
    const req = requiredDeposit(c, n(c.legacy_rate));
    if (req.exempt) continue;
    for (const cur of ['USD', 'SLSH']) {
      const dep = Number(cur === 'USD' ? c.usd : c.slsh);
      if (cur === 'SLSH' && req.slsh_unvalued) continue;
      if (dep > Number(req[cur] || 0) + tolOf(cur)) {
        out.push({ check: 'deposit_excess', entity: 'cashout', id: c.id, link,
          message: `Cashout ${c.cashout_number}: verified ${cur} deposits ${r2(dep)} exceed the approved cash ${r2(req[cur] || 0)} ${cur}.`, data: { currency: cur, deposited: dep, approved_cash: Number(req[cur] || 0) } });
      }
    }
  }
  return out.slice(0, MAX_PER_CHECK);
}

// (9) Finance ledger (phase 4). The ledger must agree with its sources:
//  - every approved level-2 cashout has exactly its income entries (counted
//    amount per currency), and no income entry exists for anything else;
//  - every recorded / confirmed expense or manual income has exactly ONE
//    entry of the signed amount; a voided one nets to zero (or never posted);
//    one awaiting its second confirmation has none;
//  - an amount above its threshold was confirmed by a DISTINCT second user (or
//    carries a documented admin override) and was never "recorded" alone;
//  - the per-currency balance equals the sum derived from the sources.
async function checkFinanceLedger(db) {
  const { getTimezone } = require('./autoBilling');
  const out = [];
  const eps = 0.005;
  const BATCH = 2000;
  // SQL form of financeLedger.cashoutIncomeLines: a COUNTED breakdown carries the
  // per-currency received amounts, anything else is legacy (actual_amount as USD).
  const expectedSql = (cur) => (cur === 'USD'
    ? `CASE WHEN c.breakdown->>'mode' = 'counted' AND c.breakdown->'totals' IS NOT NULL AND (c.breakdown->'totals'->'USD' IS NOT NULL OR c.breakdown->'totals'->'SLSH' IS NOT NULL)
        THEN COALESCE((c.breakdown->'totals'->'USD'->>'actual')::numeric, 0) ELSE COALESCE(c.actual_amount, 0) END`
    : `CASE WHEN c.breakdown->>'mode' = 'counted' AND c.breakdown->'totals' IS NOT NULL AND (c.breakdown->'totals'->'USD' IS NOT NULL OR c.breakdown->'totals'->'SLSH' IS NOT NULL)
        THEN COALESCE((c.breakdown->'totals'->'SLSH'->>'actual')::numeric, 0) ELSE 0 END`);
  const derived = { USD: 0, SLSH: 0 };

  // Cashouts: expected vs ledger per cashout and currency, and the expected SUM.
  for (const cur of ['USD', 'SLSH']) {
    const sum = (await db.query(`SELECT COALESCE(SUM(${expectedSql(cur)}), 0) AS s FROM cashouts c WHERE c.level = 2 AND c.status = 'approved'`)).rows[0].s;
    derived[cur] += Number(sum);
    const bad = (await db.query(
      `SELECT c.id, c.cashout_number, ${expectedSql(cur)} AS expected, COALESCE(e.amt, 0) AS got, COALESCE(e.n, 0) AS n
       FROM cashouts c
       LEFT JOIN (SELECT source_id, SUM(amount) AS amt, COUNT(*)::int AS n FROM finance_ledger_entries WHERE source_type = 'cashout' AND currency = $1 GROUP BY source_id) e ON e.source_id = c.id
       WHERE c.level = 2 AND c.status = 'approved' AND (ABS(${expectedSql(cur)} - COALESCE(e.amt, 0)) > $2 OR COALESCE(e.n, 0) > 1)
       ORDER BY c.id LIMIT ${MAX_PER_CHECK}`, [cur, eps])).rows;
    for (const c of bad) {
      out.push({ check: 'finance_cashout_income', entity: 'cashout', id: c.id, link: `/financial/cashouts/${c.id}`,
        message: `Cashout ${c.cashout_number}: the finance ledger holds ${r2(c.got)} ${cur} but the approved cashout counted ${r2(c.expected)} ${cur}.`, data: { currency: cur, ledger: Number(c.got), counted: Number(c.expected) } });
    }
  }
  const orphans = (await db.query(
    `SELECT e.id, e.source_type, e.source_id FROM finance_ledger_entries e WHERE
       (e.source_type = 'cashout' AND NOT EXISTS (SELECT 1 FROM cashouts c WHERE c.id = e.source_id AND c.level = 2 AND c.status = 'approved'))
       OR (e.source_type IN ('expense', 'expense_void') AND NOT EXISTS (SELECT 1 FROM finance_expenses x WHERE x.id = e.source_id))
       OR (e.source_type IN ('other_income', 'other_income_void') AND NOT EXISTS (SELECT 1 FROM finance_other_income x WHERE x.id = e.source_id))
       OR (e.source_type = 'adjustment' AND NOT EXISTS (SELECT 1 FROM finance_adjustments x WHERE x.id = e.source_id))
     ORDER BY e.id LIMIT ${MAX_PER_CHECK}`)).rows;
  for (const o of orphans) {
    out.push({ check: 'finance_orphan_entry', entity: 'finance_entry', id: o.id, link: '/finance/ledger', message: `Ledger entry #${o.id} points to a ${o.source_type} #${o.source_id} that does not exist or is not approved.`, data: { source_type: o.source_type, source_id: o.source_id } });
  }
  const tz = await getTimezone();
  for (const [table, srcType, voidType, sign, label, link, party] of [['finance_expenses', 'expense', 'expense_void', -1, 'Expense', '/finance/expenses', 'payee'], ['finance_other_income', 'other_income', 'other_income_void', 1, 'Other income', '/finance/other-income', 'payer']]) {
    // Derived balance contribution: effective (recorded / confirmed) items only, by SQL SUM.
    const sums = (await db.query(`SELECT currency, COALESCE(SUM(amount), 0) AS s FROM ${table} WHERE status IN ('recorded', 'confirmed') GROUP BY currency`)).rows;
    for (const x of sums) derived[x.currency] += sign * Number(x.s);
    // Per-item checks scanned in keyset batches (no hard cap on the table size).
    let last = 0;
    for (;;) {
      const rows = (await db.query(
        `SELECT m.id, m.ref_number, m.status, m.amount, m.currency, m.amount_usd, m.requires_second, m.requires_admin, m.threshold_usd, m.admin_threshold_usd, m.recorded_by, m.second_confirmer_id,
                m.dual_override_reason, m.${party === 'payee' ? 'expense_date' : 'income_date'} AS biz_date, (m.created_at AT TIME ZONE $4)::date AS created_day,
                (SELECT u.role FROM v2_users u WHERE u.id = m.second_confirmer_id) AS confirmer_role,
                COALESCE((SELECT SUM(e.amount) FROM finance_ledger_entries e WHERE e.source_type = $1 AND e.source_id = m.id), 0) AS main_sum,
                (SELECT COUNT(*)::int FROM finance_ledger_entries e WHERE e.source_type = $1 AND e.source_id = m.id) AS main_n,
                COALESCE((SELECT SUM(e.amount) FROM finance_ledger_entries e WHERE e.source_type = $2 AND e.source_id = m.id), 0) AS void_sum,
                (SELECT COUNT(*)::int FROM finance_ledger_entries e WHERE e.source_type = $2 AND e.source_id = m.id) AS void_n
         FROM ${table} m WHERE m.id > $3 ORDER BY m.id LIMIT ${BATCH}`, [srcType, voidType, last, tz])).rows;
      if (!rows.length) break;
      last = rows[rows.length - 1].id;
      for (const m of rows) {
        const signed = sign * Number(m.amount);
        let why = null;
        if (m.status === 'pending_second') { if (m.main_n !== 0 || m.void_n !== 0) why = 'it awaits its second confirmation but already has ledger entries'; }
        else if (m.status === 'recorded' || m.status === 'confirmed') {
          if (m.main_n !== 1 || Math.abs(Number(m.main_sum) - signed) > eps) why = `it should have exactly one ledger entry of ${r2(signed)} ${m.currency} (found ${m.main_n} totalling ${r2(m.main_sum)})`;
          else if (m.void_n !== 0) why = 'it is not voided but has a compensating entry';
        } else if (m.status === 'voided') {
          const net = Number(m.main_sum) + Number(m.void_sum);
          if (!(m.main_n === 0 && m.void_n === 0) && !(m.main_n === 1 && m.void_n === 1 && Math.abs(net) <= eps)) why = `it is voided but its ledger entries do not net to zero (${m.main_n} + ${m.void_n} entries, net ${r2(net)})`;
        }
        if (!why) {
          const cutoff = new Date(`${String(m.biz_date).slice(0, 10)}T00:00:00Z`).getTime() + 7 * 86400000;
          const createdMs = new Date(`${String(m.created_day).slice(0, 10)}T00:00:00Z`).getTime();
          if (m.status === 'recorded' && m.requires_second) why = 'it needs a second confirmation but is recorded as final';
          else if (!m.requires_second && Number(m.amount_usd) > Number(m.threshold_usd) + 0.000001) why = `it is above the threshold (${r2(m.amount_usd)} > ${r2(m.threshold_usd)} USD) but did not require a second confirmation`;
          else if (m.status === 'recorded' && createdMs > cutoff) why = 'it is back-dated by more than 7 days but was recorded as final without a second confirmation';
          else if (!m.requires_admin && m.admin_threshold_usd !== null && Number(m.amount_usd) > Number(m.admin_threshold_usd) + 0.000001) why = `it is above the admin tier (${r2(m.amount_usd)} > ${r2(m.admin_threshold_usd)} USD) but did not require an admin`;
          else if (m.status === 'confirmed' && m.requires_admin && m.confirmer_role !== 'admin') why = 'it is above the admin tier but was not confirmed by an admin';
          else if (m.status === 'confirmed' && m.requires_admin && Number(m.second_confirmer_id) === Number(m.recorded_by)) why = 'it is above the admin tier and was confirmed by the person who recorded it';
          else if (m.status === 'confirmed' && m.second_confirmer_id !== null && Number(m.second_confirmer_id) === Number(m.recorded_by) && !m.dual_override_reason) why = 'it was confirmed by the person who recorded it, without a documented override';
          else if (m.status === 'confirmed' && m.second_confirmer_id === null) why = 'it is confirmed without a second confirmer';
        }
        if (why) out.push({ check: 'finance_movement', entity: table === 'finance_expenses' ? 'finance_expense' : 'finance_other_income', id: m.id, link: `${link}/${m.id}`, message: `${label} ${m.ref_number}: ${why}.`, data: { status: m.status } });
      }
    }
  }
  const adj = (await db.query('SELECT currency, COALESCE(SUM(amount), 0) AS s FROM finance_adjustments GROUP BY currency')).rows;
  for (const a of adj) derived[a.currency] += Number(a.s);
  const bal = (await db.query('SELECT currency, COALESCE(SUM(amount), 0) AS s FROM finance_ledger_entries GROUP BY currency')).rows;
  for (const cur of ['USD', 'SLSH']) {
    const got = Number((bal.find((b) => b.currency === cur) || {}).s || 0);
    if (Math.abs(got - derived[cur]) > eps) {
      out.push({ check: 'finance_balance', entity: 'finance_ledger', id: cur, link: '/finance/ledger', message: `The ${cur} ledger balance is ${r2(got)} but its sources add up to ${r2(derived[cur])}.`, data: { currency: cur, ledger: got, derived: derived[cur] } });
    }
  }
  return out.slice(0, 500);
}

const CHECKS = [
  ['payment_target', checkPaymentTargets],
  ['invoices', checkInvoices],
  ['auto_debt', checkAutoDebts],
  ['standalone_debt', checkStandaloneDebts],
  ['cashouts', checkCashouts],
  ['handovers', checkHandovers],
  ['level2_dual_control', checkLevel2],
  ['conversion_link', checkConversionLinks],
  ['zaad_stuck', checkZaadAttempts],
  ['deposit_excess', checkDeposits],
  ['finance_ledger', checkFinanceLedger],
  ['customer_registration', checkCustomerRegistration],
];

function violationKey(v) { return `${v.check}:${v.entity}:${v.id}`; }
function hashViolations(violations) {
  const keys = violations.map(violationKey).sort();
  return crypto.createHash('sha256').update(keys.join('\n')).digest('hex');
}

async function runIntegrityChecks(db = pool) {
  const rate = await currentRate(db);
  const violations = [];
  const checks = {};
  for (const [name, fn] of CHECKS) {
    const t0 = Date.now();
    try {
      // A check returns its violations, or { violations, total } when it
      // caps the rows it sends back (total = every violation found).
      const res = await fn(db, rate);
      const v = Array.isArray(res) ? res : res.violations;
      const total = Array.isArray(res) ? v.length : res.total;
      violations.push(...v);
      checks[name] = { ok: true, count: v.length, total, truncated: total > v.length, ms: Date.now() - t0 };
    } catch (e) {
      // A check that cannot run is itself reported (never silently "OK").
      checks[name] = { ok: false, error: e.message, ms: Date.now() - t0 };
      violations.push({ check: 'checker_error', entity: 'check', id: name, message: `Integrity check '${name}' failed to run: ${e.message}`, link: null, data: null });
    }
  }
  // total: every violation found (a capped check may return fewer rows than it found).
  const total = violations.length + Object.values(checks).reduce((s, c) => s + (c.truncated ? c.total - c.count : 0), 0);
  return { ok: violations.length === 0, count: violations.length, total, violations, checks, hash: hashViolations(violations), checked_at: new Date().toISOString() };
}

// ---- stored state + daily monitor ----

// Runs every check and stores the result as the latest run.
async function runAndStore(db = pool) {
  const result = await runIntegrityChecks(db);
  await db.query(
    `INSERT INTO money_integrity_state (id, last_run_at, last_hash, last_count, last_result) VALUES (1, NOW(), $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET last_run_at = EXCLUDED.last_run_at, last_hash = EXCLUDED.last_hash, last_count = EXCLUDED.last_count, last_result = EXCLUDED.last_result`,
    [result.hash, result.count, JSON.stringify(result)]);
  return result;
}

async function latestStored(db = pool) {
  const r = await db.query('SELECT last_result FROM money_integrity_state WHERE id = 1');
  return r.rows[0] && r.rows[0].last_result ? r.rows[0].last_result : null;
}

// One monitor tick: run, store, and notify every active admin ONLY when the
// violation set differs from the one they were last notified about (hash
// dedupe). The very first run with no violations notifies nobody.
// Returns { result, notified }.
async function checkAndNotify(db = pool) {
  const { createStaffNotification, logNotificationFailure } = require('./staffNotifications');
  const result = await runAndStore(db);
  const prev = (await db.query('SELECT notified_hash FROM money_integrity_state WHERE id = 1')).rows[0];
  const prevHash = prev ? prev.notified_hash : null;
  const cleanHash = hashViolations([]);
  if (result.hash === (prevHash || cleanHash)) return { result, notified: 0 };
  let notified = 0;
  const admins = (await db.query(`SELECT id FROM v2_users WHERE is_active = TRUE AND role = 'admin' ORDER BY id`)).rows;
  const title = result.count === 0 ? 'Money integrity: all checks pass again' : `Money integrity: ${result.count} issue${result.count === 1 ? '' : 's'} found`;
  const byCheck = {};
  for (const v of result.violations) byCheck[v.check] = (byCheck[v.check] || 0) + 1;
  const body = result.count === 0 ? 'Every money integrity check passes.' : Object.entries(byCheck).map(([k, c]) => `${k}: ${c}`).join(', ');
  for (const a of admins) {
    try { await createStaffNotification({ recipientId: a.id, eventType: 'money.integrity', title, body, entityType: 'money_integrity', entityId: null }, db); notified += 1; } catch (e) { logNotificationFailure('money.integrity', e); }
  }
  if (admins.length === 0 || notified > 0) {
    await db.query('UPDATE money_integrity_state SET notified_hash = $1, notified_at = NOW() WHERE id = 1', [result.hash]);
  }
  return { result, notified };
}

// Daily. Disabled with INTEGRITY_MONITOR=off (the test suite drives
// checkAndNotify itself).
function startMonitor() {
  if (process.env.INTEGRITY_MONITOR === 'off') return null;
  const safe = () => checkAndNotify().catch((e) => console.error('money integrity monitor failed:', e && e.message));
  const first = setTimeout(safe, 5 * 60 * 1000);
  const timer = setInterval(safe, 24 * 60 * 60 * 1000);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return { first, timer };
}

module.exports = {
  runIntegrityChecks, runAndStore, latestStored, checkAndNotify, startMonitor, hashViolations, violationKey,
  checkPaymentTargets, checkInvoices, checkAutoDebts, checkStandaloneDebts, checkCashouts, checkHandovers, checkLevel2, checkConversionLinks, checkZaadAttempts, checkDeposits, checkFinanceLedger, checkCustomerRegistration,
};
