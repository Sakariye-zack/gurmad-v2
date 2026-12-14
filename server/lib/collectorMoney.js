// Collector money chain, phase 1 — collector field collection.
//
// A collector records payments (cash, eDahab / ZAAD manual with the
// transaction code, ZAAD API push online) and collects debts ONLY for the
// customers he serves. Everything financial is REUSED, never re-implemented:
//   - invoice payments and invoice-linked (auto) debt collections go through
//     routes/payments.js recordPaymentCore (row lock, sizing via
//     lib/paymentRules, auto-debt sync, debt-marked conversion);
//   - standalone debts go through lib/debtPayments.recordDebtPaymentCore;
//   - "money received" totals use lib/moneyReceived;
//   - "not yet handed over" uses the cashout COVERED_SQL rule.
// payments.cashier_id keeps meaning "recorded_by": here it is the
// collector's own user id, with channel 'collector'.
//
// Ownership (zero trust — every id from the client is re-checked server
// side, inside the transaction, after the target row is locked): a customer
// is the collector's iff
//   (a) the customer is on a batch_customers row of an OPEN batch whose task
//       is assigned to this collector's employee record (the same open-batch
//       rule as GET /collection-sync/my-assignments and the same
//       task_resources ownership as collectorOwnsTask), or
//   (b) the customer's Sub Zone (routes.collector_user_id) is this user.
const { pool, logAudit } = require('../db');
const paymentsRouter = require('../routes/payments');
const debtPayments = require('./debtPayments');
const debtSuspension = require('./debtSuspension');
const moneyReceived = require('./moneyReceived');
const { PaymentError, amountPrecisionError } = require('./paymentRules');
const { getInvoiceBalance, getInvoiceBalancesBulk, getCurrentExchangeRate, EPSILON } = require('./financialCalculations');
const { getTimezone, localParts } = require('./autoBilling');
const { COVERED_SQL, FIELD_UNVERIFIED_SQL, UNAPPLIED_COVERED_SQL } = require('./cashoutCalculations');
const zaadAttempts = require('./zaadAttempts');
const { nationalDigits, formatPhoneLocal } = require('./phone');
const { createStaffNotification, logNotificationFailure } = require('./staffNotifications');
const logger = require('./logger');

