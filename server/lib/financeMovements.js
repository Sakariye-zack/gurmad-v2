// Collector money chain, phase 4 — money OUT (expenses) and manual money IN
// (other income) with MAKER-CHECKER, plus admin-only adjustments.
//
// Both kinds share one lifecycle (descriptor CFG below):
//   record  -> amount_usd (and the exchange rate used) frozen at that moment;
//              amount_usd <= threshold  => status 'recorded' and the ledger
//              entry is posted at once; amount_usd > threshold => status
//              'pending_second', NO ledger entry until a DIFFERENT finance
//              user (head_of_cashiers / admin, never the recorder) confirms
//              with the typed amount. An admin may confirm his OWN record
//              only with a documented override reason (audited).
//   void    -> soft: status 'voided' + reason; an effective record gets a
//              COMPENSATING ledger entry (nothing is ever deleted). Admin
//              only; the recorder may only withdraw his own record that is
//              still awaiting the second confirmation (no money moved yet).
// Every state change takes the row lock, writes its ledger entry and its audit
// row inside ONE transaction, so a double second-confirm / double void
// serialises and the loser gets 409.
const { pool } = require('../db');
const ct = require('./companyTime');
const { getTimezone } = require('./autoBilling');
const { getCurrentExchangeRate } = require('./financialCalculations');
const { createStaffNotification, logNotificationFailure, bilingual } = require('./staffNotifications');
const { financeOfficers, activeAdmins } = require('./cashout2');
const L = require('./financeLedger');

const { fail, r2, CURRENCIES, MAX_USD, MAX_NATIVE, MIN_REASON } = L;
const MAX_REASON = 1000;
const MAX_NOTE = 500;
// Review round: back-dating is capped at 90 days; anything older than 7 days is
// always forced through the second confirmation (closed-period protection).
const MAX_BACKDATE_DAYS = 90;
const BACKDATE_FORCE_DAYS = 7;
const DUP_WINDOW_SECONDS = 120;

const CFG = {
  expense: {
    table: 'finance_expenses', dateCol: 'expense_date', partyCol: 'payee', entryKind: 'expense', sign: -1,
    srcType: 'expense', voidSrcType: 'expense_void', seq: 'finance_expense_seq', prefix: 'EXP', entity: 'finance_expense', audit: 'finance.expense_', so: 'Kharashka', en: 'Expense',
  },
  income: {
    table: 'finance_other_income', dateCol: 'income_date', partyCol: 'payer', entryKind: 'income_other', sign: 1,
    srcType: 'other_income', voidSrcType: 'other_income_void', seq: 'finance_income_seq', prefix: 'INC', entity: 'finance_other_income', audit: 'finance.other_income_', so: 'Dakhliga kale', en: 'Other income',
  },
};

// ---- validation ----

// Strict money parser: a number, or a plain decimal string (multipart bodies
// are strings), at most 2 decimals, > 0.
function parseAmount(v, currency) {
  let n;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\d{1,15}(\.\d{1,2})?$/.test(v.trim())) n = Number(v.trim());
  else return { error: 'amount must be a positive number with at most 2 decimals.' };
  if (!Number.isFinite(n) || n <= 0) return { error: 'amount must be greater than zero.' };
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return { error: 'amount must have at most 2 decimals.' };
  if (currency === 'SLSH' && !Number.isInteger(n)) return { error: 'SLSH amounts must be whole numbers.' };
  if (n > MAX_NATIVE[currency]) return { error: `amount is above the allowed maximum for ${currency}.` };
  return { value: r2(n) };
}

const textOf = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim() : null);
const intOf = (v) => {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^\d{1,9}$/.test(v.trim())) return Number(v.trim());
  return null;
};

