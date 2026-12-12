const express = require('express');
const crypto = require('crypto');
const { pool, logAudit } = require('../db');
const { requireRole } = require('../middleware/auth');
const paymentsRouter = require('./payments');
const { amountPrecisionError } = require('../lib/paymentRules');
const debtPayments = require('../lib/debtPayments');
const cm = require('../lib/collectorMoney');
const handover = require('../lib/handover');
const logger = require('../lib/logger');

// Collector money chain, phase 1 — the ONLY financial endpoints a collector
// can reach. Mounted inside routes/collectionSync.js (after its
// authenticateToken), so every path here is /api/v2/collection-sync/...
// requireRole('collector', 'admin') on each route; a collector still gets
// 403 on every Billing / Transactions / Debts / Cashout / Reports money
// endpoint (their role lists are unchanged). Ownership of the customer is
// re-checked server side for every write (lib/collectorMoney.js).
const router = express.Router();
const COLLECTOR_ROLES = ['collector', 'admin'];

const bad = (res, message, code = 'VALIDATION', status = 400) => res.status(status).json({ error: { message, code } });

function sendOutcome(res, outcome) {
  if (outcome.kind === 'ok') return res.status(201).json({ data: outcome.receipt, meta: { outcome: 'accepted' } });
  if (outcome.kind === 'already_applied') return res.status(200).json({ data: outcome.receipt, meta: { outcome: 'already_applied' } });
  if (outcome.kind === 'rate_limited') {
    res.set('Retry-After', String(outcome.retryAfterSec));
    return bad(res, 'Too many payment attempts in the last hour. Wait a few minutes and try again.', 'RATE_LIMITED', 429);
  }
  return bad(res, outcome.message, outcome.code, outcome.status);
}

// POST /payments — record one field payment online (cash / eDahab / ZAAD
// manual). Idempotent on action_uuid: the same uuid again returns the
// original receipt (200, meta.outcome 'already_applied'), never a second
// payment. The offline queue replays the very same action through
// POST /replay (action_type 'payment.record').
router.post('/payments', requireRole(...COLLECTOR_ROLES), async (req, res) => {
  const v = cm.validatePaymentInput(req.body);
  if (v.error) return bad(res, v.error);
  // Online: the server time IS the capture time. client_captured_at is only
  // kept for payments taken offline (replay), which is what marks them
  // "synced (taken offline)" in My collections.
  v.value.capturedAt = null;
  try {
    const employeeId = await cm.resolveEmployeeIdForUser(req.user);
    const outcome = await cm.recordCollectorPayment({ user: req.user, employeeId, input: v.value, source: 'online' });
    return sendOutcome(res, outcome);
  } catch (err) {
    logger.error('collector_payment_failed', { message: err && err.message });
    return bad(res, 'Failed to record the payment. Nothing was saved; it may be retried.', 'INTERNAL', 500);
  }
});