const COLLECTOR_CHANNEL = 'collector';
const COLLECTOR_METHODS = ['cash', 'edahab', 'zaad'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE_RE = /^[A-Za-z0-9._\-/#: ]{1,50}$/;
const MAX_AMOUNT = 1e9;
const DUE_CUSTOMERS_LIMIT = 300;
const COLLECTIONS_LIMIT = 2000;

const isCollector = (user) => String((user && user.role) || '').toLowerCase() === 'collector';
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const curOf = (c) => (c === 'SLSH' ? 'SLSH' : 'USD');

// Ownership windows.
//  - ONLINE (strict, as of now): an open batch (assigned / in progress) that
//    is not stale — an auto daily list until its own date, a manual batch at
//    most MANUAL_BATCH_DAYS after its date.
//  - REPLAY of a payment taken offline, as of its capture day (bounded to
//    REPLAY_WINDOW_HOURS): a batch of his that covered that day and was open
//    or has since been closed (completed) — so a customer who left the list
//    overnight does not reject money legitimately taken yesterday.
// Rescheduled batch rows (moved to another list) never grant ownership, and
// an archived customer is never collectable (suspended stays collectable).
const MANUAL_BATCH_DAYS = 7;
const REPLAY_WINDOW_HOURS = 48;
const BATCH_LAST_DAY_SQL = (b) => `(CASE WHEN ${b}.auto_generated THEN COALESCE(${b}.end_date, ${b}.start_date) ELSE COALESCE(${b}.end_date, ${b}.start_date) + ${MANUAL_BATCH_DAYS} END)`;
const ONLINE_BATCH_SQL = (b, todayParam) =>
  `(${b}.status IN ('assigned', 'in_progress') AND ${BATCH_LAST_DAY_SQL(b)} >= ${todayParam}::date)`;
const REPLAY_BATCH_SQL = (b, dayParam) =>
  `(${b}.status IN ('assigned', 'in_progress', 'partially_completed', 'completed') AND ${b}.start_date <= ${dayParam}::date AND ${BATCH_LAST_DAY_SQL(b)} >= ${dayParam}::date)`;

async function companyToday() {
  const tz = await getTimezone();
  return { tz, today: localParts(new Date(), tz).date };
}

async function resolveEmployeeIdForUser(user, client = pool) {
  const r = await client.query('SELECT id FROM employees WHERE user_id = $1 ORDER BY id LIMIT 1', [user.id]);
  return r.rows[0]?.id ?? null;
}

// Company-local capture day of an offline payment, or null when it is
// missing or older than the replay window (then the strict rule applies).
function replayCaptureDay(capturedAt, tz, now = Date.now()) {
  if (!capturedAt) return null;
  const t = new Date(capturedAt).getTime();
  if (!Number.isFinite(t) || now - t > REPLAY_WINDOW_HOURS * 3600 * 1000) return null;
  return localParts(new Date(t), tz).date;
}

// Rule (a) batch OR rule (b) Sub Zone (as of now) for one customer.
// employeeId may be null (no employee record): only the Sub Zone rule can
// match. capturedDay (replay only) widens rule (a) as described above.
async function collectorOwnsCustomer(client, { userId, employeeId, customerId, today, capturedDay = null }) {
  if (!Number.isInteger(customerId)) return false;
  const r = await client.query(
    `SELECT (
       EXISTS (SELECT 1 FROM customers c0 WHERE c0.id = $1 AND c0.status NOT IN ('archived', 'pending', 'rejected'))
       AND (
         EXISTS (SELECT 1 FROM task_resources tr
                 JOIN tasks t ON t.id = tr.task_id
                 JOIN batches b ON b.id = t.batch_id
                 JOIN batch_customers bc ON bc.batch_id = b.id
                 WHERE tr.resource_type = 'collector' AND tr.resource_id = $2
                   AND bc.customer_id = $1 AND bc.status <> 'rescheduled'
                   AND (${ONLINE_BATCH_SQL('b', '$4')} OR ($5::date IS NOT NULL AND ${REPLAY_BATCH_SQL('b', '$5')})))
         OR EXISTS (SELECT 1 FROM customers c JOIN routes r ON r.id = c.route_id
                    WHERE c.id = $1 AND r.collector_user_id = $3)
       )
     ) AS owns`,
    [customerId, employeeId ?? -1, userId, today, capturedDay]
  );
  return r.rows[0].owns === true;
}

// The ZAAD phones a push may target: the customer's own registered numbers
// (phone, alternate phone, WhatsApp), de-duplicated on national digits.
function customerZaadPhones(row) {
  const seen = new Set();
  const out = [];
  for (const raw of [row.phone, row.alternate_phone, row.whatsapp]) {
    if (!raw) continue;
    const key = nationalDigits(raw) || String(raw).replace(/\D/g, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(formatPhoneLocal(raw));
  }
  return out;
}

// True when `phone` is one of the customer's registered numbers (national
// digits compared; a number that is not a Somaliland mobile is compared on
// its plain digits).
async function phoneBelongsToCustomer(client, customerId, phone) {
  const r = (await client.query('SELECT phone, alternate_phone, whatsapp FROM customers WHERE id = $1', [customerId])).rows[0];
  if (!r) return false;
  const want = nationalDigits(phone) || String(phone || '').replace(/\D/g, '');
  if (!want) return false;
  return [r.phone, r.alternate_phone, r.whatsapp].some((x) => x && (nationalDigits(x) || String(x).replace(/\D/g, '')) === want);
}

// ---------------------------------------------------------------------
// Amounts due — the minimal money block per customer for the collector app.
// Each amount owed appears ONCE: an invoice that has an open auto-tracked
// debt is shown as that debt (the auto debt mirrors the invoice's true
// remaining part, debt-marked rows included); every other open invoice is
// shown with its outstanding balance (getInvoiceBalancesBulk — the Billing
// rule). Manual debts linked to an invoice are not collectable in the field
// (Billing settles them) and are left out. Remaining uses the Debts rule
// (DEBT_REMAINING_SQL). Set-based: three queries for any number of customers.
// ---------------------------------------------------------------------
function emptyMoneyBlock() {
  return { invoices: [], debts: [], customer_total_due: { USD: 0, SLSH: 0 } };
}

async function loadMoneyBlocks(customerIds, client = pool) {
  const out = new Map();
  const ids = [...new Set(customerIds.filter((n) => Number.isInteger(n)))];
  if (!ids.length) return out;
  const ensure = (id) => { if (!out.has(id)) out.set(id, emptyMoneyBlock()); return out.get(id); };

  const debts = (await client.query(
    `SELECT d.id, d.customer_id, d.invoice_id, d.source, d.currency, d.created_at, i.invoice_number,
            ${debtPayments.DEBT_REMAINING_SQL('d')} AS remaining
     FROM debts d LEFT JOIN invoices i ON i.id = d.invoice_id
     WHERE d.customer_id = ANY($1::int[]) AND d.status = 'unpaid' AND (d.invoice_id IS NULL OR d.source = 'auto_invoice')
     ORDER BY d.created_at ASC, d.id ASC`,
    [ids]
  )).rows;
  for (const d of debts) {
    const remaining = Number(d.remaining);
    if (!(remaining > EPSILON)) continue;
    const cur = curOf(d.currency);
    const block = ensure(d.customer_id);
    block.debts.push({
      id: d.id, remaining: round2(remaining), currency: cur,
      source: d.source, invoice_id: d.invoice_id, invoice_number: d.invoice_number || null, created_at: d.created_at,
    });
    block.customer_total_due[cur] += remaining;
  }

  const invoices = (await client.query(
    `SELECT i.id, i.customer_id, i.invoice_number, i.created_at FROM invoices i
     WHERE i.customer_id = ANY($1::int[]) AND i.status IN ('unpaid', 'partial')
       AND NOT EXISTS (SELECT 1 FROM debts ad WHERE ad.invoice_id = i.id AND ad.source = 'auto_invoice' AND ad.status = 'unpaid')
     ORDER BY i.created_at ASC, i.id ASC`,
    [ids]
  )).rows;
  const balances = await getInvoiceBalancesBulk(invoices.map((i) => i.id), client);
  for (const inv of invoices) {
    const bal = balances.get(inv.id);
    if (!bal || !(bal.outstanding > EPSILON)) continue;
    const block = ensure(inv.customer_id);
    block.invoices.push({
      id: inv.id, invoice_number: inv.invoice_number, currency: bal.currency,
      outstanding: round2(bal.outstanding), created_at: inv.created_at,
    });
    block.customer_total_due[bal.currency] += bal.outstanding;
  }
  for (const block of out.values()) {
    block.customer_total_due = { USD: round2(block.customer_total_due.USD), SLSH: round2(block.customer_total_due.SLSH) };
  }
  return out;
}

// Customers of the collector's own Sub Zones that are NOT on today's lists
// but owe something — so debts can be collected on any day. Capped; ordered
// by name.
async function loadDueSubZoneCustomers(userId, excludeIds, client = pool) {
  const rows = (await client.query(
    `SELECT c.id AS customer_id, c.customer_number, c.name, c.business_name, c.phone, c.alternate_phone, c.whatsapp, c.address_line, c.customer_type,
            c.lat, c.lng, z.name AS zone_name, COALESCE(g.name, g.code) AS group_name, COALESCE(r.name, r.code) AS route_name
     FROM customers c
     JOIN routes r ON r.id = c.route_id
     LEFT JOIN zones z ON z.id = c.zone_id
     LEFT JOIN groups g ON g.id = c.group_id
     WHERE r.collector_user_id = $1 AND NOT (c.id = ANY($2::int[])) AND c.status NOT IN ('archived', 'pending', 'rejected')
       AND (EXISTS (SELECT 1 FROM invoices i WHERE i.customer_id = c.id AND i.status IN ('unpaid', 'partial'))
            OR EXISTS (SELECT 1 FROM debts d WHERE d.customer_id = c.id AND d.status = 'unpaid' AND (d.invoice_id IS NULL OR d.source = 'auto_invoice')))
     ORDER BY c.name ASC, c.id ASC
     LIMIT ${DUE_CUSTOMERS_LIMIT}`,
    [userId, excludeIds]
  )).rows;
  const blocks = await loadMoneyBlocks(rows.map((r) => r.customer_id), client);
  return rows
    .map(({ alternate_phone, whatsapp, ...r }) => ({ ...r, zaad_phones: customerZaadPhones({ phone: r.phone, alternate_phone, whatsapp }), money: blocks.get(r.customer_id) || emptyMoneyBlock() }))
    .filter((r) => r.money.customer_total_due.USD > EPSILON || r.money.customer_total_due.SLSH > EPSILON);
}

async function currentRatePublic(client = pool) {
  const rate = await getCurrentExchangeRate(client);
  return rate ? { rate: Number(rate.rate), effective_from: rate.effective_from } : null;
}

// ---------------------------------------------------------------------
// Per-collector rate limit on payment creation (online, replay, ZAAD push).
// In-process sliding window (this server runs as one process — the ZAAD
// in-flight guard relies on the same), counted per authenticated user id,
// AFTER input validation and AFTER the idempotency lookup (an exact replay
// of an already recorded action costs nothing). Configurable with
// COLLECTOR_PAYMENT_RATE_PER_HOUR (default 60).
// ---------------------------------------------------------------------
const RATE_WINDOW_MS = 60 * 60 * 1000;
const rateWindows = new Map();
function ratePerHour() {
  const n = parseInt(process.env.COLLECTOR_PAYMENT_RATE_PER_HOUR, 10);
  return Number.isInteger(n) && n > 0 ? n : 60;
}
function consumePaymentAttempt(userId, now = Date.now()) {
  const key = String(userId);
  const recent = (rateWindows.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= ratePerHour()) {
    rateWindows.set(key, recent);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((recent[0] + RATE_WINDOW_MS - now) / 1000)) };
  }
  recent.push(now);
  rateWindows.set(key, recent);
  return { ok: true };
}

// ---------------------------------------------------------------------
// Input validation (online body and replay action share it).
// ---------------------------------------------------------------------
function parsePositiveInt(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw);
  if (!/^\d+$/.test(s)) return NaN;
  const n = parseInt(s, 10);
  return n > 0 && n <= 2147483647 ? n : NaN;
}

