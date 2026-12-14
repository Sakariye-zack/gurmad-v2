// Collector money chain, phase 2 — the collector's side of a level-1
// handover (cashout level 1): list, acknowledge, dispute. Called from
// routes/collectorMoney.js (collector role only). Zero trust: the caller is
// always the authenticated collector, and only the SUBJECT of a handover
// (cashouts.cashier_id) can see or act on it — any other id is 404.
//
// Acknowledge (maker-checker = the cashier counted, the collector confirms;
// they must be distinct users): the collector confirms the counted totals
// he was shown (they must still match — AMOUNTS_CHANGED otherwise). The
// system then AUTO-APPROVES the handover when it is balanced (within the
// tolerance, not escalated to an admin) and its statement gate is satisfied
// (manual eDahab / ZAAD backed by a merchant statement); otherwise it stays
// pending for the normal approvers (gudoomiye / admin), whose rules are
// unchanged. Dispute: stays pending, ack_status 'disputed', gudoomiye of the
// district + admins + the receiving cashier are notified; only gudoomiye /
// admin resolve it (approve with a reason / reject / void).
// Races: every state change takes the subject's advisory lock and then the
// row lock (the same order as create / approve / void), so a double
// acknowledgement, acknowledge-vs-void and acknowledge-vs-approve serialise
// and the loser sees the new state (409).
const { pool } = require('../db');
const { createStaffNotification, logNotificationFailure, bilingual } = require('./staffNotifications');
const { CURRENCY_EPS, hasOverlappingCashout, needsStatement } = require('./cashoutCalculations');
const logger = require('./logger');

const NOTE_MIN = 5;
const NOTE_MAX = 500;
const HISTORY_LIMIT = 20;

const fail = (status, code, message) => ({ ok: false, status, error: { code, message } });

// Audit row written on the SAME connection / transaction as the state change
// it describes: the change and its audit commit or roll back together.
async function auditTx(client, { actorId, actorUsername, action, entityId, before, after }) {
  await client.query(
    `INSERT INTO v2_audit_log (actor_id, actor_username, action, entity_type, entity_id, before_data, after_data)
     VALUES ($1, $2, $3, 'cashout', $4, $5, $6)`,
    [actorId, actorUsername, action, entityId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]);
}

async function lockHandover(client, id, userId) {
  const peek = (await client.query('SELECT cashier_id, level FROM cashouts WHERE id = $1', [id])).rows[0];
  // Never reveal another person's handover: missing, level 2 and "not his"
  // all look the same.
  if (!peek || Number(peek.level) !== 1 || Number(peek.cashier_id) !== Number(userId)) return null;
  await client.query('SELECT pg_advisory_xact_lock($1)', [peek.cashier_id]);
  return (await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id])).rows[0] || null;
}

// Only what the collector needs to read the counted amounts.
function shapeForCollector(row) {
  const b = row.breakdown || {};
  const lines = {};
  for (const cur of ['USD', 'SLSH']) {
    lines[cur] = {};
    for (const m of ['cash', 'zaad', 'edahab']) {
      const l = b.currencies && b.currencies[cur] && b.currencies[cur][m];
      lines[cur][m] = l ? { expected: Number(l.expected || 0), counted: Number(l.actual || 0), diff: Number(l.diff || 0) } : { expected: 0, counted: 0, diff: 0 };
    }
  }
  const totals = {};
  for (const cur of ['USD', 'SLSH']) {
    const t = b.totals && b.totals[cur];
    totals[cur] = { expected: Number((t && t.expected) || 0), counted: Number((t && t.actual) || 0), diff: Number((t && t.diff) || 0) };
  }
  const unapplied = b.unapplied && Array.isArray(b.unapplied.items) ? b.unapplied.items.map((i) => ({ id: i.id, amount: i.amount, currency: i.currency, customer_name: i.customer_name })) : [];
  return {
    id: row.id, cashout_number: row.cashout_number, status: row.status, ack_status: row.ack_status,
    created_at: row.created_at, period_start: row.period_start, period_end: row.period_end,
    receiver_name: row.receiver_name || null, lines, totals, unapplied,
    shortage_usd: Number(row.shortage || 0), surplus_usd: Number(row.surplus || 0), variance_status: row.variance_status,
    acknowledged_at: row.acknowledged_at, disputed_at: row.disputed_at, dispute_note: row.dispute_note,
    approved_at: row.approved_at, auto_approved: row.auto_approved, rejection_reason: row.status === 'rejected' ? row.rejection_reason : null,
  };
}