// POST /payments/zaad-request — ZAAD API push to the customer's phone,
// ONLINE ONLY. Runs the staff ZAAD flow of routes/payments.js unchanged
// (runStaffZaadRequest: precheck, per-invoice in-flight lock, 15-minute
// PAYMENT_UNCONFIRMED block, attempt row, reconciliation + admin alerts),
// with the collector as actor, channel 'collector' and the ownership rule
// instead of the zone check. Ownership is checked before the gateway call;
// once WAAFI has moved the money the payment is recorded (a later ownership
// change must never turn received money into a reconciliation case).
// Standalone debts have no invoice, so no WAAFI attempt guard: ZAAD for them
// is recorded manually with the transaction code (method 'zaad').
// Order (ids cannot be enumerated): ownership FIRST — a missing invoice /
// debt and a customer who is not his get the same 403 NOT_YOUR_CUSTOMER —
// then the debt / invoice state. The target phone must be one of the
// customer's own registered numbers (phone, alternate, WhatsApp): the app
// lets the collector CHOOSE among them, never type a free number.
router.post('/payments/zaad-request', requireRole(...COLLECTOR_ROLES), async (req, res) => {
  const b = req.body || {};
  const parseId = (raw) => (raw === undefined || raw === null || raw === '' ? null : (/^\d+$/.test(String(raw)) && Number(raw) > 0 && Number(raw) <= 2147483647 ? Number(raw) : NaN));
  const invoiceIdIn = parseId(b.invoice_id);
  const debtId = parseId(b.debt_id);
  if (Number.isNaN(invoiceIdIn) || Number.isNaN(debtId)) return bad(res, 'invoice_id / debt_id must be positive integers.');
  if ((invoiceIdIn === null) === (debtId === null)) return bad(res, 'Give exactly one of invoice_id or debt_id.');
  const phoneDigits = String(b.phone || '').replace(/\D/g, '');
  if (phoneDigits.length < 7 || phoneDigits.length > 15) return bad(res, 'A valid phone number is required.');
  const amt = typeof b.amount === 'number' ? b.amount : NaN;
  if (!Number.isFinite(amt) || amt <= 0 || amt > 1e9) return bad(res, 'amount must be a positive number.');
  const cur = String(b.currency || '').toUpperCase();
  if (!['USD', 'SLSH'].includes(cur)) return bad(res, 'currency must be USD or SLSH.');
  const precision = amountPrecisionError(amt, cur);
  if (precision) return bad(res, precision);

  try {
    const collector = cm.isCollector(req.user);
    const employeeId = await cm.resolveEmployeeIdForUser(req.user);
    const { today } = await cm.companyToday();
    const notYours = async (entityType, entityId) => {
      await logAudit({
        actorId: req.user.id, actorUsername: req.user.username, action: 'collector.payment_rejected', entityType, entityId,
        before: null, after: { source: 'zaad_push', code: 'NOT_YOUR_CUSTOMER', amount: amt, currency: cur },
      }).catch((e) => logger.error('collector_zaad_reject_audit_failed', { message: e && e.message }));
      return { status: 403, code: 'NOT_YOUR_CUSTOMER', message: 'This customer is not on your list or in your Sub Zones.' };
    };
    const owns = (customerId) => (!collector ? Promise.resolve(true)
      : cm.collectorOwnsCustomer(pool, { userId: req.user.id, employeeId, customerId, today }));
    const send = (e) => bad(res, e.message, e.code, e.status);

    let invoiceId = invoiceIdIn;
    let viaDebtId = null;
    if (debtId !== null) {
      const debt = (await pool.query('SELECT * FROM debts WHERE id = $1', [debtId])).rows[0];
      if (!debt) return collector ? send(await notYours('debt', debtId)) : bad(res, 'Debt not found.', 'NOT_FOUND', 404);
      if (!(await owns(debt.customer_id))) return send(await notYours('debt', debtId));
      if (debt.invoice_id === null) return bad(res, 'ZAAD push is not available for a standalone debt — record the ZAAD payment with its transaction code instead.', 'ZAAD_NOT_AVAILABLE', 409);
      const blocked = debtPayments.checkAutoDebtForCollection(debt);
      if (blocked) return bad(res, blocked.message, blocked.code, blocked.status);
      invoiceId = debt.invoice_id;
      viaDebtId = debt.id;
    }
    const rate = cm.consumePaymentAttempt(req.user.id);
    if (!rate.ok) {
      res.set('Retry-After', String(rate.retryAfterSec));
      return bad(res, 'Too many payment attempts in the last hour. Wait a few minutes and try again.', 'RATE_LIMITED', 429);
    }
    // Runs inside runStaffZaadRequest BEFORE any existence / state check.
    const accessCheck = async (invoice) => {
      if (!invoice) return collector ? notYours('invoice', invoiceId) : { status: 404, code: 'NOT_FOUND', message: 'Invoice not found.' };
      if (!(await owns(invoice.customer_id))) return notYours('invoice', invoice.id);
      if (!(await cm.phoneBelongsToCustomer(pool, invoice.customer_id, phoneDigits))) {
        return { status: 400, code: 'PHONE_NOT_REGISTERED', message: "This phone number is not registered for this customer. Choose one of the customer's own numbers." };
      }
      return null;
    };
    const onRecorded = async (payment) => {
      await logAudit({
        actorId: req.user.id, actorUsername: req.user.username, action: 'collector.zaad_requested', entityType: 'payment', entityId: payment.id,
        before: null, after: { payment_id: payment.id, invoice_id: invoiceId, debt_id: viaDebtId, amount: amt, currency: cur, target_phone: phoneDigits },
      });
    };
    return await paymentsRouter.runStaffZaadRequest(res, req.user, {
      invoiceId, viaDebtId, phoneDigits, amt, cur, channel: cm.COLLECTOR_CHANNEL, accessCheck, onRecorded,
    });
  } catch (err) {
    logger.error('collector_zaad_request_failed', { message: err && err.message });
    if (!res.headersSent) return bad(res, 'Failed to process the ZAAD request.', 'INTERNAL', 500);
    return undefined;
  }
});