// Returns { error } or { value: { invoiceId, debtId, amt, cur, method, ref, uuid, capturedAt } }.
function validatePaymentInput(body, { requireUuid = true } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const invoiceId = parsePositiveInt(b.invoice_id);
  const debtId = parsePositiveInt(b.debt_id);
  if (Number.isNaN(invoiceId) || Number.isNaN(debtId)) return { error: 'invoice_id / debt_id must be positive integers.' };
  if ((invoiceId === null) === (debtId === null)) return { error: 'Give exactly one of invoice_id or debt_id.' };
  const amt = typeof b.amount === 'number' ? b.amount : (typeof b.amount === 'string' && /^\d+(\.\d+)?$/.test(b.amount.trim()) ? Number(b.amount.trim()) : NaN);
  if (!Number.isFinite(amt) || amt <= 0 || amt > MAX_AMOUNT) return { error: 'amount must be a positive number.' };
  const cur = String(b.currency || '').toUpperCase();
  if (!['USD', 'SLSH'].includes(cur)) return { error: 'currency must be USD or SLSH.' };
  const precision = amountPrecisionError(amt, cur);
  if (precision) return { error: precision };
  if (!COLLECTOR_METHODS.includes(b.method)) return { error: `method must be one of: ${COLLECTOR_METHODS.join(', ')}.` };
  const ref = b.reference_code === undefined || b.reference_code === null ? '' : String(b.reference_code).trim();
  if (ref && !REFERENCE_RE.test(ref)) return { error: 'reference_code can be at most 50 letters, digits or . _ - / # : characters.' };
  if (b.method === 'zaad' && !ref) return { error: 'reference_code (the ZAAD transaction code) is required for a ZAAD payment.' };
  if (b.method === 'edahab' && !ref) return { error: 'reference_code (the eDahab transaction code) is required for an eDahab payment.' };
  const uuid = typeof b.action_uuid === 'string' ? b.action_uuid.trim().toLowerCase() : '';
  if ((requireUuid || uuid) && !UUID_RE.test(uuid)) return { error: 'action_uuid must be a valid UUID.' };
  // Device time the payment was taken: informational only. A phone with a
  // wrong clock must never lose a real money record, so an unparsable value
  // is dropped and a future one is clamped to now — never a rejection.
  let capturedAt = null;
  if (b.captured_at !== undefined && b.captured_at !== null && b.captured_at !== '') {
    const d = new Date(String(b.captured_at));
    if (!Number.isNaN(d.getTime())) capturedAt = d.getTime() > Date.now() ? new Date() : d;
  }
  return { value: { invoiceId, debtId, amt, cur, method: b.method, ref: ref || null, uuid: uuid || null, capturedAt } };
}

