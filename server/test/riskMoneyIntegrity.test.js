// Risk fix 8 — money integrity checker (lib/moneyIntegrity.js), read-only.
// A clean fixture produces no violation for any of its rows; each kind of
// corruption, injected directly into the DB inside a transaction that is
// rolled back afterwards, is detected with the right check and id. Plus the
// admin-only endpoint and the hash-deduped daily monitor.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor } = require('./helpers');
const { pool } = require('../db');
const mi = require('../lib/moneyIntegrity');

const iso = (ms) => new Date(ms).toISOString();
const rnd = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

let fx;
async function fixture() {
  if (fx) return fx;
  const w = await setupWorld();
  const mk = async (name) => ({ id: await insertUser(name, 'cashier', w.zoneA.name), token: await tokenFor(name) });
  const c1 = await mk('t_mi_c1');
  const c2 = await mk('t_mi_c2');
  const pay = async (c, invId, amount, method = 'cash') => {
    const r = await api('POST', '/payments', { token: c.token, body: { invoice_id: invId, amount, currency: 'USD', method } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.data;
  };
  const start = iso(Date.now() - 60 * 1000);
  // invoice 10, paid 4 in cash -> partial + auto debt 6
  const inv = await createInvoice(c1.token, w.custA, 10);
  const p1 = await pay(c1, inv.id, 4);
  const autoDebt = (await db.query(`SELECT * FROM debts WHERE invoice_id = $1 AND source = 'auto_invoice' AND status = 'unpaid'`, [inv.id])).rows[0];
  assert.ok(autoDebt && Number(autoDebt.amount) === 6);
  // invoice with a debt-marked part and a reversed cash payment
  const inv2 = await createInvoice(c1.token, w.custA, 9);
  const marked = await pay(c1, inv2.id, 2, 'debt');
  const rev = await pay(c1, inv2.id, 1);
  assert.equal((await api('PUT', `/payments/${rev.id}/reverse`, { token: w.tokens.admin, body: { reason: 'integrity fixture' } })).status, 200);
  // standalone debt 5, 2 collected
  const d = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: w.custA.id, amount: 5, description: 'integrity fixture' } });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal((await api('POST', `/debts/${d.data.id}/collect`, { token: c1.token, body: { amount: 2, currency: 'USD', method: 'cash' } })).status, 201);
  // cashout of c1 (approved, with a verified deposit) and of c2 (pending)
  const mkCashout = async (c, cash) => {
    const co = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: c.id, period_start: start, period_end: iso(Date.now() + 30000),
      cash_count: { USD: { mode: 'manual', total: cash, remark: 'counted' } } } });
    assert.equal(co.status, 201, JSON.stringify(co.body));
    return co.data;
  };
  const co1 = await mkCashout(c1, 6);
  const inv3 = await createInvoice(c2.token, w.custA, 3);
  await pay(c2, inv3.id, 3);
  const co2 = await mkCashout(c2, 3);
  await db.query("INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, uploaded_by, kind) VALUES ($1,'signed_cashout_form','s.pdf','x/s.pdf',$2,'signed')", [co1.id, w.ids.t_head]);
  assert.equal((await api('PUT', `/cashouts/${co1.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).status, 200);
  const safe = await api('POST', '/cashouts/deposit-accounts', { token: w.tokens.admin, body: { name: `MI safe ${rnd()}`, type: 'safe' } });
  const dep = await api('POST', `/cashouts/${co1.id}/deposits`, { token: w.tokens.head, body: { deposit_account_id: safe.data.id, currency: 'USD', amount: 6 } });
  assert.equal(dep.status, 201, JSON.stringify(dep.body));
  assert.equal((await api('PUT', `/cashouts/${co1.id}/deposits/${dep.data.id}/verify`, { token: w.tokens.admin, body: {} })).status, 200);
  const inv4 = await createInvoice(w.tokens.admin, w.custA, 5);
  fx = { w, inv, inv2, inv3, inv4, p1, marked, rev, autoDebt, debt: d.data, co1, co2, dep: dep.data };
  return fx;
}

// Runs fn(client) inside a transaction, then the checks with the same
// client, then ROLLBACK — the corruption never outlives the test.
async function withCorruption(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
    return await mi.runIntegrityChecks(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}
const has = (res, check, id) => res.violations.some((v) => v.check === check && String(v.id) === String(id));

test('clean fixture: no violation references any fixture row; every check ran', async () => {
  const f = await fixture();
  const r = await mi.runIntegrityChecks();
  for (const [name, c] of Object.entries(r.checks)) assert.equal(c.ok, true, `check ${name} ran`);
  const mine = new Set([
    `invoice:${f.inv.id}`, `invoice:${f.inv2.id}`, `invoice:${f.inv3.id}`, `invoice:${f.inv4.id}`, `debt:${f.autoDebt.id}`, `debt:${f.debt.id}`,
    `cashout:${f.co1.id}`, `cashout:${f.co2.id}`, `payment:${f.p1.id}`, `payment:${f.marked.id}`, `payment:${f.rev.id}`,
  ]);
  const hits = r.violations.filter((v) => mine.has(`${v.entity}:${v.id}`));
  assert.deepEqual(hits, [], 'fixture is clean');
  assert.equal(r.hash, mi.hashViolations(r.violations));
});

test('(1) payment targeting both an invoice and a debt is detected', async () => {
  const f = await fixture();
  const r = await withCorruption(async (c) => {
    await c.query('ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_target_check');
    await c.query('UPDATE payments SET debt_id = $1, amount_debt_currency = amount WHERE id = $2', [f.debt.id, f.p1.id]);
  });
  assert.ok(has(r, 'payment_target', f.p1.id));
});

test('(2) overpaid invoice and status inconsistent with balance are detected', async () => {
  const f = await fixture();
  let r = await withCorruption((c) => c.query('UPDATE payments SET amount_usd = 50, amount_invoice_currency = 50 WHERE id = $1', [f.p1.id]));
  assert.ok(has(r, 'invoice_overpaid', f.inv.id));
  r = await withCorruption((c) => c.query(`UPDATE invoices SET status = 'paid' WHERE id = $1`, [f.inv.id]));
  assert.ok(has(r, 'invoice_status', f.inv.id));
});

test('(2) review round P2-15/16: zero-net and current-rate-dependent SLSH invoices are skipped; counts reported', async () => {
  const f = await fixture();
  let r = await withCorruption((c) => c.query('UPDATE invoices SET invoice_total = 0, discount_amount = 0 WHERE id = $1', [f.inv4.id]));
  assert.ok(!has(r, 'invoice_status', f.inv4.id), 'net total 0 is not checked');
  r = await withCorruption(async (c) => {
    await c.query(`UPDATE invoices SET currency = 'SLSH' WHERE id = $1`, [f.inv.id]);
    await c.query('UPDATE payments SET amount_invoice_currency = NULL WHERE id = $1', [f.p1.id]);
  });
  assert.ok(!has(r, 'invoice_status', f.inv.id) && !has(r, 'invoice_overpaid', f.inv.id), 'paid depends on today\'s rate only: skipped');
  assert.equal(typeof r.checks.invoices.total, 'number');
  assert.equal(r.checks.invoices.truncated, r.checks.invoices.total > r.checks.invoices.count);
  assert.equal(typeof r.total, 'number');
});

test('(3) auto debt not equal to true outstanding / on a voided invoice is detected', async () => {
  const f = await fixture();
  let r = await withCorruption((c) => c.query('UPDATE debts SET amount = 7 WHERE id = $1', [f.autoDebt.id]));
  assert.ok(has(r, 'auto_debt', f.autoDebt.id));
  r = await withCorruption((c) => c.query(`UPDATE invoices SET status = 'voided', voided_at = NOW(), voided_by = 1, voided_reason = 'x' WHERE id = $1`, [f.inv.id]));
  assert.ok(has(r, 'auto_debt', f.autoDebt.id));
  r = await withCorruption((c) => c.query('UPDATE payments SET amount_usd = 10, amount_invoice_currency = 10 WHERE id = $1', [f.p1.id]));
  assert.ok(has(r, 'auto_debt', f.autoDebt.id), 'unpaid auto debt on an invoice fully paid in real money');
});

test('(4) standalone debt whose status disagrees with paid + remaining is detected', async () => {
  const f = await fixture();
  let r = await withCorruption((c) => c.query(`UPDATE debts SET status = 'paid', settled_at = NOW() WHERE id = $1`, [f.debt.id]));
  assert.ok(has(r, 'standalone_debt', f.debt.id));
  r = await withCorruption((c) => c.query('UPDATE debts SET amount = 1 WHERE id = $1', [f.debt.id]));
  assert.ok(has(r, 'standalone_debt', f.debt.id), 'overpaid');
});

test('(5) cashout expected drift and a payment covered by two live cashouts are detected', async () => {
  const f = await fixture();
  let r = await withCorruption((c) => c.query('UPDATE cashouts SET expected_amount = expected_amount + 1 WHERE id = $1', [f.co1.id]));
  assert.ok(has(r, 'cashout_expected', f.co1.id));
  r = await withCorruption((c) => c.query('UPDATE cashouts SET covered_payment_ids = covered_payment_ids || $1::int WHERE id = $2', [f.p1.id, f.co2.id]));
  assert.ok(has(r, 'cashout_double_cover', f.p1.id));
});

test('(6) conversion link to a non-real payment is detected', async () => {
  const f = await fixture();
  const r = await withCorruption((c) => c.query(
    `UPDATE payments SET converted_by_payment_id = $1, status = 'reversed', reversed_at = NOW(), reversed_by = 1, reversed_reason = 'x' WHERE id = $2`, [f.rev.id, f.marked.id]));
  assert.ok(has(r, 'conversion_link', f.marked.id));
});

test('(7) ZAAD attempts stuck pending > 10 min or unknown are detected', async () => {
  const f = await fixture();
  const r = await withCorruption(async (c) => {
    await c.query(`INSERT INTO portal_zaad_attempts (customer_id, invoice_id, amount, currency, status, created_at) VALUES ($1,$2,5,'USD','pending', NOW() - INTERVAL '11 minutes')`, [f.w.custA.id, f.inv4.id]);
    await c.query(`INSERT INTO portal_zaad_attempts (customer_id, invoice_id, amount, currency, status) VALUES ($1,$2,5,'USD','unknown')`, [f.w.custA.id, f.inv4.id]);
  });
  const mine = r.violations.filter((v) => v.check === 'zaad_stuck' && v.data && v.data.invoice_id === f.inv4.id);
  assert.deepEqual(mine.map((v) => v.data.status).sort(), ['pending', 'unknown']);
  // a fresh pending attempt (< 10 min) is not flagged
  const r2 = await withCorruption((c) => c.query(`INSERT INTO portal_zaad_attempts (customer_id, invoice_id, amount, currency, status) VALUES ($1,$2,5,'USD','pending')`, [f.w.custA.id, f.inv4.id]));
  assert.equal(r2.violations.filter((v) => v.check === 'zaad_stuck' && v.data && v.data.invoice_id === f.inv4.id).length, 0);
});

test('(8) verified deposits above the approved cash are detected', async () => {
  const f = await fixture();
  const r = await withCorruption((c) => c.query('UPDATE cashout_deposits SET amount = amount + 100 WHERE id = $1', [f.dep.id]));
  assert.ok(has(r, 'deposit_excess', f.co1.id));
});

test('endpoint: admin only; GET returns the stored run, POST re-runs it', async () => {
  const f = await fixture();
  assert.equal((await api('GET', '/admin/integrity', { token: f.w.tokens.gudoomiye })).status, 403);
  assert.equal((await api('POST', '/admin/integrity', { token: f.w.tokens.head })).status, 403);
  const post = await api('POST', '/admin/integrity', { token: f.w.tokens.admin });
  assert.equal(post.status, 200);
  assert.equal(typeof post.data.count, 'number');
  assert.ok(Array.isArray(post.data.violations));
  assert.ok(post.data.checks.cashouts);
  const get = await api('GET', '/admin/integrity', { token: f.w.tokens.admin });
  assert.equal(get.status, 200);
  assert.equal(get.data.hash, post.data.hash);
});

test('monitor: notifies admins only when the violation set changes', async () => {
  const f = await fixture();
  const notes = async () => Number((await db.query(`SELECT COUNT(*) FROM v2_staff_notifications n JOIN v2_users u ON u.id = n.recipient_id WHERE n.event_type = 'money.integrity' AND u.username = 't_admin'`)).rows[0].count);
  await mi.checkAndNotify();
  const base = await notes();
  assert.equal((await mi.checkAndNotify()).notified, 0, 'same set -> no notification');
  assert.equal(await notes(), base);
  // a new violation changes the set -> one notification per admin
  const att = await db.query(`INSERT INTO portal_zaad_attempts (customer_id, invoice_id, amount, currency, status) VALUES ($1,$2,5,'USD','unknown') RETURNING id`, [f.w.custA.id, f.inv4.id]);
  const changed = await mi.checkAndNotify();
  assert.ok(changed.notified >= 1);
  assert.equal(await notes(), base + 1);
  assert.equal((await mi.checkAndNotify()).notified, 0, 'unchanged again');
  // resolving it changes the set back -> notified once more
  await db.query(`UPDATE portal_zaad_attempts SET status = 'failed' WHERE id = $1`, [att.rows[0].id]);
  assert.ok((await mi.checkAndNotify()).notified >= 1);
  assert.equal((await mi.checkAndNotify()).notified, 0);
});
