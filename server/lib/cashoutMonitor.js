// Cashout V2 — hourly overdue alerts.
//  1. a cashout still pending more than 24 h after it was created;
//  2. a cashier holding payments (since Cashout V2 went live) not covered by
//     any live cashout whose oldest is more than 2 days old;
//  3. a deposit not verified by an admin within 24 h;
//  4. (collector money chain) a collector whose manually recorded field
//     eDahab / ZAAD has stayed unconfirmed (no cashout has checked it
//     against the merchant statement) for more than 24 h — also sent to the
//     cashiers / Group leaders of that collector's Sub Zones;
//  5. (phase 2) a level-1 collector handover still waiting for the
//     collector's acknowledgement more than 24 h after it was created —
//     sent to the RECEIVING CASHIER only (kind handover_ack_overdue).
//     Pending-overdue (1.) skips those: until the collector answers there
//     is nothing for an approver to do.
//  6. (phase 3) a dual-control level-2 cashout still waiting for the
//     cashier's acknowledgement (kind cashout2_ack_overdue, to the cashier)
//     or for the second finance officer's confirmation (kind
//     cashout2_second_overdue, to the other finance officers + admins) more
//     than 24 h after creation. Pending-overdue (1.) only covers a level 2
//     that is ready for / disputed to an approver.
// Rows older than 60 days are pruned from cashout_alerts_sent.
// Recipients: active admins + active heads of cashiers. Each item alerts at
// most once per company-local day (cashout_alerts_sent), so the hourly tick
// never spams. Disabled with CASHOUT_MONITOR=off (the test suite drives
// checkOnce itself and unit-tests planCashoutAlerts).
const { pool } = require('../db');
const { createStaffNotification, logNotificationFailure, bilingual } = require('./staffNotifications');
const { listPendingLevel2, financeOfficers, activeAdmins, listOrphanedLevel1 } = require('./cashout2');
const { listUncoveredPayments, planCashoutAlerts, PENDING_OVERDUE_HOURS, listStaleFieldUnverified, listPendingAcknowledgements, ACK_PENDING_HOURS } = require('./cashoutCalculations');
const FIELD_UNVERIFIED_HOURS = 24;
const { getTimezone, localParts } = require('./autoBilling');

async function recipients(client = pool) {
  const r = await client.query(`SELECT id FROM v2_users WHERE is_active = TRUE AND role IN ('admin', 'head_of_cashiers') ORDER BY id`);
  return r.rows.map((x) => x.id);
}

// Cashiers / Group leaders of a collector's Sub Zones (active users).
async function collectorLeaders(collectorUserId, client = pool) {
  const r = await client.query(
    `SELECT DISTINCT u.id FROM v2_users u WHERE u.is_active = TRUE AND u.id IN (
       SELECT r.cashier_user_id FROM routes r WHERE r.collector_user_id = $1
       UNION SELECT g.leader_user_id FROM groups g JOIN routes r2 ON r2.group_id = g.id WHERE r2.collector_user_id = $1)`, [collectorUserId]);
  return r.rows.map((x) => x.id);
}

async function claim(alert, today, client = pool) {
  const r = await client.query(
    `INSERT INTO cashout_alerts_sent (kind, ref_id, for_date) VALUES ($1, $2, $3)
     ON CONFLICT (kind, ref_id, for_date) DO NOTHING RETURNING id`, [alert.kind, alert.ref_id, today]);
  return r.rows.length > 0;
}

async function release(alert, today, client = pool) {
  await client.query('DELETE FROM cashout_alerts_sent WHERE kind = $1 AND ref_id = $2 AND for_date = $3', [alert.kind, alert.ref_id, today]);
}