// ---------------------------------------------------------------------
// Receipt — one of HIS OWN collector payments only (null otherwise).
// ---------------------------------------------------------------------
async function buildReceipt(paymentId, userId, client = pool) {
  const tz = await getTimezone();
  const r = await client.query(
    `SELECT p.id, p.amount, p.currency, p.method, p.reference_code, p.status, p.created_at, p.client_captured_at,
            p.invoice_id, p.debt_id, p.collected_via_debt_id, p.amount_usd, p.reversed_at,
            to_char((p.created_at::timestamptz AT TIME ZONE $3), 'YYYY-MM-DD HH24:MI') AS local_time,
            i.invoice_number, COALESCE(i.currency, pd.currency) AS target_currency,
            c.id AS customer_id, c.name AS customer_name, c.business_name, c.customer_number,
            COALESCE(u.full_name, u.username) AS collector_name,
            (SELECT company_name FROM company_settings ORDER BY id LIMIT 1) AS company_name
     FROM payments p
     LEFT JOIN invoices i ON i.id = p.invoice_id
     LEFT JOIN debts pd ON pd.id = p.debt_id
     JOIN customers c ON c.id = COALESCE(i.customer_id, pd.customer_id)
     LEFT JOIN v2_users u ON u.id = p.cashier_id
     WHERE p.id = $1 AND p.cashier_id = $2 AND p.channel = $4`,
    [paymentId, userId, tz, COLLECTOR_CHANNEL]
  );
  const p = r.rows[0];
  if (!p) return null;
  let remaining = null;
  const debtId = p.debt_id ?? p.collected_via_debt_id;
  if (debtId !== null && debtId !== undefined) {
    const d = (await client.query(`SELECT d.currency, ${debtPayments.DEBT_REMAINING_SQL('d')} AS remaining FROM debts d WHERE d.id = $1`, [debtId])).rows[0];
    if (d) remaining = { amount: round2(d.remaining), currency: curOf(d.currency) };
  } else if (p.invoice_id !== null) {
    const bal = await getInvoiceBalance(p.invoice_id, client);
    if (bal) remaining = { amount: round2(bal.outstanding), currency: bal.currency };
  }
  return {
    payment_id: p.id,
    receipt_number: `R-${p.id}`,
    company_name: p.company_name || null,
    customer: { id: p.customer_id, name: p.business_name || p.customer_name, customer_number: p.customer_number },
    target: p.debt_id !== null
      ? { type: 'debt', debt_id: p.debt_id, invoice_id: null, invoice_number: null }
      : { type: p.collected_via_debt_id !== null ? 'debt' : 'invoice', debt_id: p.collected_via_debt_id, invoice_id: p.invoice_id, invoice_number: p.invoice_number },
    amount: Number(p.amount), currency: p.currency, method: p.method, reference_code: p.reference_code,
    status: p.status, recorded_at: p.created_at, local_time: p.local_time, timezone: tz,
    captured_at: p.client_captured_at, collector_name: p.collector_name, remaining,
  };
}

async function findByActionUuid(client, userId, uuid) {
  if (!uuid) return null;
  const r = await client.query(
    `SELECT id, invoice_id, debt_id, collected_via_debt_id, amount, currency, method, reference_code
     FROM payments WHERE cashier_id = $1 AND client_action_uuid = $2`,
    [userId, uuid]
  );
  return r.rows[0] || null;
}

const reject = (status, code, message, extra = {}) => ({ kind: 'rejected', status, code, message, ...extra });
const NOT_YOURS_MSG = 'This customer is not on your list or in your Sub Zones.';

// The same action uuid must carry the very same payment: target, amount,
// currency, method and reference. Anything else is a different payment.
function sameAction(prior, input) {
  const sameTarget = input.invoiceId !== null
    ? prior.invoice_id === input.invoiceId
    : (prior.debt_id === input.debtId || prior.collected_via_debt_id === input.debtId);
  return sameTarget
    && Math.abs(Number(prior.amount) - input.amt) < 1e-9
    && prior.currency === input.cur
    && prior.method === input.method
    && (prior.reference_code || null) === (input.ref || null);
}

async function priorOutcome(prior, input, user) {
  if (!sameAction(prior, input)) return reject(409, 'IDEMPOTENCY_MISMATCH', 'This action id was already used for a different payment.');
  return { kind: 'already_applied', receipt: await buildReceipt(prior.id, user.id) };
}

// ---------------------------------------------------------------------
// Unapplied field collections (offline money the server could not apply).
// ---------------------------------------------------------------------
async function findUnapplied(client, userId, uuid) {
  if (!uuid) return null;
  return (await client.query(
    'SELECT * FROM field_collections_unapplied WHERE collector_user_id = $1 AND action_uuid = $2', [userId, uuid])).rows[0] || null;
}

const unappliedAck = (row) => ({ id: row.id, status: row.status });
const unappliedOutcome = (row) => reject(409, row.reject_code, row.reject_message || 'Not recorded.', { unapplied: unappliedAck(row) });

