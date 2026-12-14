// Collector money chain, phase 3 — cashout LEVEL 2 (cashier -> Head of
// Finance) with handover-in expected and DUAL finance confirmation.
//
// Roles (owner decision): head_of_cashiers = Head of Finance. A dual-control
// level-2 cashout (cashouts.dual_control = TRUE) has four distinct actors:
//   subject  = the cashier who hands the money over (cashouts.cashier_id);
//   creator  = the first finance officer who counts it (created_by =
//              head_of_cashiers_id; head_of_cashiers or admin);
//   second   = a DIFFERENT active head_of_cashiers / admin who confirms the
//              receipt (second_confirmer_id; never the creator or subject —
//              enforced here AND by a CHECK constraint);
//   approver = admin / gudoomiye (unchanged maker-checker: never the
//              creator, the subject or the preparer).
// It is final ('approved') only after the cashier acknowledged what he
// handed over (or an approver overrode that with a reason) AND the second
// finance officer confirmed (or an admin overrode that with a reason,
// audited cashout.dual_override). When both confirmations exist and the
// cashout is EXACTLY balanced, has no escalation and its statement gate is
// satisfied it completes automatically (audit cashout.completed_dual_control);
// otherwise it waits for an approver, who still needs both confirmations.
//
// Expected = the cashier's own recorded payments (unchanged logic) PLUS
// every APPROVED, not yet settled level-1 cashout he received ("Cash I
// hold"), whatever its period. The included level-1 rows are locked under
// the cashier's advisory lock, listed in breakdown.handed_in and linked via
// their settled_in_cashout_id; rejecting / voiding the level 2 frees them.
//
// Every state change takes the SUBJECT's advisory lock and then the row
// lock — the order create / approve / void / acknowledge already use — so a
// double confirmation, confirm-vs-void and two creations racing for the same
// level-1 items serialise and the loser sees the new state (409).
const { pool } = require('../db');
const { createStaffNotification, logNotificationFailure, bilingual } = require('./staffNotifications');
const { hasOverlappingCashout, needsStatement, listUncoveredPayments, CURRENCIES, METHODS, ELECTRONIC_METHODS } = require('./cashoutCalculations');
const { isExactlyBalanced, totalsMatch, auditTx, completeIfReadyLevel1, NOTE_MIN, NOTE_MAX } = require('./handover');
const { postCashoutIncome } = require('./financeLedger');

const fail = (status, code, message) => ({ ok: false, status, error: { code, message } });
const r2 = (x) => Number(Number(x).toFixed(2));
const r6 = (x) => Number(Number(x).toFixed(6));
const OVERRIDE_MIN = 10;

// A level-1 cashout the cashier holds: approved, received by him, not yet
// taken over by a level 2. forUpdate row-locks them (call under his advisory
// lock). ids (optional) narrows to an explicit subset.
async function listHeldLevel1(cashierId, client = pool, { forUpdate = false, ids = null } = {}) {
  const params = [cashierId];
  let idSql = '';
  if (ids) { params.push(ids); idSql = ` AND co.id = ANY($${params.length}::int[])`; }
  const r = await client.query(
    `SELECT co.id, co.cashout_number, co.cashier_id AS collector_id, co.breakdown, co.approved_at, co.created_at, co.zone_id,
            (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = co.cashier_id) AS collector_name
     FROM cashouts co
     WHERE co.level = 1 AND co.status = 'approved' AND co.receiver_user_id = $1 AND co.settled_in_cashout_id IS NULL${idSql}
     ORDER BY co.id ${forUpdate ? 'FOR UPDATE OF co' : ''}`, params);
  return r.rows;
}

// The counted (actual) amounts of one level-1 cashout per currency / method.
function level1Lines(breakdown) {
  const out = {};
  for (const cur of CURRENCIES) {
    out[cur] = {};
    for (const m of METHODS) {
      const l = breakdown && breakdown.currencies && breakdown.currencies[cur] && breakdown.currencies[cur][m];
      out[cur][m] = { amount: Number((l && l.actual) || 0), usd: Number((l && l.actual_usd) || 0) };
    }
  }
  return out;
}

// Adds the held level-1 money to the expected lines of a level-2 cashout
// (counted amounts, per currency and method) and to the legacy USD total.
// Handed-in ZAAD / eDahab was already checked against the merchant statement
// at level 1, so it joins the "verified" part of its line (gateway_expected)
// and never asks the finance officer for a second statement total — the
// cashier's OWN manual electronic payments still do. Mutates `expected`;
// returns the stored snapshot { items, totals, usd_total, count }. Pure.
function addHandedInToExpected(expected, rows) {
  const snap = { items: [], totals: { USD: { cash: 0, zaad: 0, edahab: 0, total: 0 }, SLSH: { cash: 0, zaad: 0, edahab: 0, total: 0 } }, usd_total: 0, count: 0 };
  for (const row of rows) {
    const lines = level1Lines(row.breakdown);
    let usdTotal = 0;
    const itemLines = {};
    for (const cur of CURRENCIES) {
      itemLines[cur] = {};
      for (const m of METHODS) {
        const { amount, usd } = lines[cur][m];
        itemLines[cur][m] = r2(amount);
        if (amount <= 0 && usd <= 0) continue;
        const line = expected.lines[cur][m];
        line.expected += amount; line.expected_usd += usd; line.count += 1;
        if (ELECTRONIC_METHODS.includes(m)) { line.gateway_expected += amount; line.gateway_expected_usd += usd; line.gateway_count += 1; }
        snap.totals[cur][m] += amount; snap.totals[cur].total += amount;
        usdTotal += usd;
      }
    }
    expected.expectedAmount = r6(Number(expected.expectedAmount) + usdTotal);
    snap.usd_total = r6(snap.usd_total + usdTotal);
    snap.items.push({
      id: row.id, cashout_number: row.cashout_number, collector_id: row.collector_id, collector_name: row.collector_name || null,
      approved_at: row.approved_at, lines: itemLines, usd: r6(usdTotal),
    });
  }
  for (const cur of CURRENCIES) for (const k of Object.keys(snap.totals[cur])) snap.totals[cur][k] = r2(snap.totals[cur][k]);
  snap.count = snap.items.length;
  return snap;
}