function payloadFor(alert) {
  if (alert.kind === 'deposit_unverified') {
    return {
      eventType: 'cashout.deposit_unverified', entityType: 'cashout', entityId: alert.cashout_id,
      title: `Deposit on ${alert.cashout_number} not verified for ${alert.hours} h`,
      body: `A deposit recorded on cashout ${alert.cashout_number} is still waiting for an admin to verify it.`,
    };
  }
  if (alert.kind === 'field_unverified_stale') {
    const amt = ['USD', 'SLSH'].filter((c) => alert.amounts[c] > 0).map((c) => (c === 'SLSH' ? `${Math.round(alert.amounts[c]).toLocaleString('en-US')} SLSH` : `$${alert.amounts[c].toFixed(2)}`)).join(' + ');
    return {
      eventType: 'collector.electronic_unconfirmed', entityType: 'collector', entityId: alert.ref_id,
      title: `${alert.name}: field eDahab / ZAAD unconfirmed for over ${FIELD_UNVERIFIED_HOURS} h`,
      body: `${alert.count} manually recorded eDahab / ZAAD payment(s) by collector ${alert.name} (${amt}) have not been checked against the merchant statement yet. Confirm them at the collector's cashout.`,
    };
  }
  if (alert.kind === 'handover_ack_overdue') {
    return {
      eventType: 'cashout.handover_ack_overdue', entityType: 'cashout', entityId: alert.ref_id,
      title: bilingual(`Wareejinta ${alert.cashout_number}: ${alert.collector_name} ma xaqiijin in ka badan ${ACK_PENDING_HOURS} saac`, `Handover ${alert.cashout_number}: ${alert.collector_name} has not confirmed for over ${ACK_PENDING_HOURS} h`),
      body: bilingual(`Ururiye ${alert.collector_name} weli ma xaqiijin ama ma diidin wareejinta ${alert.cashout_number}. Xasuuso inuu ka jawaabo app-ka.`, `Collector ${alert.collector_name} has not confirmed or disputed handover ${alert.cashout_number} yet. Remind him to answer it in the collector app.`),
    };
  }
  if (alert.kind === 'cashout2_ack_overdue') {
    return {
      eventType: 'cashout2.ack_overdue', entityType: 'cashout', entityId: alert.ref_id,
      title: bilingual(`Cashout ${alert.cashout_number}: weli ma xaqiijin in ka badan 24 saac`, `Cashout ${alert.cashout_number}: not confirmed for over 24 h`),
      body: bilingual(`Fadlan xaqiiji ama diid lacagta aad u wareejisay Maaliyadda (${alert.cashout_number}).`, `Please confirm or dispute the cash you handed to Finance (${alert.cashout_number}).`),
    };
  }
  if (alert.kind === 'cashout2_second_overdue') {
    return {
      eventType: 'cashout2.second_overdue', entityType: 'cashout', entityId: alert.ref_id,
      title: bilingual(`Cashout ${alert.cashout_number}: xaqiijinta labaad way daahday`, `Cashout ${alert.cashout_number}: second confirmation overdue`),
      body: bilingual(`Cashout ${alert.cashout_number} wuxuu sugayaa xaqiijinta labaad ee maaliyadda in ka badan 24 saac.`, `Cashout ${alert.cashout_number} has awaited the second finance confirmation for over 24 hours.`),
    };
  }
  if (alert.kind === 'handover_receiver_inactive') {
    return {
      eventType: 'cashout.handover_receiver_inactive', entityType: 'cashout', entityId: alert.ref_id,
      title: bilingual(`Wareejinta ${alert.cashout_number}: cashier-kii qaatay ma shaqeeyo`, `Handover ${alert.cashout_number}: the receiving cashier is inactive`),
      body: bilingual(`Wareejinta ${alert.cashout_number} waa la ansixiyay laakiin cashier-kii qaatay (${alert.receiver_name}) waa naafo; lacagtu ma gaari karto Maaliyadda. Dib u magacaw qaataha.`, `Handover ${alert.cashout_number} is approved but its receiving cashier (${alert.receiver_name}) is inactive, so the cash cannot reach Finance. Reassign the receiver.`),
    };
  }
  if (alert.kind === 'pending_overdue') {
    return {
      eventType: 'cashout.pending_overdue', entityType: 'cashout', entityId: alert.ref_id,
      title: `Cashout ${alert.cashout_number} pending for ${alert.hours} h`,
      body: `Cashout ${alert.cashout_number} has been waiting for approval for more than ${PENDING_OVERDUE_HOURS} hours.`,
    };
  }
  return {
    eventType: 'cashout.uncovered_stale', entityType: 'cashier', entityId: alert.ref_id,
    title: `${alert.cashier_name}: payments not cashed out for ${alert.days} days`,
    body: `${alert.payment_count} recorded payment(s) by ${alert.cashier_name} are not covered by any cashout yet.`,
  };
}