async function listForCollector(userId, client = pool) {
  const rows = (await client.query(
    `SELECT co.*, COALESCE(ru.full_name, ru.username) AS receiver_name
     FROM cashouts co LEFT JOIN v2_users ru ON ru.id = co.receiver_user_id
     WHERE co.level = 1 AND co.cashier_id = $1
     ORDER BY (co.status = 'pending') DESC, co.created_at DESC, co.id DESC
     LIMIT ${HISTORY_LIMIT + 50}`, [userId])).rows;
  const pending = rows.filter((r) => r.status === 'pending').map(shapeForCollector);
  const history = rows.filter((r) => r.status !== 'pending').slice(0, HISTORY_LIMIT).map(shapeForCollector);
  return { pending, history };
}

// Exactly balanced: every currency's counted total equals its expected total
// within that currency's rounding (CURRENCY_EPS) — shortage AND surplus.
function isExactlyBalanced(row) {
  const b = row.breakdown;
  const t = b && b.totals;
  if (!t) return false;
  if (row.variance_status && row.variance_status !== 'balanced') return false;
  if (Math.abs(Number(b.gross_shortage_usd || 0)) > CURRENCY_EPS.USD) return false;
  for (const cur of ['USD', 'SLSH']) {
    if (Math.abs(Number((t[cur] && t[cur].diff) || 0)) > CURRENCY_EPS[cur]) return false;
    // Every method line must balance on its own: cash surplus can never
    // offset an electronic (or other method) shortfall.
    const lines = (b.currencies && b.currencies[cur]) || {};
    for (const m of Object.keys(lines)) {
      if (Math.abs(Number((lines[m] && lines[m].diff) || 0)) > CURRENCY_EPS[cur]) return false;
    }
  }
  return true;
}

// The totals the collector confirms must equal the stored counted totals.
function totalsMatch(body, row) {
  const t = body && body.totals;
  if (!t || typeof t !== 'object' || Array.isArray(t)) return { error: 'totals (the counted USD and SLSH totals you confirm) are required.' };
  for (const cur of ['USD', 'SLSH']) {
    const v = t[cur];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return { error: `totals.${cur} must be a non-negative number.` };
    const stored = Number((row.breakdown && row.breakdown.totals && row.breakdown.totals[cur] && row.breakdown.totals[cur].actual) || 0);
    if (Math.abs(stored - v) > CURRENCY_EPS[cur]) return { mismatch: true };
  }
  return { ok: true };
}

async function districtApprovers(zoneId, client = pool) {
  const r = await client.query(
    `SELECT u.id FROM v2_users u
     WHERE u.is_active = TRUE AND (u.role = 'admin' OR (u.role = 'gudoomiye' AND u.zone = (SELECT name FROM zones WHERE id = $1)))
     ORDER BY u.id`, [zoneId]);
  return r.rows.map((x) => x.id);
}

async function notifyAll(ids, payload) {
  for (const recipientId of [...new Set(ids.filter(Boolean))]) {
    try { await createStaffNotification({ recipientId, ...payload }); } catch (e) { logNotificationFailure(payload.eventType, e); }
  }
}