// Adds `handed_in` (the part of each line that came from level-1 receipts)
// to every currency / method line of a built breakdown, plus the section.
function annotateHandedIn(breakdown, snap) {
  for (const cur of CURRENCIES) for (const m of METHODS) {
    const line = breakdown.currencies[cur][m];
    line.handed_in = snap ? snap.totals[cur][m] : 0;
  }
  breakdown.handed_in = snap || { items: [], totals: { USD: { cash: 0, zaad: 0, edahab: 0, total: 0 }, SLSH: { cash: 0, zaad: 0, edahab: 0, total: 0 } }, usd_total: 0, count: 0 };
  return breakdown;
}

// Row-locks the held level-1 rows (under the caller's advisory lock) and
// returns the validated set: every id of an explicit list must be held by
// this cashier, else { error }. No list = everything he holds.
async function lockHandedIn(client, cashierId, requestedIds) {
  const held = await listHeldLevel1(cashierId, client, { forUpdate: true });
  const fresh = () => held.map((h) => ({ id: h.id, cashout_number: h.cashout_number, collector_name: h.collector_name, usd_total: Number((h.breakdown && h.breakdown.totals && h.breakdown.totals.USD && h.breakdown.totals.USD.actual) || 0) }));
  // The creator must name exactly the hand-overs the form previewed — an
  // implicit "everything" would let a handover approved in between create a
  // phantom shortage against the cashier.
  if (requestedIds === null || requestedIds === undefined) {
    if (held.length) return { status: 400, error: { code: 'HANDED_IN_REQUIRED', message: 'This cashier holds approved collector hand-overs — send handed_in_ids (the ones previewed).', held: fresh() } };
    return { rows: [] };
  }
  const byId = new Map(held.map((h) => [h.id, h]));
  const rows = [];
  for (const id of requestedIds) {
    const h = byId.get(id);
    if (!h) return { status: 409, error: { code: 'HANDED_IN_CHANGED', message: `Handover ${id} is no longer an approved, unsettled handover of this cashier — reload the preview.`, held: fresh() } };
    rows.push(h);
  }
  // Items that appeared meanwhile are simply left unsettled: expected is
  // computed from the supplied subset only.
  return { rows };
}

// Links the included level-1 rows to the new level 2. Guarded by the
// conditional UPDATE (a row someone else settled meanwhile is not updated)
// and by the DB trigger. Returns false when any row was lost.
async function settleHandedIn(client, level2Id, cashierId, ids) {
  if (!ids.length) return true;
  const r = await client.query(
    `UPDATE cashouts SET settled_in_cashout_id = $1, updated_at = NOW()
     WHERE id = ANY($2::int[]) AND level = 1 AND status = 'approved' AND receiver_user_id = $3 AND settled_in_cashout_id IS NULL`,
    [level2Id, ids, cashierId]);
  return r.rowCount === ids.length;
}

// Frees the level-1 rows of a level 2 that was rejected / voided. Called in
// the SAME transaction as the status change; audited atomically.
async function releaseHandedIn(client, level2, actor) {
  const r = await client.query(
    `UPDATE cashouts SET settled_in_cashout_id = NULL, updated_at = NOW() WHERE settled_in_cashout_id = $1 RETURNING id, cashout_number`, [level2.id]);
  if (r.rows.length) {
    await auditTx(client, { actorId: actor.id, actorUsername: actor.username, action: 'cashout.handed_in_released', entityId: level2.id,
      before: { settled_ids: r.rows.map((x) => x.id) }, after: { released: r.rows.map((x) => x.cashout_number), level2: level2.cashout_number } });
  }
  return r.rows;
}

// Shortage attribution: the level-1 handovers whose money was part of the
// expected total, for the shortage reason shown to the finance officers.
function handedInTrace(snap) {
  return snap && snap.items.length ? ` Handed-in handovers included: ${snap.items.map((i) => i.cashout_number).join(', ')}.` : '';
}

// ---- state machine ----