// Cashiers / Group leaders of the customer's Sub Zone (or, when the customer
// is unknown, of the collector's Sub Zones) + active admins.
async function unappliedRecipients(customerId, collectorUserId) {
  const r = await pool.query(
    `SELECT DISTINCT u.id FROM v2_users u
     WHERE u.is_active = TRUE AND (u.role = 'admin' OR u.id IN (
       SELECT r.cashier_user_id FROM routes r
        WHERE r.cashier_user_id IS NOT NULL AND (r.id = (SELECT route_id FROM customers WHERE id = $1) OR ($1::int IS NULL AND r.collector_user_id = $2))
       UNION
       SELECT g.leader_user_id FROM groups g
        WHERE g.leader_user_id IS NOT NULL AND (g.id = (SELECT group_id FROM customers WHERE id = $1)
              OR ($1::int IS NULL AND g.id IN (SELECT group_id FROM routes WHERE collector_user_id = $2)))))
     ORDER BY u.id`,
    [customerId, collectorUserId]
  );
  return r.rows.map((x) => x.id);
}

// Store one terminal replay rejection (idempotent per collector + uuid),
// audit it and notify the people who must resolve it — only on first insert.
// fields: { invoiceId, debtId, amt, cur, method, ref, uuid, capturedAt }.
async function storeUnapplied(user, f, code, message) {
  const existing = await findUnapplied(pool, user.id, f.uuid);
  if (existing) return existing;
  let customerId = null;
  if (Number.isInteger(f.invoiceId)) customerId = (await pool.query('SELECT customer_id FROM invoices WHERE id = $1', [f.invoiceId])).rows[0]?.customer_id ?? null;
  else if (Number.isInteger(f.debtId)) customerId = (await pool.query('SELECT customer_id FROM debts WHERE id = $1', [f.debtId])).rows[0]?.customer_id ?? null;
  const ins = await pool.query(
    `INSERT INTO field_collections_unapplied
       (collector_user_id, action_uuid, customer_id, invoice_id, debt_id, amount, currency, method, reference_code, captured_at, reject_code, reject_message)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (collector_user_id, action_uuid) DO NOTHING RETURNING *`,
    [user.id, f.uuid, customerId, f.invoiceId, f.debtId, f.amt, f.cur, f.method, f.ref, f.capturedAt, String(code).slice(0, 40), message ? String(message).slice(0, 500) : null]
  );
  if (!ins.rows.length) return findUnapplied(pool, user.id, f.uuid);
  const row = ins.rows[0];
  const fail = (e) => logger.error('collector_unapplied_side_effect_failed', { id: row.id, message: e && e.message });
  await logAudit({
    actorId: user.id, actorUsername: user.username, action: 'collector.payment_unapplied', entityType: 'field_collection_unapplied', entityId: row.id,
    before: null, after: { ...row },
  }).catch(fail);
  try {
    const cust = customerId ? (await pool.query('SELECT name, business_name, customer_number FROM customers WHERE id = $1', [customerId])).rows[0] : null;
    const who = cust ? `${cust.business_name || cust.name} (${cust.customer_number})` : 'an unknown customer';
    const amt = zaadAttempts.fmtAmt(f.amt, f.cur);
    for (const id of await unappliedRecipients(customerId, user.id)) {
      await createStaffNotification({
        recipientId: id, eventType: 'collector.unapplied_payment', entityType: 'field_collection_unapplied', entityId: row.id,
        title: `Field payment not applied — ${user.username}`,
        body: `Collector ${user.username} took ${amt} (${f.method}) from ${who} offline, but it could not be recorded (${code}). He still holds this money: resolve it in Cashout → Collectors holding cash (applied manually, or returned to the customer).`,
      }).catch((e) => logNotificationFailure('collector_unapplied', e));
    }
  } catch (e) {
    fail(e);
  }
  return row;
}

// Lenient parse of a replayed payment that FAILED validation, so the money
// can still be kept as unapplied when its basics are readable. Null when not.
function parseForUnapplied(action) {
  const a = action && typeof action === 'object' ? action : {};
  const uuid = typeof a.action_uuid === 'string' ? a.action_uuid.trim().toLowerCase() : '';
  const amt = Number(a.amount);
  const cur = String(a.currency || '').toUpperCase();
  if (!UUID_RE.test(uuid) || !Number.isFinite(amt) || amt <= 0 || amt > MAX_AMOUNT || !['USD', 'SLSH'].includes(cur) || !COLLECTOR_METHODS.includes(a.method)) return null;
  const id = (x) => (/^\d{1,10}$/.test(String(x ?? '')) && Number(x) > 0 && Number(x) <= 2147483647 ? Number(x) : null);
  const d = a.captured_at ? new Date(String(a.captured_at)) : null;
  const ref = a.reference_code ? String(a.reference_code).trim().slice(0, 50) : null;
  return { uuid, amt, cur, method: a.method, ref: ref || null, invoiceId: id(a.invoice_id), debtId: id(a.debt_id), capturedAt: d && !Number.isNaN(d.getTime()) && d.getTime() <= Date.now() ? d : null };
}

async function auditRejection(user, input, outcome, source) {
  await logAudit({
    actorId: user.id ?? null, actorUsername: user.username, action: 'collector.payment_rejected',
    entityType: input.invoiceId !== null ? 'invoice' : 'debt', entityId: input.invoiceId ?? input.debtId,
    before: null,
    after: { action_uuid: input.uuid, source, code: outcome.code, reason: outcome.message, amount: input.amt, currency: input.cur, method: input.method },
  }).catch((e) => logger.error('collector_payment_reject_audit_failed', { message: e && e.message }));
}