async function validateInput(kind, body) {
  const cfg = CFG[kind];
  const errors = [];
  const b = body || {};
  const currency = typeof b.currency === 'string' ? b.currency.trim().toUpperCase() : '';
  if (!CURRENCIES.includes(currency)) errors.push('currency must be USD or SLSH.');
  const amount = CURRENCIES.includes(currency) ? parseAmount(b.amount, currency) : { error: 'amount needs a valid currency.' };
  if (amount.error) errors.push(amount.error);
  const party = textOf(b[cfg.partyCol]);
  if (!party || party.length < 2 || party.length > 150) errors.push(`${cfg.partyCol} must be 2-150 characters.`);
  const reason = textOf(b.reason);
  if (!reason || reason.length < 5 || reason.length > MAX_REASON) errors.push(`reason must be 5-${MAX_REASON} characters.`);
  const date = typeof b[cfg.dateCol] === 'string' ? b[cfg.dateCol].trim() : '';
  const today = await L.localToday();
  if (!L.isIsoDate(date)) errors.push(`${cfg.dateCol} must be a valid date (YYYY-MM-DD).`);
  else if (date > today) errors.push(`${cfg.dateCol} cannot be in the future.`);
  else if (date < ct.addDays(today, -MAX_BACKDATE_DAYS)) errors.push(`${cfg.dateCol} is too far in the past.`);
  let categoryId = null;
  if (kind === 'expense') {
    categoryId = intOf(b.category_id);
    if (!categoryId || categoryId <= 0) errors.push('category_id must be a category id.');
  }
  let zoneId = null;
  if (b.zone_id !== undefined && b.zone_id !== null && b.zone_id !== '') {
    zoneId = intOf(b.zone_id);
    if (!zoneId || zoneId <= 0) errors.push('zone_id must be a district id.');
  }
  if (errors.length) return { errors };
  return { data: { currency, amount: amount.value, party, reason, date, categoryId, zoneId } };
}

// ---- helpers ----

async function notifyAll(ids, payload) {
  for (const recipientId of [...new Set(ids.filter((x) => x != null))]) {
    try { await createStaffNotification({ recipientId, ...payload }); } catch (e) { logNotificationFailure(payload.eventType, e); }
  }
}
const fmt = (amount, cur) => (cur === 'SLSH' ? `${Math.round(Number(amount)).toLocaleString('en-US')} SLSH` : `$${Number(amount).toFixed(2)}`);
const CAP_ACTIONS = (cfg) => ({
  recorded: `${cfg.audit}recorded`, confirmed: `${cfg.audit}second_confirmed`, override: `${cfg.audit}override_confirmed`, voided: `${cfg.audit}voided`,
});

// The ledger entry a movement posts (signed: expense negative, income positive).
function entryFor(cfg, row, extra = {}) {
  return {
    entry_date: String(row[cfg.dateCol]).slice(0, 10), kind: cfg.entryKind, currency: row.currency, amount: cfg.sign * Number(row.amount),
    source_type: cfg.srcType, source_id: row.id, zone_id: row.zone_id, created_by: row.recorded_by,
    memo: `${cfg.en} ${row.ref_number}: ${row[cfg.partyCol]}`, ...extra,
  };
}

const publicRow = (row, cfg) => ({ ...row, amount: Number(row.amount), amount_usd: Number(row.amount_usd), exchange_rate: row.exchange_rate === null ? null : Number(row.exchange_rate), threshold_usd: Number(row.threshold_usd), date: row[cfg.dateCol] });

// ---- create ----