// The subject's own dual-control level 2 (404 otherwise: the cashier learns
// nothing about anyone else's cashout). Takes the advisory lock first, then
// the row lock.
async function lockAsSubject(client, id, userId) {
  const peek = (await client.query('SELECT cashier_id, level, dual_control FROM cashouts WHERE id = $1', [id])).rows[0];
  if (!peek || Number(peek.level) !== 2 || !peek.dual_control || Number(peek.cashier_id) !== Number(userId)) return null;
  await client.query('SELECT pg_advisory_xact_lock($1)', [peek.cashier_id]);
  return (await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id])).rows[0] || null;
}

async function lockAny(client, id) {
  const peek = (await client.query('SELECT cashier_id, level, dual_control FROM cashouts WHERE id = $1', [id])).rows[0];
  if (!peek || Number(peek.level) !== 2 || !peek.dual_control) return null;
  await client.query('SELECT pg_advisory_xact_lock($1)', [peek.cashier_id]);
  return (await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id])).rows[0] || null;
}

// Why a fully confirmed level 2 cannot complete by itself (null = it can).
async function completionBlocker(client, row) {
  if (row.needs_admin) return 'needs_admin';
  if (!isExactlyBalanced(row)) return row.variance_status && row.variance_status !== 'balanced' ? `variance_${row.variance_status}` : 'variance_nonzero';
  if (needsStatement(row)) {
    const st = await client.query(
      `SELECT 1 FROM cashout_attachments WHERE cashout_id = $1 AND kind = 'statement' AND voided_at IS NULL
         AND uploaded_by IS NOT NULL AND uploaded_by <> ALL($2::int[]) LIMIT 1`,
      [row.id, [row.cashier_id, row.created_by, row.head_of_cashiers_id].filter((x) => x != null)]);
    if (!st.rows.length) return 'statement_missing';
  }
  if (await hasOverlappingCashout(row.cashier_id, row.period_start, row.period_end, client, row.id)) return 'period_overlap';
  return null;
}

// Both confirmations present? Then complete automatically when nothing
// blocks. Returns { row, completed, blocker }. Runs inside the caller's
// transaction (row already locked and fresh).
async function completeIfReady(client, row) {
  if (row.status !== 'pending' || row.ack_status !== 'acknowledged' || !row.second_confirmer_id) return { row, completed: false, blocker: null };
  const blocker = await completionBlocker(client, row);
  if (blocker) return { row, completed: false, blocker };
  const updated = (await client.query(
    `UPDATE cashouts SET status = 'approved', approved_at = NOW(), approved_by = NULL, auto_approved = TRUE, rejection_reason = NULL, updated_at = NOW()
     WHERE id = $1 RETURNING *`, [row.id])).rows[0];
  await auditTx(client, { actorId: null, actorUsername: 'system', action: 'cashout.completed_dual_control', entityId: row.id,
    before: { status: 'pending' },
    after: { status: 'approved', cashout_number: row.cashout_number, creator: row.created_by, subject: row.cashier_id, acknowledged_by: row.acknowledged_by, second_confirmer_id: row.second_confirmer_id } });
  // Phase 4: the counted money is income in the finance ledger (same transaction).
  await postCashoutIncome(client, updated, null);
  return { row: updated, completed: true, blocker: null };
}

async function notifyAll(ids, payload) {
  for (const recipientId of [...new Set(ids.filter((x) => x != null))]) {
    try { await createStaffNotification({ recipientId, ...payload }); } catch (e) { logNotificationFailure(payload.eventType, e); }
  }
}

// Active finance officers other than `exclude`: head_of_cashiers + admins.
async function financeOfficers(exclude = [], client = pool) {
  const r = await client.query(`SELECT id FROM v2_users WHERE is_active = TRUE AND role IN ('admin', 'head_of_cashiers') ORDER BY id`);
  return r.rows.map((x) => x.id).filter((id) => !exclude.map(Number).includes(Number(id)));
}
async function activeAdmins(client = pool) {
  return (await client.query(`SELECT id FROM v2_users WHERE is_active = TRUE AND role = 'admin' ORDER BY id`)).rows.map((x) => x.id);
}

function fmtTotals(totals) {
  const parts = [];
  if (totals && Number(totals.USD && totals.USD.actual) > 0) parts.push(`$${Number(totals.USD.actual).toFixed(2)}`);
  if (totals && Number(totals.SLSH && totals.SLSH.actual) > 0) parts.push(`${Math.round(Number(totals.SLSH.actual)).toLocaleString('en-US')} SLSH`);
  return parts.length ? parts.join(' + ') : '0';
}

// Sent right after a level 2 is created (the route calls this).
async function notifyCreated(row, creator) {
  const totals = fmtTotals(row.breakdown && row.breakdown.totals);
  await notifyAll([row.cashier_id], {
    eventType: 'cashout2.created', entityType: 'cashout', entityId: row.id,
    title: bilingual(`Wareejinta lacagta ${row.cashout_number}: fadlan xaqiiji`, `Cash handover ${row.cashout_number}: please confirm`),
    body: bilingual(`${creator.username} ayaa tiriyay ${totals} oo aad u wareejisay Maaliyadda. Fur Wareejinta si aad u xaqiijiso ama u diido.`, `${creator.username} counted ${totals} that you handed to Finance. Open Handovers to confirm or dispute.`),
  });
  await notifyAll(await financeOfficers([creator.id, row.cashier_id]), {
    eventType: 'cashout2.awaiting_second_confirmation', entityType: 'cashout', entityId: row.id,
    title: bilingual(`Cashout ${row.cashout_number} wuxuu sugayaa xaqiijinta labaad`, `Cashout ${row.cashout_number} awaits second finance confirmation`),
    body: bilingual(`${creator.username} ayaa tiriyay ${totals}. Sarkaal maaliyadeed oo kale ayaa u baahan inuu xaqiijiyo.`, `${creator.username} counted ${totals}. A second finance officer must confirm the receipt.`),
  });
}