// ---------------------------------------------------------------------
// Record ONE collector payment (cash / eDahab / ZAAD manual). Returns
//   { kind: 'ok', receipt } | { kind: 'already_applied', receipt }
//   | { kind: 'rejected', status, code, message }
//   | { kind: 'rate_limited', retryAfterSec }
// Throws only on a technical failure (nothing was recorded).
// source: 'online' | 'replay' (audit context).
// ---------------------------------------------------------------------
async function recordCollectorPayment({ user, employeeId, input, source }) {
  const prior = await findByActionUuid(pool, user.id, input.uuid);
  if (prior) return priorOutcome(prior, input, user);
  if (source === 'replay') {
    const held = await findUnapplied(pool, user.id, input.uuid);
    if (held) return unappliedOutcome(held);
  }

  const rate = consumePaymentAttempt(user.id);
  if (!rate.ok) return { kind: 'rate_limited', retryAfterSec: rate.retryAfterSec };

  const outcome = await recordInTransaction({ user, employeeId, input, source });
  if (outcome.kind === 'rejected' && !outcome.retryable) {
    await auditRejection(user, input, outcome, source);
    // A terminal rejection of money taken OFFLINE: the collector holds that
    // money — keep it server side (never let it vanish with the queue entry).
    if (source === 'replay' && outcome.code !== 'IDEMPOTENCY_MISMATCH') {
      const row = await storeUnapplied(user, input, outcome.code, outcome.message);
      return { ...outcome, unapplied: unappliedAck(row) };
    }
  }
  return outcome;
}