async function acknowledge(user, id, body) {
  const client = await pool.connect();
  let row;
  let updated;
  let autoReason = null;
  try {
    await client.query('BEGIN');
    row = await lockHandover(client, id, user.id);
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Handover not found.'); }
    if (row.status !== 'pending') { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', `This handover is already ${row.status}.`); }
    if (row.ack_status === 'acknowledged') { await client.query('ROLLBACK'); return fail(409, 'ALREADY_ACKNOWLEDGED', 'You already confirmed this handover.'); }
    if (row.ack_status === 'disputed') { await client.query('ROLLBACK'); return fail(409, 'DISPUTED', 'You disputed this handover — the district manager will resolve it.'); }
    // Maker-checker: the person who counted / received it never confirms it.
    if ([row.receiver_user_id, row.head_of_cashiers_id, row.created_by].map(Number).includes(Number(user.id))) {
      await client.query('ROLLBACK');
      return fail(403, 'MAKER_CHECKER', 'The person who counted a handover cannot also confirm it.');
    }
    const m = totalsMatch(body, row);
    if (m.error) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', m.error); }
    if (m.mismatch) { await client.query('ROLLBACK'); return fail(409, 'AMOUNTS_CHANGED', 'The amounts you confirmed are not the counted amounts — refresh and check again.'); }
    const detail = { totals: body.totals, confirmed_at: new Date().toISOString() };
    updated = (await client.query(
      `UPDATE cashouts SET ack_status = 'acknowledged', acknowledged_by = $2, acknowledged_at = NOW(), ack_detail = $3, updated_at = NOW()
       WHERE id = $1 RETURNING *`, [id, user.id, JSON.stringify(detail)])).rows[0];
    // Auto-approval gate. Level 1 is auto-approved ONLY when it is exactly
    // balanced (within currency rounding) — the tolerance is never used here,
    // so a cashier and a collector cannot farm it between themselves — and,
    // when manual eDahab / ZAAD is included, an independent merchant
    // statement exists (uploaded by neither the receiver, the preparer nor
    // the collector).
    if (row.needs_admin) autoReason = 'needs_admin';
    else if (!isExactlyBalanced(row)) autoReason = row.variance_status && row.variance_status !== 'balanced' ? `variance_${row.variance_status}` : 'variance_nonzero';
    else if (needsStatement(row)) {
      const st = await client.query(
        `SELECT 1 FROM cashout_attachments WHERE cashout_id = $1 AND kind = 'statement' AND voided_at IS NULL
           AND uploaded_by IS NOT NULL AND uploaded_by <> ALL($2::int[]) LIMIT 1`,
        [id, [row.receiver_user_id, row.created_by, row.head_of_cashiers_id, row.cashier_id].filter((x) => x != null)]);
      if (!st.rows.length) autoReason = 'statement_missing';
    }
    if (!autoReason && await hasOverlappingCashout(row.cashier_id, row.period_start, row.period_end, client, id)) autoReason = 'period_overlap';
    if (!autoReason) {
      updated = (await client.query(
        `UPDATE cashouts SET status = 'approved', approved_at = NOW(), approved_by = NULL, auto_approved = TRUE, rejection_reason = NULL, updated_at = NOW()
         WHERE id = $1 RETURNING *`, [id])).rows[0];
    }
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.acknowledged', entityId: id,
      before: { ack_status: row.ack_status, status: row.status }, after: { ack_status: 'acknowledged', totals: body.totals, cashout_number: row.cashout_number } });
    if (updated.status === 'approved') {
      await auditTx(client, { actorId: null, actorUsername: 'system', action: 'cashout.auto_approved_on_acknowledgement', entityId: id,
        before: { status: 'pending' }, after: { status: 'approved', counted_by: row.head_of_cashiers_id, receiver_user_id: row.receiver_user_id, acknowledged_by: user.id, cashout_number: row.cashout_number } });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const auto = updated.status === 'approved';
  await notifyAll([row.receiver_user_id], {
    eventType: auto ? 'cashout.handover_approved' : 'cashout.handover_acknowledged', entityType: 'cashout', entityId: id,
    title: auto
      ? bilingual(`Wareejinta ${row.cashout_number} waa la xaqiijiyay oo la ansixiyay`, `Handover ${row.cashout_number} confirmed and approved`)
      : bilingual(`Wareejinta ${row.cashout_number}: ${user.username} ayaa xaqiijiyay`, `Handover ${row.cashout_number} confirmed by ${user.username}`),
    body: auto
      ? bilingual(`${user.username} ayaa xaqiijiyay lacagaha la tiriyay; wareejinta toos ayaa loo ansixiyay.`, `${user.username} confirmed the counted amounts; the handover was approved automatically.`)
      : bilingual(`${user.username} ayaa xaqiijiyay lacagaha. Hadda waxay sugaysaa ansixin (${autoReason}).`, `${user.username} confirmed the counted amounts. It now waits for approval (${autoReason}).`),
  });
  if (!auto) {
    await notifyAll((await districtApprovers(row.zone_id)).filter((x) => x !== row.receiver_user_id), {
      eventType: 'cashout.handover_needs_approval', entityType: 'cashout', entityId: id,
      title: bilingual(`Wareejinta ${row.cashout_number} waxay u baahan tahay ansixin`, `Handover ${row.cashout_number} needs approval`),
      body: bilingual(`Ururiyaha ayaa xaqiijiyay wareejinta ${row.cashout_number}, laakiin toos looma ansixin karo (${autoReason}).`, `The collector confirmed handover ${row.cashout_number}, but it cannot be approved automatically (${autoReason}).`),
    });
  }
  return { ok: true, data: { ...shapeForCollector(updated), auto_approved: auto, pending_reason: auto ? null : autoReason } };
}

async function dispute(user, id, body) {
  const note = typeof body?.note === 'string' ? body.note.trim() : '';
  if (note.length < NOTE_MIN || note.length > NOTE_MAX) return fail(400, 'VALIDATION', `A note of ${NOTE_MIN}-${NOTE_MAX} characters is required (what is wrong with the counted amounts).`);
  const client = await pool.connect();
  let row;
  let updated;
  try {
    await client.query('BEGIN');
    row = await lockHandover(client, id, user.id);
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Handover not found.'); }
    if (row.status !== 'pending') { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', `This handover is already ${row.status}.`); }
    if (row.ack_status !== 'pending') {
      await client.query('ROLLBACK');
      return fail(409, row.ack_status === 'disputed' ? 'DISPUTED' : 'ALREADY_ACKNOWLEDGED', row.ack_status === 'disputed' ? 'You already disputed this handover.' : 'You already confirmed this handover.');
    }
    updated = (await client.query(
      `UPDATE cashouts SET ack_status = 'disputed', dispute_note = $2, disputed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`, [id, note])).rows[0];
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.disputed', entityId: id,
      before: { ack_status: 'pending' }, after: { ack_status: 'disputed', reason: note, cashout_number: row.cashout_number } });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([row.receiver_user_id, ...(await districtApprovers(row.zone_id))], {
    eventType: 'cashout.handover_disputed', entityType: 'cashout', entityId: id,
    title: bilingual(`Wareejinta ${row.cashout_number}: ${user.username} ayaa diiday`, `Handover ${row.cashout_number} disputed by ${user.username}`),
    body: bilingual(`Ururiyaha ayaa diiday lacagaha la tiriyay: "${note.slice(0, 200)}". Maareeyaha degmada ama admin ayaa xallinaya.`, `The collector disputed the counted amounts: "${note.slice(0, 200)}". The district manager or an admin must resolve it (approve with a reason, reject or void).`),
  });
  return { ok: true, data: shapeForCollector(updated) };
}

// The collector takes his dispute back (he was mistaken): ack_status goes
// back to 'pending' so he can confirm. Only while the handover is still
// pending and disputed; the receiving cashier is told, audited atomically.
async function withdrawDispute(user, id) {
  const client = await pool.connect();
  let row;
  let updated;
  try {
    await client.query('BEGIN');
    row = await lockHandover(client, id, user.id);
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Handover not found.'); }
    if (row.status !== 'pending') { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', `This handover is already ${row.status}.`); }
    if (row.ack_status !== 'disputed') { await client.query('ROLLBACK'); return fail(409, 'NOT_DISPUTED', 'This handover is not disputed.'); }
    updated = (await client.query(
      `UPDATE cashouts SET ack_status = 'pending', dispute_note = NULL, disputed_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`, [id])).rows[0];
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.dispute_withdrawn', entityId: id,
      before: { ack_status: 'disputed', dispute_note: row.dispute_note }, after: { ack_status: 'pending', cashout_number: row.cashout_number } });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([row.receiver_user_id], {
    eventType: 'cashout.handover_dispute_withdrawn', entityType: 'cashout', entityId: id,
    title: bilingual(`Wareejinta ${row.cashout_number}: ${user.username} wuu ka noqday diidmada`, `Handover ${row.cashout_number}: ${user.username} withdrew the dispute`),
    body: bilingual('Ururiyaha ayaa ka noqday diidmada; wuxuu hadda xaqiijin karaa.', 'The collector withdrew the dispute and can now confirm the counted amounts.'),
  });
  return { ok: true, data: shapeForCollector(updated) };
}


// Re-checks a collector-acknowledged level-1 handover after a merchant
// statement was attached: when nothing blocks any more it completes. Runs in
// the caller's transaction (row locked and fresh). Returns { row, completed }.
async function completeIfReadyLevel1(client, row) {
  if (row.status !== 'pending' || row.ack_status !== 'acknowledged' || row.needs_admin || !isExactlyBalanced(row)) return { row, completed: false };
  if (needsStatement(row)) {
    const st = await client.query(
      `SELECT 1 FROM cashout_attachments WHERE cashout_id = $1 AND kind = 'statement' AND voided_at IS NULL
         AND uploaded_by IS NOT NULL AND uploaded_by <> ALL($2::int[]) LIMIT 1`,
      [row.id, [row.receiver_user_id, row.created_by, row.head_of_cashiers_id, row.cashier_id].filter((x) => x != null)]);
    if (!st.rows.length) return { row, completed: false };
  }
  if (await hasOverlappingCashout(row.cashier_id, row.period_start, row.period_end, client, row.id)) return { row, completed: false };
  const updated = (await client.query(
    `UPDATE cashouts SET status = 'approved', approved_at = NOW(), approved_by = NULL, auto_approved = TRUE, rejection_reason = NULL, updated_at = NOW()
     WHERE id = $1 RETURNING *`, [row.id])).rows[0];
  await auditTx(client, { actorId: null, actorUsername: 'system', action: 'cashout.auto_approved_on_acknowledgement', entityId: row.id,
    before: { status: 'pending' }, after: { status: 'approved', counted_by: row.head_of_cashiers_id, receiver_user_id: row.receiver_user_id, acknowledged_by: row.acknowledged_by, cashout_number: row.cashout_number, trigger: 'statement_uploaded' } });
  return { row: updated, completed: true };
}

module.exports = { completeIfReadyLevel1, auditTx, isExactlyBalanced, totalsMatch, districtApprovers, listForCollector, acknowledge, dispute, withdrawDispute, shapeForCollector, NOTE_MIN, NOTE_MAX };
