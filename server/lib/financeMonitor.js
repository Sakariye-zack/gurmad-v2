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
const { financeOfficers, activeAdmins } = require('./cashout2');
const ct = require('./companyTime');
const L = require('./financeLedger');
const { getTimezone, localParts } = require('./autoBilling');

const OVERDUE_HOURS = 24;
const KINDS = {
  finance_expense_second_overdue: { table: 'finance_expenses', event: 'finance.expense_second_overdue', entity: 'finance_expense', so: 'Kharashka', en: 'Expense', date: 'expense_date' },
  finance_income_second_overdue: { table: 'finance_other_income', event: 'finance.other_income_second_overdue', entity: 'finance_other_income', so: 'Dakhliga kale', en: 'Other income', date: 'income_date' },
};

async function listOverdue(table, hours = OVERDUE_HOURS, client = pool) {
  const r = await client.query(
    `SELECT id, ref_number, recorded_by, amount, currency, created_at, requires_admin FROM ${table}
     WHERE status = 'pending_second' AND created_at < NOW() - make_interval(hours => $1) ORDER BY id`, [hours]);
  return r.rows;
}

// Returns { planned, sent }.
async function checkOnce(now = new Date()) {
  const today = localParts(now, await getTimezone()).date;
  // '_' is a LIKE wildcard: escape it so only our own 'finance_*' kinds are pruned.
  await pool.query('DELETE FROM cashout_alerts_sent WHERE kind LIKE \'finance\\_%\' AND for_date < $1::date - 60', [today]);
  const plan = [];
  for (const [kind, cfg] of Object.entries(KINDS)) {
    for (const row of await listOverdue(cfg.table)) plan.push({ kind, cfg, row });
  }
  let sent = 0;
  for (const a of plan) {
    const claimed = await pool.query(
      `INSERT INTO cashout_alerts_sent (kind, ref_id, for_date) VALUES ($1, $2, $3) ON CONFLICT (kind, ref_id, for_date) DO NOTHING RETURNING id`, [a.kind, a.row.id, today]);
    if (!claimed.rows.length) continue;
    // Above the admin tier only an admin can confirm, so only admins are nagged.
    const targets = a.row.requires_admin ? (await activeAdmins()).filter((x) => x !== a.row.recorded_by) : await financeOfficers([a.row.recorded_by]);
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
  const split = await checkSplitPatterns(today);
  return { planned: plan.length + split.planned, sent: sent + split.sent, split };
}

// Anti-splitting watch: 5 or more items within 7 days that each sit between
// 80% and 100% of the confirmation threshold, by the same recorder or to the
// same payee/payer, look like one big payment cut into pieces. Admins are told
// once per week per subject (dedupe row keyed on the week start).
const SPLIT_MIN_ITEMS = 5;
const SPLIT_KINDS = [
  { table: 'finance_expenses', party: 'payee', byRecorder: 'finance_split_rec_exp', byParty: 'finance_split_pay_exp', so: 'Kharashyo', en: 'expenses' },
  { table: 'finance_other_income', party: 'payer', byRecorder: 'finance_split_rec_inc', byParty: 'finance_split_pay_inc', so: 'Dakhli kale', en: 'other income items' },
];
async function checkSplitPatterns(today) {
  const threshold = await L.getDualThreshold();
  const weekStart = ct.addDays(today, -ct.weekday(today));
  const found = [];
  if (threshold > 0) {
    for (const k of SPLIT_KINDS) {
      const base = `FROM ${k.table} WHERE status <> 'voided' AND created_at > NOW() - interval '7 days' AND amount_usd >= $1 AND amount_usd <= $2`;
      const lo = threshold * 0.8;
      const rec = await pool.query(`SELECT recorded_by AS ref, COUNT(*)::int AS n ${base} GROUP BY recorded_by HAVING COUNT(*) >= ${SPLIT_MIN_ITEMS}`, [lo, threshold]);
      for (const r of rec.rows) found.push({ kind: k.byRecorder, ref: r.ref, n: r.n, k, subject: `user #${r.ref}` });
      const par = await pool.query(`SELECT (hashtext(LOWER(${k.party})) & 2147483647) AS ref, MIN(${k.party}) AS name, COUNT(*)::int AS n ${base} GROUP BY LOWER(${k.party}) HAVING COUNT(*) >= ${SPLIT_MIN_ITEMS}`, [lo, threshold]);
      for (const r of par.rows) found.push({ kind: k.byParty, ref: r.ref, n: r.n, k, subject: r.name });
    }
  }
  let sent = 0;
  for (const f of found) {
    const claimed = await pool.query('INSERT INTO cashout_alerts_sent (kind, ref_id, for_date) VALUES ($1, $2, $3) ON CONFLICT (kind, ref_id, for_date) DO NOTHING RETURNING id', [f.kind, f.ref, weekStart]);
    if (!claimed.rows.length) continue;
    let delivered = 0;
    const admins = await activeAdmins();
    for (const id of admins) {
      try {
        await createStaffNotification({
          recipientId: id, eventType: 'finance.split_pattern', entityType: 'finance_split', entityId: f.ref,
          title: bilingual('Suurtagal: kharash la googooyay?', 'Possible split payments'),
          body: bilingual(`${f.n} ${f.k.so} oo kala dhexeeya 80%-100% xadka xaqiijinta (${f.subject}) 7-dii maalmood ee la soo dhaafay.`,
            `${f.n} ${f.k.en} between 80% and 100% of the confirmation limit (${f.subject}) in the last 7 days.`),
        });
        delivered += 1;
      } catch (e) { logNotificationFailure('finance.split_pattern', e); }
    }
    if (admins.length > 0 && delivered === 0) { await pool.query('DELETE FROM cashout_alerts_sent WHERE kind = $1 AND ref_id = $2 AND for_date = $3', [f.kind, f.ref, weekStart]); continue; }
    sent += 1;
  }
  return { planned: found.length, sent, found: found.map((f) => ({ kind: f.kind, ref: f.ref, n: f.n })) };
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

module.exports = { checkSplitPatterns, SPLIT_MIN_ITEMS, checkOnce, startMonitor, listOverdue, OVERDUE_HOURS };