async function recordInTransaction({ user, employeeId, input, source }) {
  const { tz, today } = await companyToday();
  const collector = isCollector(user);
  const capturedDay = source === 'replay' ? replayCaptureDay(input.capturedAt, tz) : null;
  // Ids cannot be enumerated: for a collector a missing invoice / debt and a
  // customer who is not his get the SAME answer.
  const missing = (what) => (collector ? reject(403, 'NOT_YOUR_CUSTOMER', NOT_YOURS_MSG) : reject(404, 'NOT_FOUND', `${what} not found.`));
  // Unlocked peek at a debt target, only to pick the lock order: an
  // invoice-linked (auto) debt is collected through its invoice, so the
  // INVOICE row is locked first (the order every payment route uses).
  let peekDebt = null;
  if (input.debtId !== null) {
    peekDebt = (await pool.query('SELECT id, invoice_id, source FROM debts WHERE id = $1', [input.debtId])).rows[0];
    if (!peekDebt) return missing('Debt');
  }

  const client = await pool.connect();
  let recorded;
  let customerId;
  let kind;
  try {
    await client.query('BEGIN');
    let invoiceRow = null;
    let debtRow = null;
    if (input.invoiceId !== null || peekDebt.invoice_id !== null) {
      const invId = input.invoiceId !== null ? input.invoiceId : peekDebt.invoice_id;
      invoiceRow = (await client.query('SELECT id, customer_id, status FROM invoices WHERE id = $1 FOR UPDATE', [invId])).rows[0];
      if (!invoiceRow) { await client.query('ROLLBACK'); return missing('Invoice'); }
      if (peekDebt) debtRow = (await client.query('SELECT * FROM debts WHERE id = $1', [peekDebt.id])).rows[0];
      customerId = invoiceRow.customer_id;
    } else {
      debtRow = (await client.query('SELECT * FROM debts WHERE id = $1 FOR UPDATE', [input.debtId])).rows[0];
      if (!debtRow) { await client.query('ROLLBACK'); return missing('Debt'); }
      customerId = debtRow.customer_id;
    }

    // Idempotency re-check UNDER the lock: a concurrent replay of the same
    // action that committed while this one waited is answered with its
    // original result, never a second payment.
    const again = await findByActionUuid(client, user.id, input.uuid);
    if (again) { await client.query('ROLLBACK'); return priorOutcome(again, input, user); }

    if (collector) {
      const owns = await collectorOwnsCustomer(client, { userId: user.id, employeeId, customerId, today, capturedDay });
      if (!owns) {
        await client.query('ROLLBACK');
        return reject(403, 'NOT_YOUR_CUSTOMER', NOT_YOURS_MSG);
      }
    }

    // A ZAAD push on this invoice is in flight, or its outcome is still
    // unknown: never record other money on it meanwhile (the same block as
    // the staff ZAAD flow). Retryable — an offline payment is sent again later.
    if (invoiceRow) {
      const zs = (await zaadAttempts.zaadStateFor([invoiceRow.id])).get(invoiceRow.id);
      if (zaadAttempts.ZAAD_INFLIGHT.has(invoiceRow.id) || (zs && zs.in_progress)) {
        await client.query('ROLLBACK');
        return reject(409, 'ZAAD_IN_PROGRESS', 'A ZAAD request for this invoice is in progress. Try again when it has finished.', { retryable: true });
      }
      if (zs && zs.blocked_until) {
        await client.query('ROLLBACK');
        return reject(409, 'PAYMENT_UNCONFIRMED', 'A recent ZAAD payment on this invoice could not be confirmed. An admin must check the merchant account first.', { retryable: true });
      }
    }

    const referenceCode = input.ref;
    if (debtRow === null) {
      if (invoiceRow.status === 'voided') { await client.query('ROLLBACK'); return reject(409, 'INVOICE_VOIDED', 'This invoice is voided — nothing can be collected on it.'); }
      if (invoiceRow.status === 'paid') { await client.query('ROLLBACK'); return reject(409, 'ALREADY_PAID', 'This invoice is already paid.'); }
      kind = 'invoice';
      recorded = await paymentsRouter.recordPaymentCore(client, user, {
        invoiceId: invoiceRow.id, amt: input.amt, cur: input.cur, method: input.method, referenceCode, channel: COLLECTOR_CHANNEL,
      });
    } else if (debtRow.invoice_id !== null) {
      if (debtRow.source !== 'auto_invoice') { await client.query('ROLLBACK'); return reject(409, 'MANUAL_INVOICE_DEBT', 'This debt is settled through its invoice in Billing — it cannot be collected in the field.'); }
      if (invoiceRow.status === 'voided') { await client.query('ROLLBACK'); return reject(409, 'INVOICE_VOIDED', 'This invoice is voided — nothing can be collected on it.'); }
      const bad = debtPayments.checkAutoDebtForCollection(debtRow, invoiceRow.id);
      if (bad) { await client.query('ROLLBACK'); return reject(bad.status, bad.code, bad.message); }
      kind = 'auto_debt';
      recorded = await paymentsRouter.recordPaymentCore(client, user, {
        invoiceId: invoiceRow.id, amt: input.amt, cur: input.cur, method: input.method, referenceCode, channel: COLLECTOR_CHANNEL,
        collectDebt: true, viaDebtId: debtRow.id,
      });
    } else {
      kind = 'standalone_debt';
      recorded = await debtPayments.recordDebtPaymentCore(client, user, {
        debtId: debtRow.id, amt: input.amt, cur: input.cur, method: input.method, referenceCode, zoneId: null, channel: COLLECTOR_CHANNEL,
      });
    }
    await client.query(
      'UPDATE payments SET client_action_uuid = $1, client_captured_at = $2 WHERE id = $3',
      [input.uuid, input.capturedAt, recorded.payment.id]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof PaymentError || err instanceof paymentsRouter.PaymentError) {
      const code = err.code === 'CONFLICT' && /voided/i.test(err.message) ? 'INVOICE_VOIDED' : err.code;
      return reject(err.status, code, err.message);
    }
    if (err && err.code === '23505') {
      if (err.constraint === 'uq_payments_client_action') {
        const p = await findByActionUuid(pool, user.id, input.uuid);
        if (p) return priorOutcome(p, input, user);
      }
      return reject(409, 'DUPLICATE_REFERENCE', `A ${input.method === 'edahab' ? 'eDahab' : 'ZAAD'} payment with this transaction code is already recorded.`);
    }
    throw err;
  } finally {
    client.release();
  }

  // Post-commit side effects: never turn a recorded payment into an error.
  const payment = recorded.payment;
  const auditFail = (e) => logger.error('collector_payment_audit_failed', { payment_id: payment.id, message: e && e.message });
  if (kind !== 'standalone_debt') await debtSuspension.afterPayment(customerId).catch(auditFail);
  await logAudit({ actorId: user.id, actorUsername: user.username, action: 'payment.create', entityType: 'payment', entityId: payment.id, before: null, after: { ...payment, client_action_uuid: input.uuid } }).catch(auditFail);
  await logAudit({
    actorId: user.id, actorUsername: user.username, action: 'collector.payment_recorded', entityType: 'payment', entityId: payment.id, before: null,
    after: { payment_id: payment.id, action_uuid: input.uuid, source, target: kind, customer_id: customerId, invoice_id: payment.invoice_id, debt_id: payment.debt_id ?? payment.collected_via_debt_id ?? null, amount: input.amt, currency: input.cur, method: input.method, captured_at: input.capturedAt },
  }).catch(auditFail);
  if (kind === 'standalone_debt' && recorded.debt.status === 'paid') {
    await logAudit({ actorId: user.id, actorUsername: user.username, action: 'debt.settle', entityType: 'debt', entityId: recorded.debt.id, before: recorded.debtBefore, after: { ...recorded.debt, settled_by_payment_id: payment.id } }).catch(auditFail);
  }
  if (recorded.conversion) await paymentsRouter.auditConversion(user, payment, recorded.conversion).catch(auditFail);
  return { kind: 'ok', receipt: await buildReceipt(payment.id, user.id) };
}

// ---------------------------------------------------------------------
// My collections (one company-local day) + what is still to hand over.
// ---------------------------------------------------------------------
async function myCollections(userId, date) {
  const tz = await getTimezone();
  const day = date || localParts(new Date(), tz).date;
  const lm = paymentsRouter.localMidnight;
  const params = [tz, userId, day, COLLECTOR_CHANNEL];
  const where = `p.cashier_id = $2 AND p.channel = $4 AND p.created_at >= ${lm('$3')} AND p.created_at < ${lm('$3::date + 1')}`;
  const rows = (await pool.query(
    `SELECT p.id, p.amount, p.currency, p.method, p.reference_code, p.status, p.created_at, p.client_captured_at,
            p.invoice_id, p.debt_id, p.collected_via_debt_id,
            to_char((p.created_at::timestamptz AT TIME ZONE $1), 'HH24:MI') AS local_time,
            mr_i.invoice_number, mr_c.id AS customer_id, COALESCE(mr_c.business_name, mr_c.name) AS customer_name, mr_c.customer_number
     ${moneyReceived.PAYMENT_CUSTOMER_FROM('p')}
     WHERE ${where}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ${COLLECTIONS_LIMIT}`,
    params
  )).rows;
  const grouped = (await pool.query(
    `${moneyReceived.GROUPED_SELECT('p')} FROM payments p WHERE ${where} ${moneyReceived.GROUPED_BY}`, params)).rows;
  const totals = moneyReceived.foldPaymentRows(grouped);
  return {
    date: day,
    timezone: tz,
    payments: rows.map((r) => ({
      id: r.id, receipt_number: `R-${r.id}`,
      customer: { id: r.customer_id, name: r.customer_name, customer_number: r.customer_number },
      target: r.debt_id !== null
        ? { type: 'debt', debt_id: r.debt_id, invoice_id: null, invoice_number: null }
        : { type: r.collected_via_debt_id !== null ? 'debt' : 'invoice', debt_id: r.collected_via_debt_id, invoice_id: r.invoice_id, invoice_number: r.invoice_number },
      amount: Number(r.amount), currency: r.currency, method: r.method, reference_code: r.reference_code,
      status: r.status, recorded_at: r.created_at, local_time: r.local_time, captured_at: r.client_captured_at,
      sync_state: r.client_captured_at ? 'synced_offline' : 'online',
    })),
    totals: summarise(totals),
    to_hand_over: await toHandOver(userId),
  };
}