// receipt: { originalname, filename, mimetype, size } of the stored upload (expenses).
async function createMovement(kind, user, body, receipt = null, opts = {}) {
  const cfg = CFG[kind];
  const v = await validateInput(kind, body);
  if (v.errors) return fail(400, 'VALIDATION', v.errors.join(' '));
  const d = v.data;
  if (kind === 'expense' && !receipt) return fail(400, 'RECEIPT_REQUIRED', 'A receipt (PDF, JPG or PNG up to 10 MB) is required to record an expense.');
  const client = await pool.connect();
  let row; let threshold; let adminThreshold; let warnings = [];
  try {
    await client.query('BEGIN');
    // One create at a time per recorder: the anti-splitting sums and the duplicate
    // guard below must see the recorder's previous (committed) items.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`finance_create:${user.id}`]);
    const idem = opts.idempotencyKey || null;
    if (idem) {
      const same = (await client.query(`SELECT * FROM ${cfg.table} WHERE recorded_by = $1 AND idempotency_key = $2`, [user.id, idem])).rows[0];
      if (same) { await client.query('ROLLBACK'); return { ok: true, replay: true, data: publicRow(same, cfg) }; }
    }
    if (kind === 'expense') {
      const cat = (await client.query('SELECT active FROM finance_expense_categories WHERE id = $1', [d.categoryId])).rows[0];
      if (!cat || !cat.active) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', 'category_id must be an active expense category.'); }
    }
    if (d.zoneId !== null && !(await client.query('SELECT 1 FROM zones WHERE id = $1', [d.zoneId])).rows.length) {
      await client.query('ROLLBACK'); return fail(400, 'VALIDATION', 'zone_id must be an existing district.');
    }
    let rate = null;
    let amountUsd = d.amount;
    if (d.currency === 'SLSH') {
      rate = await getCurrentExchangeRate(client);
      if (!rate || !(Number(rate.rate) > 0)) { await client.query('ROLLBACK'); return fail(409, 'NO_EXCHANGE_RATE', 'No exchange rate is set, so a shilling amount cannot be valued in USD. Ask an admin to set the rate.'); }
      amountUsd = d.amount / Number(rate.rate);
    }
    amountUsd = Math.round(amountUsd * 1e6) / 1e6;
    if (!(amountUsd > 0)) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', 'amount is too small to value in USD.'); }
    if (amountUsd > MAX_USD) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', 'amount is above the allowed maximum.'); }
    // Duplicate guard: the same recorder + payee + amount + currency + date within
    // 2 minutes is almost surely a double submit. A request that carries its own,
    // DIFFERENT Idempotency-Key states a deliberate second item and is let through.
    const dup = (await client.query(
      `SELECT id, idempotency_key FROM ${cfg.table} WHERE recorded_by = $1 AND LOWER(${cfg.partyCol}) = LOWER($2) AND amount = $3 AND currency = $4 AND ${cfg.dateCol} = $5
         AND status <> 'voided' AND created_at > NOW() - make_interval(secs => $6) ORDER BY id DESC LIMIT 1`,
      [user.id, d.party, d.amount, d.currency, d.date, DUP_WINDOW_SECONDS])).rows[0];
    if (dup && !(idem && dup.idempotency_key && idem !== dup.idempotency_key)) {
      await client.query('ROLLBACK');
      return fail(409, 'DUPLICATE_RECENT', 'An identical entry from you was saved moments ago. If this is a genuine second item, wait two minutes or retry with a new Idempotency-Key.');
    }
    threshold = await L.getDualThreshold(client);
    adminThreshold = await L.getAdminThreshold(client);
    const today = await L.localToday();
    const tz = await getTimezone();
    const backdated = d.date < ct.addDays(today, -BACKDATE_FORCE_DAYS);
    // Why (if at all) this item must wait for a second confirmer. Strictly ABOVE
    // the threshold; exactly equal does not. Anti-splitting: the recorder's own
    // not-yet-second-confirmed items of today, and his items to the same payee
    // within 24 h, count together with this one.
    let forcedReason = null;
    if (amountUsd > threshold) forcedReason = 'amount';
    else if (backdated) forcedReason = 'backdated';
    else {
      const day = Number((await client.query(
        `SELECT COALESCE(SUM(amount_usd), 0) AS s FROM ${cfg.table} WHERE recorded_by = $1 AND status IN ('recorded', 'pending_second') AND (created_at AT TIME ZONE $2)::date = $3::date`,
        [user.id, tz, today])).rows[0].s);
      if (day + amountUsd > threshold) forcedReason = 'cumulative_day';
      else {
        const payee = Number((await client.query(
          `SELECT COALESCE(SUM(amount_usd), 0) AS s FROM ${cfg.table} WHERE recorded_by = $1 AND LOWER(${cfg.partyCol}) = LOWER($2) AND status IN ('recorded', 'pending_second') AND created_at > NOW() - interval '24 hours'`,
          [user.id, d.party])).rows[0].s);
        if (payee + amountUsd > threshold) forcedReason = 'cumulative_payee';
      }
    }
    const requiresAdmin = amountUsd > adminThreshold;
    const requiresSecond = forcedReason !== null || requiresAdmin;
    if (kind === 'expense') {
      const bal = Number((await client.query('SELECT COALESCE(SUM(amount), 0) AS s FROM finance_ledger_entries WHERE currency = $1', [d.currency])).rows[0].s);
      if (bal - d.amount < 0) warnings = [{ code: 'NEGATIVE_BALANCE', currency: d.currency, balance_after: r2(bal - d.amount) }];
    }
    const status = requiresSecond ? 'pending_second' : 'recorded';
    const seqNo = (await client.query(`SELECT nextval('${cfg.seq}') AS n`)).rows[0].n;
    const refNumber = `${cfg.prefix}-${String(seqNo).padStart(6, '0')}`;
    const cols = ['ref_number', ...(kind === 'expense' ? ['category_id'] : []), 'amount', 'currency', 'amount_usd', 'exchange_rate', 'exchange_rate_id', cfg.partyCol, 'reason', cfg.dateCol, 'requires_second', 'threshold_usd', 'status', 'recorded_by', 'zone_id', 'requires_admin', 'admin_threshold_usd', 'backdated', 'forced_reason', 'idempotency_key'];
    const vals = [refNumber, ...(kind === 'expense' ? [d.categoryId] : []), d.amount, d.currency, amountUsd, rate ? Number(rate.rate) : null, rate ? rate.id : null, d.party, d.reason, d.date, requiresSecond, threshold, status, user.id, d.zoneId, requiresAdmin, adminThreshold, backdated, forcedReason, idem];
    row = (await client.query(`INSERT INTO ${cfg.table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, vals)).rows[0];
    if (!requiresSecond) await L.postEntry(client, entryFor(cfg, row));
    if (kind === 'expense' && receipt) {
      await client.query(
        `INSERT INTO finance_expense_attachments (expense_id, original_filename, storage_path, mime_type, file_size, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [row.id, String(receipt.originalname || 'receipt').slice(0, 255), receipt.filename, receipt.mimetype, receipt.size, user.id]);
    }
    await L.auditFin(client, {
      actorId: user.id, actorUsername: user.username, action: CAP_ACTIONS(cfg).recorded, entityType: cfg.entity, entityId: row.id,
      before: null, after: { ref_number: row.ref_number, amount: Number(row.amount), currency: row.currency, amount_usd: Number(row.amount_usd), [cfg.partyCol]: d.party, status, requires_second: requiresSecond, forced_reason: forcedReason, requires_admin: requiresAdmin, backdated, threshold_usd: threshold, admin_threshold_usd: adminThreshold, [cfg.dateCol]: d.date, receipt: !!receipt, warnings: warnings.map((w) => w.code) },
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (row.requires_admin) {
    // Above the admin tier: every admin is told at once (only an admin can confirm it).
    await notifyAll((await activeAdmins()).filter((x) => x !== user.id), {
      eventType: `finance.${kind}_admin_required`, entityType: cfg.entity, entityId: row.id,
      title: bilingual(`${cfg.so} ${row.ref_number} (${fmt(row.amount, row.currency)}) wuxuu u baahan yahay admin`, `${cfg.en} ${row.ref_number} (${fmt(row.amount, row.currency)}) needs an admin`),
      body: bilingual(`${user.username} ayaa diiwaangeliyay ${fmt(row.amount, row.currency)} (${row[cfg.partyCol]}), xadka admin-ka waa dhaafay. Admin keliya ayaa xaqiijin kara.`,
        `${user.username} recorded ${fmt(row.amount, row.currency)} (${row[cfg.partyCol]}), above the admin tier. Only an admin can confirm it.`),
    });
  } else if (row.status === 'pending_second') {
    await notifyAll(await financeOfficers([user.id]), {
      eventType: `finance.${kind}_awaiting_second`, entityType: cfg.entity, entityId: row.id,
      title: bilingual(`${cfg.so} ${row.ref_number} wuxuu sugayaa xaqiijinta labaad`, `${cfg.en} ${row.ref_number} awaits second confirmation`),
      body: bilingual(`${user.username} ayaa diiwaangeliyay ${fmt(row.amount, row.currency)} (${row[cfg.partyCol]}). Sarkaal maaliyadeed oo kale ayaa u baahan inuu xaqiijiyo.`,
        `${user.username} recorded ${fmt(row.amount, row.currency)} (${row[cfg.partyCol]}). A different finance officer must confirm it.`),
    });
  }
  return { ok: true, data: publicRow(row, cfg), warnings };
}

// ---- second confirmation ----

async function secondConfirm(kind, user, id, body) {
  const cfg = CFG[kind];
  const b = body || {};
  const note = b.note === undefined || b.note === null ? '' : textOf(b.note);
  if (note === null || note.length > MAX_NOTE) return fail(400, 'VALIDATION', `note must be text of at most ${MAX_NOTE} characters.`);
  const override = b.override_reason === undefined || b.override_reason === null || b.override_reason === '' ? null : textOf(b.override_reason);
  if (b.override_reason !== undefined && b.override_reason !== null && b.override_reason !== '' && (override === null || override.length < MIN_REASON || override.length > MAX_REASON)) {
    return fail(400, 'VALIDATION', `override_reason must be ${MIN_REASON}-${MAX_REASON} characters.`);
  }
  const typedCur = typeof b.currency === 'string' ? b.currency.trim().toUpperCase() : '';
  if (!CURRENCIES.includes(typedCur)) return fail(400, 'VALIDATION', 'currency (the currency of the amount you confirm) is required.');
  const typed = parseAmount(b.amount, typedCur);
  if (typed.error) return fail(400, 'VALIDATION', `amount (the amount you confirm): ${typed.error}`);
  const client = await pool.connect();
  let row; let usedOverride = false; let warnings = [];
  try {
    await client.query('BEGIN');
    row = (await client.query(`SELECT * FROM ${cfg.table} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!row) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', `${cfg.en} not found.`); }
    if (row.status !== 'pending_second') {
      await client.query('ROLLBACK');
      return fail(409, row.status === 'voided' ? 'ALREADY_VOIDED' : row.status === 'confirmed' ? 'ALREADY_CONFIRMED' : 'NOT_PENDING', `This ${cfg.en.toLowerCase()} is ${row.status}, so it cannot be confirmed.`);
    }
    if (row.requires_admin && user.role !== 'admin') {
      await client.query('ROLLBACK');
      return fail(403, 'ADMIN_REQUIRED', 'This item is above the admin tier: only an admin can give the second confirmation.');
    }
    if (Number(row.recorded_by) === Number(user.id)) {
      if (row.requires_admin) {
        await client.query('ROLLBACK');
        return fail(403, 'ADMIN_OVERRIDE_REFUSED', 'This item is above the admin tier and you recorded it: another admin must confirm it (the self-confirm override does not apply here).');
      }
      if (user.role !== 'admin' || !override) {
        await client.query('ROLLBACK');
        return fail(403, 'MAKER_CHECKER', user.role === 'admin'
          ? 'You recorded this yourself; a different finance user must confirm it. An admin can override with a documented reason (override_reason).'
          : 'The person who recorded this cannot also give the second confirmation.');
      }
      usedOverride = true;
    }
    if (typedCur !== row.currency || Math.abs(typed.value - Number(row.amount)) > 0.004) {
      await client.query('ROLLBACK');
      return fail(409, 'AMOUNT_MISMATCH', 'The amount you confirmed does not match the recorded amount — check the receipt and try again.');
    }
    if (kind === 'expense') {
      const bal = Number((await client.query('SELECT COALESCE(SUM(amount), 0) AS s FROM finance_ledger_entries WHERE currency = $1', [row.currency])).rows[0].s);
      if (bal - Number(row.amount) < 0) warnings = [{ code: 'NEGATIVE_BALANCE', currency: row.currency, balance_after: r2(bal - Number(row.amount)) }];
    }
    const updated = (await client.query(
      `UPDATE ${cfg.table} SET status = 'confirmed', second_confirmer_id = $2, second_confirmed_at = NOW(), second_confirm_note = $3,
              dual_override_reason = $4, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, user.id, note || null, usedOverride ? override : null])).rows[0];
    await L.postEntry(client, entryFor(cfg, updated));
    await L.auditFin(client, {
      actorId: user.id, actorUsername: user.username, action: usedOverride ? CAP_ACTIONS(cfg).override : CAP_ACTIONS(cfg).confirmed, entityType: cfg.entity, entityId: id,
      before: { status: 'pending_second' }, after: { status: 'confirmed', ref_number: row.ref_number, amount: Number(row.amount), currency: row.currency, second_confirmer_id: user.id, note: note || null, ...(usedOverride ? { override_reason: override } : {}) },
    });
    row = updated;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([row.recorded_by], {
    eventType: `finance.${kind}_confirmed`, entityType: cfg.entity, entityId: id,
    title: bilingual(`${cfg.so} ${row.ref_number} waa la xaqiijiyay`, `${cfg.en} ${row.ref_number} confirmed`),
    body: bilingual(`${user.username} ayaa bixiyay xaqiijinta labaad.`, `${user.username} gave the second confirmation.`),
  });
  if (usedOverride) {
    await notifyAll((await activeAdmins()).filter((x) => x !== user.id), {
      eventType: `finance.${kind}_override`, entityType: cfg.entity, entityId: id,
      title: bilingual(`${cfg.so} ${row.ref_number}: admin ayaa si gaar ah u xaqiijiyay`, `${cfg.en} ${row.ref_number} confirmed by admin override`),
      body: bilingual(`Sabab: ${override.slice(0, 200)}`, `Reason: ${override.slice(0, 200)}`),
    });
  }
  return { ok: true, data: publicRow(row, cfg), warnings };
}

// ---- void ----

async function voidMovement(kind, user, id, body) {
  const cfg = CFG[kind];
  const reason = textOf(body && body.reason);
  if (!reason || reason.length < MIN_REASON || reason.length > MAX_REASON) return fail(400, 'VALIDATION', `reason of ${MIN_REASON}-${MAX_REASON} characters is required.`);
  const today = await L.localToday();
  const client = await pool.connect();
  let row; let before;
  try {
    await client.query('BEGIN');
    before = (await client.query(`SELECT * FROM ${cfg.table} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', `${cfg.en} not found.`); }
    if (before.status === 'voided') { await client.query('ROLLBACK'); return fail(409, 'ALREADY_VOIDED', `This ${cfg.en.toLowerCase()} is already voided.`); }
    const isAdmin = user.role === 'admin';
    const ownWithdrawal = before.status === 'pending_second' && Number(before.recorded_by) === Number(user.id);
    if (!isAdmin && !ownWithdrawal) {
      await client.query('ROLLBACK');
      return fail(403, 'FORBIDDEN', 'Only an admin can void this (the recorder may only withdraw his own record that is still awaiting the second confirmation).');
    }
    const wasEffective = before.status === 'recorded' || before.status === 'confirmed';
    row = (await client.query(
      `UPDATE ${cfg.table} SET status = 'voided', voided_by = $2, voided_at = NOW(), voided_reason = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, user.id, reason])).rows[0];
    if (wasEffective) {
      // Compensating entry: the exact opposite of the original, dated TODAY
      // (the original stays where it was; a closed day is never rewritten).
      await L.postEntry(client, {
        entry_date: today, kind: cfg.entryKind, currency: row.currency, amount: -cfg.sign * Number(row.amount), source_type: cfg.voidSrcType, source_id: row.id,
        zone_id: row.zone_id, created_by: user.id, memo: `Void of ${cfg.en.toLowerCase()} ${row.ref_number}: ${reason}`,
      });
    }
    await L.auditFin(client, {
      actorId: user.id, actorUsername: user.username, action: CAP_ACTIONS(cfg).voided, entityType: cfg.entity, entityId: id,
      before: { status: before.status }, after: { status: 'voided', ref_number: row.ref_number, reason, amount: Number(row.amount), currency: row.currency, reversed_in_ledger: wasEffective },
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll([...(await activeAdmins()), before.recorded_by].filter((x) => x !== user.id), {
    eventType: `finance.${kind}_voided`, entityType: cfg.entity, entityId: id,
    title: bilingual(`${cfg.so} ${row.ref_number} waa la baabi'iyay`, `${cfg.en} ${row.ref_number} voided`),
    body: bilingual(`${user.username} ayaa baabi'iyay ${fmt(row.amount, row.currency)}. Sabab: ${reason.slice(0, 200)}`, `${user.username} voided ${fmt(row.amount, row.currency)}. Reason: ${reason.slice(0, 200)}`),
  });
  return { ok: true, data: publicRow(row, cfg) };
}

// ---- adjustments (admin only) ----

async function createAdjustment(user, body) {
  const b = body || {};
  const currency = typeof b.currency === 'string' ? b.currency.trim().toUpperCase() : '';
  if (!CURRENCIES.includes(currency)) return fail(400, 'VALIDATION', 'currency must be USD or SLSH.');
  const n = typeof b.amount === 'number' ? b.amount : (typeof b.amount === 'string' && /^-?\d{1,15}(\.\d{1,2})?$/.test(b.amount.trim()) ? Number(b.amount.trim()) : NaN);
  if (!Number.isFinite(n) || n === 0) return fail(400, 'VALIDATION', 'amount must be a non-zero number (negative reduces the balance).');
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return fail(400, 'VALIDATION', 'amount must have at most 2 decimals.');
  if (currency === 'SLSH' && !Number.isInteger(n)) return fail(400, 'VALIDATION', 'SLSH amounts must be whole numbers.');
  if (Math.abs(n) > MAX_NATIVE[currency]) return fail(400, 'VALIDATION', 'amount is above the allowed maximum.');
  const reason = textOf(b.reason);
  if (!reason || reason.length < MIN_REASON || reason.length > MAX_REASON) return fail(400, 'VALIDATION', `reason of ${MIN_REASON}-${MAX_REASON} characters is required.`);
  const today = await L.localToday();
  const date = b.entry_date === undefined || b.entry_date === null || b.entry_date === '' ? today : (typeof b.entry_date === 'string' ? b.entry_date.trim() : '');
  if (!L.isIsoDate(date) || date > today || date < ct.addDays(today, -MAX_BACKDATE_DAYS)) return fail(400, 'VALIDATION', 'entry_date must be a valid date that is not in the future.');
  let zoneId = null;
  if (b.zone_id !== undefined && b.zone_id !== null && b.zone_id !== '') {
    zoneId = intOf(b.zone_id);
    if (!zoneId || zoneId <= 0) return fail(400, 'VALIDATION', 'zone_id must be a district id.');
  }
  const client = await pool.connect();
  let adj; let aboveTier = false;
  try {
    await client.query('BEGIN');
    if (zoneId !== null && !(await client.query('SELECT 1 FROM zones WHERE id = $1', [zoneId])).rows.length) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', 'zone_id must be an existing district.'); }
    const adminTier = await L.getAdminThreshold(client);
    let usd = Math.abs(n);
    if (currency === 'SLSH') {
      const rate = await getCurrentExchangeRate(client);
      usd = rate && Number(rate.rate) > 0 ? Math.abs(n) / Number(rate.rate) : null;
    }
    aboveTier = usd === null ? true : usd > adminTier;
    adj = (await client.query(
      `INSERT INTO finance_adjustments (entry_date, currency, amount, reason, zone_id, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [date, currency, r2(n), reason, zoneId, user.id])).rows[0];
    await L.postEntry(client, { entry_date: date, kind: 'adjustment', currency, amount: r2(n), source_type: 'adjustment', source_id: adj.id, zone_id: zoneId, created_by: user.id, memo: `Adjustment: ${reason}` });
    await L.auditFin(client, { actorId: user.id, actorUsername: user.username, action: 'finance.adjustment_posted', entityType: 'finance_adjustment', entityId: adj.id,
      before: null, after: { amount: r2(n), currency, reason, entry_date: date, above_admin_tier: aboveTier } });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await notifyAll((await activeAdmins()).filter((x) => x !== user.id), {
    eventType: 'finance.adjustment_posted', entityType: 'finance_adjustment', entityId: adj.id,
    title: bilingual(`Hagaajin ledger-ka ayaa la geliyay${aboveTier ? ' (xadka admin-ka way dhaaftay)' : ''}`, `A ledger adjustment was posted${aboveTier ? ' (above the admin tier)' : ''}`),
    body: bilingual(`${user.username}: ${fmt(adj.amount, currency)}. Sabab: ${reason.slice(0, 200)}`, `${user.username}: ${fmt(adj.amount, currency)}. Reason: ${reason.slice(0, 200)}`),
  });
  return { ok: true, data: { ...adj, amount: Number(adj.amount) } };
}

// ---- reads ----

const escLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

async function listMovements(kind, scope, f, { page, limit }) {
  const cfg = CFG[kind];
  const params = [];
  const where = [];
  const sw = L.scopeWhere(scope, 'm', params);
  if (sw) where.push(sw);
  if (f.date_from) { params.push(f.date_from); where.push(`m.${cfg.dateCol} >= $${params.length}`); }
  if (f.date_to) { params.push(f.date_to); where.push(`m.${cfg.dateCol} <= $${params.length}`); }
  if (f.status) { params.push(f.status); where.push(`m.status = $${params.length}`); }
  if (f.currency) { params.push(f.currency); where.push(`m.currency = $${params.length}`); }
  if (kind === 'expense' && f.category_id) { params.push(f.category_id); where.push(`m.category_id = $${params.length}`); }
  if (f.zone_id && scope.mode === 'all') { params.push(f.zone_id); where.push(`m.zone_id = $${params.length}`); }
  if (f.q) { params.push(`%${escLike(f.q)}%`); where.push(`(m.${cfg.partyCol} ILIKE $${params.length} OR m.reason ILIKE $${params.length} OR m.ref_number ILIKE $${params.length})`); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number((await pool.query(`SELECT COUNT(*)::int AS n FROM ${cfg.table} m ${whereSql}`, params)).rows[0].n);
  const rows = (await pool.query(
    `SELECT m.*, ${kind === 'expense' ? `c.name_en AS category_name_en, c.name_so AS category_name_so, (SELECT COUNT(*)::int FROM finance_expense_attachments a WHERE a.expense_id = m.id) AS attachments_count,` : ''}
            (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = m.recorded_by) AS recorded_by_name,
            (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = m.second_confirmer_id) AS second_confirmer_name,
            (SELECT name FROM zones z WHERE z.id = m.zone_id) AS zone_name
     FROM ${cfg.table} m ${kind === 'expense' ? 'JOIN finance_expense_categories c ON c.id = m.category_id' : ''}
     ${whereSql} ORDER BY m.${cfg.dateCol} DESC, m.id DESC LIMIT ${Number(limit)} OFFSET ${Number((page - 1) * limit)}`, params)).rows;
  return { rows: rows.map((r) => publicRow(r, cfg)), total };
}

// One movement (null when missing or outside the caller's scope), with
// attachments, its ledger entries and its audit timeline.
async function getMovement(kind, scope, id) {
  const cfg = CFG[kind];
  const params = [id];
  const sw = L.scopeWhere(scope, 'm', params);
  const row = (await pool.query(
    `SELECT m.*, ${kind === 'expense' ? 'c.name_en AS category_name_en, c.name_so AS category_name_so,' : ''}
            (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = m.recorded_by) AS recorded_by_name,
            (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = m.second_confirmer_id) AS second_confirmer_name,
            (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = m.voided_by) AS voided_by_name,
            (SELECT name FROM zones z WHERE z.id = m.zone_id) AS zone_name
     FROM ${cfg.table} m ${kind === 'expense' ? 'JOIN finance_expense_categories c ON c.id = m.category_id' : ''}
     WHERE m.id = $1${sw ? ` AND ${sw}` : ''}`, params)).rows[0];
  if (!row) return null;
  const attachments = kind === 'expense'
    ? (await pool.query(
      `SELECT a.id, a.original_filename, a.mime_type, a.file_size, a.uploaded_by, a.uploaded_at, (SELECT COALESCE(u.full_name, u.username) FROM v2_users u WHERE u.id = a.uploaded_by) AS uploaded_by_name
       FROM finance_expense_attachments a WHERE a.expense_id = $1 ORDER BY a.id`, [id])).rows
    : [];
  const entries = (await pool.query(
    `SELECT id, entry_date, kind, currency, amount, source_type, memo, created_at FROM finance_ledger_entries WHERE source_type IN ($1, $2) AND source_id = $3 ORDER BY id`,
    [cfg.srcType, cfg.voidSrcType, id])).rows.map((e) => ({ ...e, amount: Number(e.amount) }));
  const timeline = (await pool.query(
    `SELECT id, action, actor_username, created_at, after_data FROM v2_audit_log WHERE entity_type = $1 AND entity_id = $2 ORDER BY id`, [cfg.entity, id])).rows
    .map((t) => ({ id: t.id, action: t.action, actor_username: t.actor_username, created_at: t.created_at, note: t.after_data && (t.after_data.reason || t.after_data.override_reason || t.after_data.note) || null }));
  return { ...publicRow(row, cfg), attachments, ledger_entries: entries, timeline };
}

module.exports = { CFG, createMovement, secondConfirm, voidMovement, createAdjustment, listMovements, getMovement, parseAmount, validateInput, textOf, intOf, fmt };
