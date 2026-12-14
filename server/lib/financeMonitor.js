// Collector money chain, phase 4 — hourly alert: an expense (or manual
// income) has awaited its second finance confirmation for more than 24 h.
// Recipients: the finance officers who could confirm it (head_of_cashiers +
// admins, never the recorder). Each item alerts at most once per company-local
// day (cashout_alerts_sent, the same dedupe table the cashout monitor uses),
// so the hourly tick never spams; a tick that delivered nothing frees the slot
// so the next run retries. Disabled with FINANCE_MONITOR=off (the test suite
// drives checkOnce itself).
const { pool } = require('../db');
const { createStaffNotification, logNotificationFailure, bilingual } = require('./staffNotifications');
const { financeOfficers } = require('./cashout2');
const { getTimezone, localParts } = require('./autoBilling');

const OVERDUE_HOURS = 24;
const KINDS = {
  finance_expense_second_overdue: { table: 'finance_expenses', event: 'finance.expense_second_overdue', entity: 'finance_expense', so: 'Kharashka', en: 'Expense', date: 'expense_date' },
  finance_income_second_overdue: { table: 'finance_other_income', event: 'finance.other_income_second_overdue', entity: 'finance_other_income', so: 'Dakhliga kale', en: 'Other income', date: 'income_date' },
};

async function listOverdue(table, hours = OVERDUE_HOURS, client = pool) {
  const r = await client.query(
    `SELECT id, ref_number, recorded_by, amount, currency, created_at FROM ${table}
     WHERE status = 'pending_second' AND created_at < NOW() - make_interval(hours => $1) ORDER BY id`, [hours]);
  return r.rows;
}

// Returns { planned, sent }.
async function checkOnce(now = new Date()) {
  const today = localParts(now, await getTimezone()).date;
  await pool.query('DELETE FROM cashout_alerts_sent WHERE kind LIKE \'finance_%\' AND for_date < $1::date - 60', [today]);
  const plan = [];
  for (const [kind, cfg] of Object.entries(KINDS)) {
    for (const row of await listOverdue(cfg.table)) plan.push({ kind, cfg, row });
  }
  let sent = 0;
  for (const a of plan) {
    const claimed = await pool.query(
      `INSERT INTO cashout_alerts_sent (kind, ref_id, for_date) VALUES ($1, $2, $3) ON CONFLICT (kind, ref_id, for_date) DO NOTHING RETURNING id`, [a.kind, a.row.id, today]);
    if (!claimed.rows.length) continue;
    const targets = await financeOfficers([a.row.recorded_by]);
    let delivered = 0;
    const amt = a.row.currency === 'SLSH' ? `${Math.round(Number(a.row.amount)).toLocaleString('en-US')} SLSH` : `$${Number(a.row.amount).toFixed(2)}`;
    for (const id of targets) {
      try {
        await createStaffNotification({
          recipientId: id, eventType: a.cfg.event, entityType: a.cfg.entity, entityId: a.row.id,
          title: bilingual(`${a.cfg.so} ${a.row.ref_number}: xaqiijinta labaad way daahday`, `${a.cfg.en} ${a.row.ref_number}: second confirmation overdue`),
          body: bilingual(`${amt} ayaa sugaya xaqiijinta labaad in ka badan ${OVERDUE_HOURS} saac.`, `${amt} has awaited the second finance confirmation for over ${OVERDUE_HOURS} hours.`),
        });
        delivered += 1;
      } catch (e) { logNotificationFailure(a.cfg.event, e); }
    }
    if (targets.length > 0 && delivered === 0) {
      await pool.query('DELETE FROM cashout_alerts_sent WHERE kind = $1 AND ref_id = $2 AND for_date = $3', [a.kind, a.row.id, today]);
      continue;
    }
    sent += 1;
  }
  return { planned: plan.length, sent };
}

function startMonitor() {
  if (process.env.FINANCE_MONITOR === 'off') return null;
  const safe = () => checkOnce().catch((e) => console.error('finance monitor tick failed:', e && e.message));
  const first = setTimeout(safe, 3 * 60 * 1000);
  const timer = setInterval(safe, 60 * 60 * 1000);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return { first, timer };
}

module.exports = { checkOnce, startMonitor, listOverdue, OVERDUE_HOURS };