// Returns { planned, sent }.
async function checkOnce(now = new Date()) {
  const today = localParts(now, await getTimezone()).date;
  const pending = (await pool.query(
    `SELECT id, cashout_number, created_at FROM cashouts
     WHERE status = 'pending' AND (
       (level = 1 AND ack_status <> 'pending')
       OR (level = 2 AND NOT dual_control)
       OR (level = 2 AND dual_control AND (ack_status = 'disputed' OR (ack_status = 'acknowledged' AND second_confirmer_id IS NOT NULL))))
     ORDER BY id`)).rows;
  const uncovered = await listUncoveredPayments();
  const deposits = (await pool.query(
    `SELECT d.id, d.cashout_id, d.deposited_at, co.cashout_number FROM cashout_deposits d JOIN cashouts co ON co.id = d.cashout_id
     WHERE d.verified_at IS NULL AND d.voided_at IS NULL ORDER BY d.id`)).rows;
  await pool.query(`DELETE FROM cashout_alerts_sent WHERE for_date < $1::date - 60`, [today]);
  const sentRows = (await pool.query('SELECT kind, ref_id FROM cashout_alerts_sent WHERE for_date = $1', [today])).rows;
  const sentKeys = new Set(sentRows.map((r) => `${r.kind}:${r.ref_id}:${today}`));
  const plan = planCashoutAlerts({ pending, uncovered, deposits, sentKeys, now, today });
  for (const f of await listStaleFieldUnverified({ hours: FIELD_UNVERIFIED_HOURS })) {
    if (sentKeys.has(`field_unverified_stale:${f.collector_id}:${today}`)) continue;
    plan.push({ key: `field_unverified_stale:${f.collector_id}:${today}`, kind: 'field_unverified_stale', ref_id: f.collector_id, name: f.name, count: f.count, amounts: f.amounts });
  }
  for (const h of await listPendingAcknowledgements({ hours: ACK_PENDING_HOURS })) {
    const key = `handover_ack_overdue:${h.id}:${today}`;
    if (sentKeys.has(key)) continue;
    plan.push({ key, kind: 'handover_ack_overdue', ref_id: h.id, cashout_number: h.cashout_number, collector_name: h.collector_name, receiver_id: h.receiver_user_id });
  }
  for (const c of await listPendingLevel2({ hours: 24 })) {
    if (c.ack_status === 'pending') {
      const key = `cashout2_ack_overdue:${c.id}:${today}`;
      if (!sentKeys.has(key)) plan.push({ key, kind: 'cashout2_ack_overdue', ref_id: c.id, cashout_number: c.cashout_number, cashier_id: c.cashier_id });
    }
    if (!c.second_confirmer_id && c.ack_status !== 'disputed') {
      const key = `cashout2_second_overdue:${c.id}:${today}`;
      if (!sentKeys.has(key)) plan.push({ key, kind: 'cashout2_second_overdue', ref_id: c.id, cashout_number: c.cashout_number, cashier_id: c.cashier_id, creator_id: c.created_by });
    }
  }
  // Approved, unsettled level-1 cash whose receiving cashier is no longer active
  // can never be handed on — admins must reassign the receiver.
  for (const o of await listOrphanedLevel1()) {
    const key = `handover_receiver_inactive:${o.id}:${today}`;
    if (!sentKeys.has(key)) plan.push({ key, kind: 'handover_receiver_inactive', ref_id: o.id, cashout_number: o.cashout_number, receiver_name: o.receiver_name });
  }
  const to = await recipients();
  let sent = 0;
  for (const alert of plan) {
    if (!(await claim(alert, today))) continue;
    let delivered = 0;
    const extra = alert.kind === 'field_unverified_stale' ? await collectorLeaders(alert.ref_id) : [];
    // A handover reminder goes to its receiving cashier only (if active).
    const ackTo = alert.kind === 'handover_ack_overdue'
      ? (await pool.query('SELECT id FROM v2_users WHERE id = $1 AND is_active = TRUE', [alert.receiver_id])).rows.map((x) => x.id) : null;
    let targets = ackTo || [...new Set([...to, ...extra])];
    if (alert.kind === 'cashout2_ack_overdue') {
      targets = (await pool.query('SELECT id FROM v2_users WHERE id = $1 AND is_active = TRUE', [alert.cashier_id])).rows.map((x) => x.id);
    } else if (alert.kind === 'handover_receiver_inactive') {
      targets = await activeAdmins();
    } else if (alert.kind === 'cashout2_second_overdue') {
      targets = await financeOfficers([alert.creator_id, alert.cashier_id]);
    }
    for (const id of targets) {
      try { await createStaffNotification({ recipientId: id, ...payloadFor(alert) }); delivered += 1; } catch (e) { logNotificationFailure(alert.kind, e); }
    }
    // Nothing delivered: free the slot so the next hourly run retries.
    if (targets.length > 0 && delivered === 0) { await release(alert, today); continue; }
    sent += 1;
  }
  return { planned: plan.length, sent };
}

function startMonitor() {
  if (process.env.CASHOUT_MONITOR === 'off') return null;
  const safe = () => checkOnce().catch((e) => console.error('cashout monitor tick failed:', e && e.message));
  const first = setTimeout(safe, 2 * 60 * 1000);
  const timer = setInterval(safe, 60 * 60 * 1000);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return { first, timer };
}

module.exports = { checkOnce, startMonitor };