async function afterCompletion(row, completed, blocker, actor, extraRecipients = []) {
  if (completed) {
    await notifyAll([row.cashier_id, row.created_by, row.second_confirmer_id, ...extraRecipients].filter((x) => x !== actor.id), {
      eventType: 'cashout2.completed', entityType: 'cashout', entityId: row.id,
      title: bilingual(`Cashout ${row.cashout_number} waa la dhammaystiray`, `Cashout ${row.cashout_number} completed`),
      body: bilingual('Labada xaqiijin ayaa la helay oo lacagtu waa isku mid; cashout-ka toos ayaa loo ansixiyay.', 'Both confirmations are in and the amounts balance; the cashout was approved automatically.'),
    });
  } else if (blocker && row.ack_status === 'acknowledged' && row.second_confirmer_id) {
    const approvers = (await pool.query(
      `SELECT u.id FROM v2_users u WHERE u.is_active = TRUE AND (u.role = 'admin' OR (u.role = 'gudoomiye' AND u.zone = (SELECT name FROM zones WHERE id = $1)))`, [row.zone_id])).rows.map((x) => x.id);
    await notifyAll(approvers.filter((x) => ![row.cashier_id, row.created_by, row.second_confirmer_id].includes(x)), {
      eventType: 'cashout2.needs_approval', entityType: 'cashout', entityId: row.id,
      title: bilingual(`Cashout ${row.cashout_number} wuxuu u baahan yahay ansixin`, `Cashout ${row.cashout_number} needs approval`),
      body: bilingual(`Labada xaqiijin way dhammaadeen laakiin toos looma ansixin karo (${blocker}).`, `Both confirmations are in, but it cannot be approved automatically (${blocker}).`),
    });
  }
}

// ---- the subject cashier: acknowledge / dispute ----