function summarise(t) {
  const b = t.by_bucket;
  return {
    count: t.count,
    by_currency: { USD: round2(t.by_currency.USD), SLSH: round2(t.by_currency.SLSH) },
    by_method: {
      USD: { cash: round2(b.USD.cash), zaad: round2(b.USD.zaad), edahab: round2(b.USD.edahab) },
      SLSH: { cash: round2(b.SLSH.cash), zaad: round2(b.SLSH.zaad), edahab: round2(b.SLSH.edahab) },
    },
    reversed_count: t.reversed_count,
  };
}

// Money received that this user recorded and that no live cashout covers —
// the same COVERED_SQL rule as the cashout "Not yet cashed out" panel and
// "Collectors holding cash". Phase 2: once a level-1 handover (pending or
// approved) covers a payment it leaves this figure; a rejected / voided one
// gives it back. Cash vs electronic (ZAAD / eDahab: in the merchant
// account, confirmed against the statement at the handover).
async function toHandOver(userId) {
  const grouped = (await pool.query(
    `${moneyReceived.GROUPED_SELECT('p')} FROM payments p
     WHERE p.cashier_id = $1 AND ${moneyReceived.RECEIVED_SQL('p')} AND NOT ${COVERED_SQL('p')}
     ${moneyReceived.GROUPED_BY}`,
    [userId]
  )).rows;
  const s = summarise(moneyReceived.foldPaymentRows(grouped));
  const unv = (await pool.query(
    `SELECT COUNT(*)::int AS n,
            COALESCE(SUM(p.amount) FILTER (WHERE p.currency = 'USD'), 0) AS usd,
            COALESCE(SUM(p.amount) FILTER (WHERE p.currency = 'SLSH'), 0) AS slsh
     FROM payments p
     WHERE p.cashier_id = $1 AND ${moneyReceived.RECEIVED_SQL('p')} AND ${FIELD_UNVERIFIED_SQL('p')} AND NOT ${COVERED_SQL('p')}`,
    [userId]
  )).rows[0];
  const ua = (await pool.query(
    `SELECT COUNT(*)::int AS n,
            COALESCE(SUM(amount) FILTER (WHERE currency = 'USD'), 0) AS usd,
            COALESCE(SUM(amount) FILTER (WHERE currency = 'SLSH'), 0) AS slsh
     FROM field_collections_unapplied f WHERE f.collector_user_id = $1 AND f.status = 'open' AND NOT ${UNAPPLIED_COVERED_SQL('f')}`,
    [userId]
  )).rows[0];
  const ho = (await pool.query(
    `SELECT COUNT(*) FILTER (WHERE ack_status = 'pending')::int AS awaiting, COUNT(*)::int AS pending
     FROM cashouts WHERE level = 1 AND cashier_id = $1 AND status = 'pending'`, [userId])).rows[0];
  return {
    // Manually recorded eDahab / ZAAD (transaction code typed in): counted in
    // `electronic`, and listed here until a cashout confirms it against the
    // merchant statement (phase 2 cashout 1).
    electronic_unconfirmed: { count: unv.n, USD: round2(unv.usd), SLSH: round2(unv.slsh) },
    // Offline money the server could not apply — still held, not in the
    // totals above (it is not a recorded payment).
    unapplied: { count: ua.n, by_currency: { USD: round2(ua.usd), SLSH: round2(ua.slsh) } },
    count: s.count,
    by_currency: s.by_currency,
    cash: { USD: s.by_method.USD.cash, SLSH: s.by_method.SLSH.cash },
    electronic: {
      USD: round2(s.by_method.USD.zaad + s.by_method.USD.edahab),
      SLSH: round2(s.by_method.SLSH.zaad + s.by_method.SLSH.edahab),
    },
    by_method: s.by_method,
    // Level-1 handovers still pending (awaiting = waiting for HIS answer).
    handovers: { pending: ho.pending, awaiting_ack: ho.awaiting },
  };
}

module.exports = {
  COLLECTOR_CHANNEL, COLLECTOR_METHODS, UUID_RE, REPLAY_WINDOW_HOURS, MANUAL_BATCH_DAYS,
  isCollector, companyToday, resolveEmployeeIdForUser, collectorOwnsCustomer, customerZaadPhones, phoneBelongsToCustomer,
  findUnapplied, storeUnapplied, parseForUnapplied, unappliedAck,
  emptyMoneyBlock, loadMoneyBlocks, loadDueSubZoneCustomers, currentRatePublic,
  consumePaymentAttempt, ratePerHour, validatePaymentInput,
  recordCollectorPayment, buildReceipt, myCollections, toHandOver,
};