// GET /queue-key — the per-user RECOVERY key of the collector app's
// encrypted offline queue. Payment entries are additionally encrypted with
// it (the session key changes at every login), so payments a collector took
// offline survive a fresh sign-in on the same phone and can only be read by
// that same user after he authenticates again. Derived server side
// (HMAC of JWT_SECRET, never stored, never the JWT secret itself); the app
// keeps it in memory only. Not cacheable.
router.get('/queue-key', requireRole(...COLLECTOR_ROLES), (req, res) => {
  const key = crypto.createHmac('sha256', process.env.JWT_SECRET).update(`gurmad-collector-queue-recovery:v1:${req.user.id}`).digest('base64');
  res.set('Cache-Control', 'no-store');
  res.json({ data: { key, user_id: req.user.id } });
});

// GET /my-collections?date=YYYY-MM-DD (default: today, company timezone) —
// the caller's OWN field payments of that day, totals per currency and
// method (lib/moneyReceived), and what he still has to hand over.
router.get('/my-collections', requireRole(...COLLECTOR_ROLES), async (req, res) => {
  const date = req.query.date;
  if (date !== undefined && !paymentsRouter.validDate(date)) return bad(res, 'date must be YYYY-MM-DD.');
  try {
    res.json({ data: await cm.myCollections(req.user.id, date || null) });
  } catch (err) {
    logger.error('collector_my_collections_failed', { message: err && err.message });
    return bad(res, 'Failed to load your collections.', 'INTERNAL', 500);
  }
});

// GET /payments/:id/receipt — receipt of one of the caller's OWN field
// payments; any other id (another collector's, a Billing payment, unknown)
// is 404 — never revealing that it exists.
router.get('/payments/:id/receipt', requireRole(...COLLECTOR_ROLES), async (req, res) => {
  const raw = String(req.params.id);
  if (!/^\d{1,10}$/.test(raw) || Number(raw) > 2147483647) return bad(res, 'Receipt not found.', 'NOT_FOUND', 404);
  try {
    const receipt = await cm.buildReceipt(Number(raw), req.user.id);
    if (!receipt) return bad(res, 'Receipt not found.', 'NOT_FOUND', 404);
    res.json({ data: receipt });
  } catch (err) {
    logger.error('collector_receipt_failed', { message: err && err.message });
    return bad(res, 'Failed to load the receipt.', 'INTERNAL', 500);
  }
});

// ---------- Phase 2: level-1 handovers (lib/handover.js) ----------
// The collector reads and answers ONLY his own handovers (subject = him);
// another collector's id, a level-2 cashout or an unknown id is 404.
// Collector role only (an admin is never the subject of a handover).
// Online only — the collector app never queues these.
const HANDOVER_ROLES = ['collector'];
const handoverId = (raw) => (/^\d{1,10}$/.test(String(raw)) && Number(raw) > 0 && Number(raw) <= 2147483647 ? Number(raw) : null);

router.get('/handovers', requireRole(...HANDOVER_ROLES), async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await handover.listForCollector(req.user.id) });
  } catch (err) {
    logger.error('collector_handovers_failed', { message: err && err.message });
    return bad(res, 'Failed to load your handovers.', 'INTERNAL', 500);
  }
});

for (const [path, fn] of [['acknowledge', handover.acknowledge], ['dispute', handover.dispute], ['withdraw-dispute', (user, id) => handover.withdrawDispute(user, id)]]) {
  router.post(`/handovers/:id/${path}`, requireRole(...HANDOVER_ROLES), async (req, res) => {
    const id = handoverId(req.params.id);
    if (id === null) return bad(res, 'Handover not found.', 'NOT_FOUND', 404);
    try {
      const out = await fn(req.user, id, req.body || {});
      if (!out.ok) return bad(res, out.error.message, out.error.code, out.status);
      return res.json({ data: out.data });
    } catch (err) {
      logger.error(`collector_handover_${path}_failed`, { message: err && err.message });
      return bad(res, 'Failed to save your answer. Nothing was changed; try again.', 'INTERNAL', 500);
    }
  });
}

module.exports = router;