async function acknowledge(user, id, body) {
  const client = await pool.connect();
  let row; let result;
  try {
    await client.query('BEGIN');
    row = await lockAsSubject(client, id, user.id);
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Cashout not found.'); }
    if (row.status !== 'pending') { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', `This cashout is already ${row.status}.`); }
    if (row.ack_status === 'acknowledged') { await client.query('ROLLBACK'); return fail(409, 'ALREADY_ACKNOWLEDGED', 'You already confirmed this cashout.'); }
    if (row.ack_status === 'disputed') { await client.query('ROLLBACK'); return fail(409, 'DISPUTED', 'You disputed this cashout — an admin will resolve it.'); }
    if ([row.created_by, row.head_of_cashiers_id, row.second_confirmer_id].filter((x) => x != null).map(Number).includes(Number(user.id))) {
      await client.query('ROLLBACK');
      return fail(403, 'MAKER_CHECKER', 'The person who counted a cashout cannot also acknowledge it.');
    }
    const m = totalsMatch(body, row);
    if (m.error) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', m.error); }
    if (m.mismatch) { await client.query('ROLLBACK'); return fail(409, 'AMOUNTS_CHANGED', 'The amounts you confirmed are not the counted amounts — refresh and check again.'); }
    const detail = { totals: body.totals, confirmed_at: new Date().toISOString() };
    const acked = (await client.query(
      `UPDATE cashouts SET ack_status = 'acknowledged', acknowledged_by = $2, acknowledged_at = NOW(), ack_detail = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, user.id, JSON.stringify(detail)])).rows[0];
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.acknowledged', entityId: id,
      before: { ack_status: row.ack_status, status: row.status }, after: { ack_status: 'acknowledged', totals: body.totals, cashout_number: row.cashout_number, level: 2 } });
    result = await completeIfReady(client, acked);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([row.created_by], {
    eventType: 'cashout2.acknowledged', entityType: 'cashout', entityId: id,
    title: bilingual(`Cashout ${row.cashout_number}: ${user.username} ayaa xaqiijiyay`, `Cashout ${row.cashout_number} acknowledged by ${user.username}`),
    body: bilingual(`${user.username} ayaa xaqiijiyay lacagta uu wareejiyay.`, `${user.username} confirmed the cash he handed over.`),
  });
  await afterCompletion(result.row, result.completed, result.blocker, user);
  return { ok: true, data: { row: result.row, auto_approved: result.completed, pending_reason: result.blocker } };
}

async function dispute(user, id, body) {
  const note = typeof body?.note === 'string' ? body.note.trim() : '';
  if (note.length < NOTE_MIN || note.length > NOTE_MAX) return fail(400, 'VALIDATION', `A note of ${NOTE_MIN}-${NOTE_MAX} characters is required (what is wrong with the counted amounts).`);
  const client = await pool.connect();
  let row; let updated;
  try {
    await client.query('BEGIN');
    row = await lockAsSubject(client, id, user.id);
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Cashout not found.'); }
    if (row.status !== 'pending') { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', `This cashout is already ${row.status}.`); }
    if (row.ack_status !== 'pending') {
      await client.query('ROLLBACK');
      return fail(409, row.ack_status === 'disputed' ? 'DISPUTED' : 'ALREADY_ACKNOWLEDGED', row.ack_status === 'disputed' ? 'You already disputed this cashout.' : 'You already confirmed this cashout.');
    }
    updated = (await client.query(
      `UPDATE cashouts SET ack_status = 'disputed', dispute_note = $2, disputed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`, [id, note])).rows[0];
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.disputed', entityId: id,
      before: { ack_status: 'pending' }, after: { ack_status: 'disputed', reason: note, cashout_number: row.cashout_number, level: 2 } });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([...(await activeAdmins()), row.created_by, row.second_confirmer_id], {
    eventType: 'cashout2.disputed', entityType: 'cashout', entityId: id,
    title: bilingual(`Cashout ${row.cashout_number}: ${user.username} ayaa diiday`, `Cashout ${row.cashout_number} disputed by ${user.username}`),
    body: bilingual(`Qaybiyuhu wuu diiday lacagta la tiriyay: "${note.slice(0, 200)}". Admin ayaa xallinaya.`, `The cashier disputed the counted amounts: "${note.slice(0, 200)}". Only an admin can resolve it.`),
  });
  return { ok: true, data: { row: updated } };
}

async function withdrawDispute(user, id) {
  const client = await pool.connect();
  let row; let updated;
  try {
    await client.query('BEGIN');
    row = await lockAsSubject(client, id, user.id);
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Cashout not found.'); }
    if (row.status !== 'pending') { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', `This cashout is already ${row.status}.`); }
    if (row.ack_status !== 'disputed') { await client.query('ROLLBACK'); return fail(409, 'NOT_DISPUTED', 'This cashout is not disputed.'); }
    updated = (await client.query(
      `UPDATE cashouts SET ack_status = 'pending', dispute_note = NULL, disputed_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`, [id])).rows[0];
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.dispute_withdrawn', entityId: id,
      before: { ack_status: 'disputed', dispute_note: row.dispute_note }, after: { ack_status: 'pending', cashout_number: row.cashout_number, level: 2 } });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([row.created_by, row.second_confirmer_id, ...(await activeAdmins())], {
    eventType: 'cashout2.dispute_withdrawn', entityType: 'cashout', entityId: id,
    title: bilingual(`Cashout ${row.cashout_number}: ${user.username} wuu ka noqday diidmada`, `Cashout ${row.cashout_number}: ${user.username} withdrew the dispute`),
    body: bilingual('Qaybiyuhu wuu ka noqday diidmada; wuxuu hadda xaqiijin karaa.', 'The cashier withdrew the dispute and can now confirm the counted amounts.'),
  });
  return { ok: true, data: { row: updated } };
}

// ---- the second finance officer ----

async function secondConfirm(user, id, body) {
  const note = body && body.note !== undefined && body.note !== null ? (typeof body.note === 'string' ? body.note.trim() : null) : '';
  if (note === null || note.length > NOTE_MAX) return fail(400, 'VALIDATION', `note must be text of at most ${NOTE_MAX} characters.`);
  const client = await pool.connect();
  let row; let result;
  try {
    await client.query('BEGIN');
    row = await lockAny(client, id);
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Cashout not found.'); }
    if (row.status !== 'pending') { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', `This cashout is already ${row.status}.`); }
    if ([row.created_by, row.head_of_cashiers_id, row.cashier_id].map(Number).includes(Number(user.id))) {
      await client.query('ROLLBACK');
      return fail(403, 'MAKER_CHECKER', 'The finance officer who counted this cashout, and the cashier who handed the money over, cannot give the second confirmation.');
    }
    if (row.second_confirmer_id) { await client.query('ROLLBACK'); return fail(409, 'ALREADY_SECOND_CONFIRMED', 'The second finance confirmation was already given.'); }
    if (row.ack_status === 'disputed') { await client.query('ROLLBACK'); return fail(409, 'DISPUTED', 'The cashier disputed this cashout — an admin must resolve it first.'); }
    // The confirmer must state the counted totals himself — a blind click
    // is not a confirmation.
    const m = totalsMatch(body, row);
    if (m.error) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', m.error); }
    if (m.mismatch) { await client.query('ROLLBACK'); return fail(409, 'TOTALS_MISMATCH', 'The amounts you confirmed are not the counted amounts — refresh and check again.'); }
    const confirmed = (await client.query(
      `UPDATE cashouts SET second_confirmer_id = $2, second_confirmed_at = NOW(), second_confirm_note = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, user.id, note || null])).rows[0];
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.second_confirmed', entityId: id,
      before: { second_confirmer_id: null }, after: { second_confirmer_id: user.id, note: note || null, cashout_number: row.cashout_number } });
    result = await completeIfReady(client, confirmed);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([row.created_by, row.cashier_id], {
    eventType: 'cashout2.second_confirmed', entityType: 'cashout', entityId: id,
    title: bilingual(`Cashout ${row.cashout_number}: ${user.username} ayaa xaqiijiyay (labaad)`, `Cashout ${row.cashout_number} second-confirmed by ${user.username}`),
    body: bilingual(`${user.username} ayaa bixiyay xaqiijinta labaad ee maaliyadda.`, `${user.username} gave the second finance confirmation.`),
  });
  await afterCompletion(result.row, result.completed, result.blocker, user);
  return { ok: true, data: { row: result.row, auto_approved: result.completed, pending_reason: result.blocker } };
}

// A merchant statement was just attached: re-check the cashout under its
// lock (level 1 and dual-control level 2) and complete it when the statement
// was the last missing piece. Legacy level-2 rows are untouched.
async function completeAfterStatement(cashoutId, actor) {
  const client = await pool.connect();
  let result = null; let row = null;
  try {
    await client.query('BEGIN');
    const peek = (await client.query('SELECT cashier_id, level, dual_control FROM cashouts WHERE id = $1', [cashoutId])).rows[0];
    if (!peek || (Number(peek.level) === 2 && !peek.dual_control)) { await client.query('ROLLBACK'); return null; }
    await client.query('SELECT pg_advisory_xact_lock($1)', [peek.cashier_id]);
    row = (await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [cashoutId])).rows[0];
    if (!row || row.status !== 'pending') { await client.query('ROLLBACK'); return null; }
    if (Number(row.level) === 1) {
      const r1 = await completeIfReadyLevel1(client, row);
      result = { row: r1.row, completed: r1.completed, blocker: null };
    } else {
      result = await completeIfReady(client, row);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (result && result.completed) {
    if (Number(row.level) === 2) await afterCompletion(result.row, true, null, actor);
    else await notifyAll([row.receiver_user_id, row.created_by].filter((x) => x !== actor.id), {
      eventType: 'cashout.handover_approved', entityType: 'cashout', entityId: row.id,
      title: bilingual(`Wareejinta ${row.cashout_number} waa la ansixiyay`, `Handover ${row.cashout_number} approved`),
      body: bilingual('Bayaanka ayaa la lifaaqay; wareejinta toos ayaa loo ansixiyay.', 'The merchant statement was attached; the handover was approved automatically.'),
    });
  }
  return result;
}

// Approved, unsettled level-1 hand-overs whose receiving cashier is inactive
// (or gone): nobody can hand that cash on until an admin reassigns it.
async function listOrphanedLevel1(client = pool) {
  const r = await client.query(
    `SELECT co.id, co.cashout_number, COALESCE(u.full_name, u.username, 'unknown') AS receiver_name
     FROM cashouts co LEFT JOIN v2_users u ON u.id = co.receiver_user_id
     WHERE co.level = 1 AND co.status = 'approved' AND co.settled_in_cashout_id IS NULL
       AND (u.id IS NULL OR u.is_active = FALSE) ORDER BY co.id`);
  return r.rows;
}

// Admin-only: hands an approved, unsettled level-1 hand-over to another
// active cashier of the same scope. Audited with the mandatory reason.
async function reassignReceiver(user, id, body) {
  const why = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (why.length < OVERRIDE_MIN || why.length > 1000) return fail(400, 'VALIDATION', `reason of ${OVERRIDE_MIN}-1000 characters is required.`);
  const toRaw = body && body.receiver_user_id;
  const toId = typeof toRaw === 'number' || (typeof toRaw === 'string' && /^\d+$/.test(toRaw)) ? Number(toRaw) : NaN;
  if (!Number.isInteger(toId) || toId <= 0 || toId > 2147483647) return fail(400, 'VALIDATION', 'receiver_user_id must be a user id.');
  const client = await pool.connect();
  let row; let updated;
  try {
    await client.query('BEGIN');
    const peek = (await client.query('SELECT cashier_id, level, receiver_user_id FROM cashouts WHERE id = $1', [id])).rows[0];
    if (!peek || Number(peek.level) !== 1) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Handover not found.'); }
    // Both cashiers' locks, lowest id first, so a racing level-2 creation for
    // either side serialises with the move.
    const lockIds = [...new Set([Number(peek.receiver_user_id), toId])].sort((a, b) => a - b);
    for (const lid of lockIds) await client.query('SELECT pg_advisory_xact_lock($1)', [lid]);
    row = (await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!row || Number(row.level) !== 1) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Handover not found.'); }
    if (row.status !== 'approved' || row.settled_in_cashout_id != null) { await client.query('ROLLBACK'); return fail(409, 'NOT_REASSIGNABLE', 'Only an approved hand-over that has not been handed on yet can be reassigned.'); }
    if (Number(row.receiver_user_id) === toId) { await client.query('ROLLBACK'); return fail(409, 'SAME_RECEIVER', 'That cashier already is the receiver.'); }
    const target = (await client.query(`SELECT id, role, is_active, zone, username FROM v2_users WHERE id = $1`, [toId])).rows[0];
    if (!target || target.role !== 'cashier' || !target.is_active) { await client.query('ROLLBACK'); return fail(400, 'INVALID_RECEIVER', 'receiver_user_id must be an active cashier.'); }
    const zone = (await client.query('SELECT name FROM zones WHERE id = $1', [row.zone_id])).rows[0];
    if (!zone || target.zone !== zone.name) { await client.query('ROLLBACK'); return fail(400, 'OUT_OF_SCOPE', "The new receiver must be a cashier of the hand-over's own district."); }
    updated = (await client.query('UPDATE cashouts SET receiver_user_id = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [id, toId])).rows[0];
    await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.receiver_reassigned', entityId: id,
      before: { receiver_user_id: row.receiver_user_id }, after: { receiver_user_id: toId, reason: why, cashout_number: row.cashout_number } });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([toId], {
    eventType: 'cashout.receiver_reassigned', entityType: 'cashout', entityId: id,
    title: bilingual(`Wareejinta ${row.cashout_number} adiga ayaa laguu magacaabay`, `Handover ${row.cashout_number} was reassigned to you`),
    body: bilingual('Lacagtan waxaad hadda u wareejin kartaa Maaliyadda.', 'You now hold this cash and can hand it over to Finance.'),
  });
  return { ok: true, data: updated };
}

// ---- approval path (called from PUT /:id/approve under its lock) ----

// Dual-control rules for the approval of a new-style level 2. Returns
// { error } (status, code, message) or { ackOverride, dualOverride }.
function checkApproval(cashout, role, body) {
  const out = { ackOverride: null, dualOverride: null };
  const why = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (cashout.ack_status !== 'acknowledged') {
    // A dispute by the cashier is resolved by an admin only.
    if (cashout.ack_status === 'disputed' && role !== 'admin') {
      return { error: { status: 403, code: 'DISPUTE_ADMIN_ONLY', message: 'The cashier disputed this cashout — only an admin can resolve it.' } };
    }
    if (!why) return { error: { status: 409, code: 'ACK_REQUIRED', message: cashout.ack_status === 'disputed' ? 'The cashier disputed this cashout — give a reason to approve it anyway.' : 'The cashier has not acknowledged this cashout yet — give a reason to approve it anyway.' } };
    if (why.length < OVERRIDE_MIN) return { error: { status: 400, code: 'VALIDATION', message: `reason must be at least ${OVERRIDE_MIN} characters.` } };
    out.ackOverride = why.slice(0, 1000);
  }
  if (!cashout.second_confirmer_id) {
    const dual = typeof body?.dual_override_reason === 'string' ? body.dual_override_reason.trim() : '';
    if (!dual) return { error: { status: 409, code: 'SECOND_CONFIRM_REQUIRED', message: 'A second finance officer must confirm this cashout before it can be approved.' } };
    if (role !== 'admin') return { error: { status: 403, code: 'DUAL_OVERRIDE_ADMIN_ONLY', message: 'Only an admin can approve a cashout without the second finance confirmation.' } };
    if (dual.length < OVERRIDE_MIN) return { error: { status: 400, code: 'VALIDATION', message: `dual_override_reason must be at least ${OVERRIDE_MIN} characters.` } };
    out.dualOverride = dual.slice(0, 1000);
  }
  return out;
}

// Audited override trail (inside the approve transaction).
async function recordApprovalOverrides(client, user, cashout, { dualOverride }) {
  if (!dualOverride) return;
  await client.query('UPDATE cashouts SET dual_override_reason = $2, dual_override_by = $3, updated_at = NOW() WHERE id = $1', [cashout.id, dualOverride, user.id]);
  await auditTx(client, { actorId: user.id, actorUsername: user.username, action: 'cashout.dual_override', entityId: cashout.id,
    before: { second_confirmer_id: null }, after: { reason: dualOverride, cashout_number: cashout.cashout_number } });
}

async function notifyDualOverride(cashout, user, reason) {
  await notifyAll([...(await activeAdmins()), cashout.created_by].filter((x) => x !== user.id), {
    eventType: 'cashout2.dual_override', entityType: 'cashout', entityId: cashout.id,
    title: bilingual(`Cashout ${cashout.cashout_number}: ${user.username} ayaa ansixiyay xaqiijin labaad la'aan`, `Cashout ${cashout.cashout_number} approved without second confirmation by ${user.username}`),
    body: bilingual(`Sabab: ${reason.slice(0, 200)}`, `Reason: ${reason.slice(0, 200)}`),
  });
}

async function notifyDecision(cashout, decision, actor) {
  const so = { approved: 'la ansixiyay', rejected: 'la diiday', voided: 'la baabi\'iyay' }[decision] || decision;
  await notifyAll([cashout.cashier_id, cashout.created_by, cashout.second_confirmer_id].filter((x) => x !== actor.id), {
    eventType: `cashout2.${decision}`, entityType: 'cashout', entityId: cashout.id,
    title: bilingual(`Cashout ${cashout.cashout_number}: ${so}`, `Cashout ${cashout.cashout_number} ${decision}`),
    body: bilingual(`Cashout ${cashout.cashout_number} waxaa ${so} ${actor.username}.`, `Cashout ${cashout.cashout_number} was ${decision} by ${actor.username}.`),
  });
}

// ---- read models ----

// Cashier's "Cash I hold" detail list (what he can hand to Finance).
async function cashHeld(cashierId, client = pool) {
  const rows = await listHeldLevel1(cashierId, client);
  const snap = addHandedInToExpected({ lines: Object.fromEntries(CURRENCIES.map((c) => [c, Object.fromEntries(METHODS.map((m) => [m, { expected: 0, expected_usd: 0, count: 0, gateway_expected: 0, gateway_expected_usd: 0, gateway_count: 0 }]))])), expectedAmount: 0 }, rows);
  return snap;
}

// "Cashiers holding cash": per active cashier, the approved unsettled
// level-1 receipts per currency + method and his own recorded payments that
// no live cashout covers (counts and amounts). Head of Finance / admin.
async function cashiersHolding(client = pool) {
  const cashiers = (await client.query(
    `SELECT u.id, u.username, COALESCE(u.full_name, u.username) AS name, u.zone, z.id AS zone_id
     FROM v2_users u LEFT JOIN zones z ON z.name = u.zone WHERE u.role = 'cashier' AND u.is_active = TRUE ORDER BY name, u.id`)).rows;
  const held = (await client.query(
    `SELECT co.receiver_user_id AS cashier_id, co.id, co.cashout_number, co.breakdown, co.approved_at
     FROM cashouts co WHERE co.level = 1 AND co.status = 'approved' AND co.settled_in_cashout_id IS NULL AND co.receiver_user_id IS NOT NULL ORDER BY co.id`)).rows;
  const uncovered = await listUncoveredPayments({ client });
  const blank = () => ({ USD: { cash: 0, zaad: 0, edahab: 0, total: 0 }, SLSH: { cash: 0, zaad: 0, edahab: 0, total: 0 } });
  const byCashier = new Map(cashiers.map((c) => [c.id, { ...c, handed_in: blank(), handover_count: 0, handovers: [], own_unconfirmed: { payment_count: 0, amounts: { USD: 0, SLSH: 0 }, oldest_at: null } }]));
  for (const h of held) {
    const c = byCashier.get(h.cashier_id);
    if (!c) continue;
    c.handover_count += 1;
    c.handovers.push({ id: h.id, cashout_number: h.cashout_number, approved_at: h.approved_at });
    const lines = level1Lines(h.breakdown);
    for (const cur of CURRENCIES) for (const m of METHODS) { c.handed_in[cur][m] += lines[cur][m].amount; c.handed_in[cur].total += lines[cur][m].amount; }
  }
  for (const u of uncovered) {
    const c = byCashier.get(u.cashier_id);
    if (!c) continue;
    c.own_unconfirmed = { payment_count: u.payment_count, amounts: u.amounts, oldest_at: u.oldest_at };
  }
  return [...byCashier.values()].map((c) => {
    for (const cur of CURRENCIES) for (const k of Object.keys(c.handed_in[cur])) c.handed_in[cur][k] = r2(c.handed_in[cur][k]);
    return c;
  }).filter((c) => c.handover_count > 0 || c.own_unconfirmed.payment_count > 0);
}

// Level-2 counts for the finance summary + the cash held by cashiers.
async function level2Summary(zoneId = null, client = pool) {
  const params = zoneId !== null ? [zoneId] : [];
  const z = zoneId !== null ? 'AND zone_id = $1' : '';
  const c = (await client.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'pending')::int AS awaiting_ack,
            COUNT(*) FILTER (WHERE status = 'pending' AND second_confirmer_id IS NULL AND ack_status <> 'disputed')::int AS awaiting_second,
            COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'disputed')::int AS disputed
     FROM cashouts WHERE level = 2 AND dual_control ${z}`, params)).rows[0];
  const held = (await client.query(`SELECT breakdown FROM cashouts WHERE level = 1 AND status = 'approved' AND settled_in_cashout_id IS NULL ${z}`, params)).rows;
  const total = { USD: 0, SLSH: 0 };
  for (const h of held) { const l = level1Lines(h.breakdown); for (const cur of CURRENCIES) for (const m of METHODS) total[cur] += l[cur][m].amount; }
  return { ...c, cash_held_by_cashiers: { USD: r2(total.USD), SLSH: r2(total.SLSH), handovers: held.length } };
}

// Monitor: dual-control level 2 still waiting on the cashier / second officer.
async function listPendingLevel2({ hours = 24, client = pool } = {}) {
  const r = await client.query(
    `SELECT co.id, co.cashout_number, co.created_at, co.cashier_id, co.created_by, co.ack_status, co.second_confirmer_id,
            (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = co.cashier_id) AS cashier_name
     FROM cashouts co
     WHERE co.level = 2 AND co.dual_control AND co.status = 'pending'
       AND co.created_at < (NOW() - make_interval(hours => $1))::timestamp
     ORDER BY co.id`, [hours]);
  return r.rows;
}

module.exports = {
  listHeldLevel1, addHandedInToExpected, annotateHandedIn, lockHandedIn, settleHandedIn, releaseHandedIn, handedInTrace,
  acknowledge, dispute, secondConfirm, checkApproval, recordApprovalOverrides, notifyDualOverride, notifyDecision, notifyCreated,
  listOrphanedLevel1, reassignReceiver, withdrawDispute, completeAfterStatement, completeIfReady, completionBlocker, cashHeld, cashiersHolding, level2Summary, listPendingLevel2, financeOfficers, activeAdmins, level1Lines, OVERRIDE_MIN,
};
