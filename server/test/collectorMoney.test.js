const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { api, db, setupWorld, insertUser, tokenFor, freeMagicPhone } = require('./helpers');

// Collector money chain, phase 1 — collector field collection:
// ownership, sizing / precision, idempotent replay, debts, reference rules,
// ZAAD push guards, receipt scoping, my-collections totals, role walls,
// rate limit, company-timezone day boundaries, "collectors holding cash".
const ALL_DAYS = ['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'];
let seq = 0;
const uniq = () => `${Date.now().toString().slice(-6)}${++seq}`;
const uuid = () => crypto.randomUUID();

let todayCache = null;
async function today(w) {
  if (todayCache) return todayCache;
  const r = await api('GET', '/daily-lists', { token: w.tokens.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  todayCache = r.data.today;
  return todayCache;
}
async function ensureRate(w) {
  let r = (await db.query('SELECT rate FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1')).rows[0];
  if (!r) {
    assert.equal((await api('POST', '/exchange-rates', { token: w.tokens.admin, body: { rate: 10000 } })).status, 201);
    r = { rate: 10000 };
  }
  return Number(r.rate);
}

// A Sub Zone with its own collector (user + employee), N customers, and
// today's auto list generated (task assigned to that collector).
async function mkSubZone(w, n = 2) {
  const k = uniq();
  const username = 'cm_col_' + k;
  const uid = await insertUser(username, 'collector', w.zoneA.name);
  const emp = (await db.query(
    `INSERT INTO employees (name, employee_type, collector_type, phone, zone_id, user_id) VALUES ($1,'collector','residential',$2,$3,$4) RETURNING id`,
    ['CM ' + username, '0653' + String(uid).padStart(6, '0'), w.zoneA.id, uid])).rows[0].id;
  const g = await api('POST', '/groups', { token: w.tokens.admin, body: { zone_id: w.zoneA.id, code: 'CMG' + k, name: 'CM Group ' + k } });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const r = await api('POST', '/routes', { token: w.tokens.admin, body: { group_id: g.data.id, code: 'CMR' + k, name: 'CM Sub ' + k, work_days: ALL_DAYS, collector_user_id: uid } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const sz = { group: g.data, route: r.data, col: { uid, emp, username } };
  sz.custs = [];
  for (let i = 0; i < n; i++) sz.custs.push(await mkCust(w, sz));
  const t = await today(w);
  const run = await api('POST', '/daily-lists/run', { token: w.tokens.admin, body: { date: t } });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  sz.batch = (await db.query(`SELECT * FROM batches WHERE auto_generated AND route_id = $1 AND start_date = $2::date ORDER BY id`, [r.data.id, t])).rows[0];
  assert.ok(sz.batch, 'list generated');
  sz.token = await tokenFor(username);
  return sz;
}
async function mkCust(w, sz, phone) {
  const k = uniq();
  const r = await api('POST', '/customers', { token: w.tokens.admin, body: {
    customer_type: 'residential', name: 'CMCust ' + k, phone: phone || '0654' + k.slice(-6).padStart(6, '0'), zone_id: w.zoneA.id, door_number: '7' + k, fee: 5 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await db.query('UPDATE customers SET group_id = $1, route_id = $2 WHERE id = $3', [sz.group.id, sz.route.id, r.data.id]);
  return r.data;
}
async function invoice(w, cust, total, currency = 'USD') {
  const r = await api('POST', '/invoices', { token: w.tokens.admin, body: { customer_id: cust.id, invoice_total: total, currency } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}
const pay = (token, body) => api('POST', '/collection-sync/payments', { token, body: { action_uuid: uuid(), method: 'cash', ...body } });
const replay = (token, actions) => api('POST', '/collection-sync/replay', { token, body: { actions } });
const payAction = (body) => ({ action_type: 'payment.record', action_uuid: uuid(), method: 'cash', captured_at: new Date().toISOString(), ...body });
const paymentsOf = async (where, params) => (await db.query(`SELECT * FROM payments WHERE ${where} ORDER BY id`, params)).rows;

test('collector payment: own list customer ok, receipt, channel/cashier_id; other customer NOT_YOUR_CUSTOMER', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w);
  const inv = await invoice(w, sz.custs[0], 10);
  const r = await pay(sz.token, { invoice_id: inv.id, amount: 4, currency: 'USD' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.meta.outcome, 'accepted');
  assert.match(r.data.receipt_number, /^R-\d+$/);
  assert.equal(r.data.customer.id, sz.custs[0].id);
  assert.equal(r.data.amount, 4);
  assert.equal(r.data.method, 'cash');
  assert.deepEqual(r.data.remaining, { amount: 6, currency: 'USD' });
  assert.equal(r.data.collector_name, sz.col.username);
  const [p] = await paymentsOf('id = $1', [r.data.payment_id]);
  assert.equal(p.cashier_id, sz.col.uid);
  assert.equal(p.channel, 'collector');
  assert.equal(p.status, 'recorded');
  assert.ok(p.client_action_uuid);
  // auto debt mirrors the remaining part, exactly like a Billing partial payment
  const d = (await db.query(`SELECT * FROM debts WHERE invoice_id = $1 AND source = 'auto_invoice'`, [inv.id])).rows[0];
  assert.equal(Number(d.amount), 6);

  // another district's customer, and another Sub Zone's customer
  const other = await invoice(w, w.custB, 10);
  const r2 = await pay(sz.token, { invoice_id: other.id, amount: 1, currency: 'USD' });
  assert.equal(r2.status, 403, JSON.stringify(r2.body));
  assert.equal(r2.body.error.code, 'NOT_YOUR_CUSTOMER');
  const sz2 = await mkSubZone(w, 1);
  const inv2 = await invoice(w, sz2.custs[0], 10);
  const r3 = await pay(sz.token, { invoice_id: inv2.id, amount: 1, currency: 'USD' });
  assert.equal(r3.status, 403);
  assert.equal((await paymentsOf('invoice_id = ANY($1::int[])', [[other.id, inv2.id]])).length, 0);
  const audit = await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'collector.payment_rejected' AND actor_id = $1 AND after_data->>'code' = 'NOT_YOUR_CUSTOMER'`, [sz.col.uid]);
  assert.ok(audit.rows.length >= 2);
  const rec = await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'collector.payment_recorded' AND entity_id = $1`, [r.data.payment_id]);
  assert.equal(rec.rows.length, 1);
  // unknown invoice -> the same 403 as "not yours" (ids cannot be enumerated); bad input -> 400
  const unknown = await pay(sz.token, { invoice_id: 2147480000, amount: 1, currency: 'USD' });
  assert.equal(unknown.status, 403);
  assert.equal(unknown.body.error.code, 'NOT_YOUR_CUSTOMER');
  const unknownDebt = await pay(sz.token, { debt_id: 2147480000, amount: 1, currency: 'USD' });
  assert.equal(unknownDebt.status, 403);
  assert.equal(unknownDebt.body.error.code, 'NOT_YOUR_CUSTOMER');
  assert.equal((await pay(sz.token, { invoice_id: inv.id, debt_id: 1, amount: 1, currency: 'USD' })).status, 400);
  assert.equal((await pay(sz.token, { invoice_id: inv.id, amount: 'abc', currency: 'USD' })).status, 400);
  assert.equal((await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'EUR' })).status, 400);
  assert.equal((await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD', method: 'debt' })).status, 400);
  assert.equal((await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD', action_uuid: 'nope' })).status, 400);
});

test('ownership: Sub Zone fallback, route reassignment keeps the open list, reassigned batch loses it', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  // A customer added to his Sub Zone AFTER the list was generated: not on any
  // batch, still his (rule b).
  const late = await mkCust(w, sz);
  const onList = await db.query('SELECT 1 FROM batch_customers WHERE customer_id = $1', [late.id]);
  assert.equal(onList.rows.length, 0);
  const invLate = await invoice(w, late, 5);
  assert.equal((await pay(sz.token, { invoice_id: invLate.id, amount: 5, currency: 'USD' })).status, 201);

  // Sub Zone handed to another collector: the list customer is still his
  // through the open batch (rule a), the late customer is not any more.
  const otherUid = await insertUser('cm_other_' + uniq(), 'collector', w.zoneA.name);
  await db.query('UPDATE routes SET collector_user_id = $1 WHERE id = $2', [otherUid, sz.route.id]);
  const invList = await invoice(w, sz.custs[0], 9);
  assert.equal((await pay(sz.token, { invoice_id: invList.id, amount: 1, currency: 'USD' })).status, 201);
  const invLate2 = await invoice(w, late, 3);
  const lost = await pay(sz.token, { invoice_id: invLate2.id, amount: 1, currency: 'USD' });
  assert.equal(lost.status, 403);
  assert.equal(lost.body.error.code, 'NOT_YOUR_CUSTOMER');

  // The batch is reassigned to another collector's employee: no longer his.
  const otherEmp = (await db.query(
    `INSERT INTO employees (name, employee_type, collector_type, phone, zone_id, user_id) VALUES ('CM other','collector','residential',$1,$2,$3) RETURNING id`,
    ['0655' + String(otherUid).padStart(6, '0'), w.zoneA.id, otherUid])).rows[0].id;
  await db.query(`UPDATE task_resources SET resource_id = $1 WHERE resource_type = 'collector' AND resource_id = $2 AND task_id IN (SELECT id FROM tasks WHERE batch_id = $3)`, [otherEmp, sz.col.emp, sz.batch.id]);
  const gone = await pay(sz.token, { invoice_id: invList.id, amount: 1, currency: 'USD' });
  assert.equal(gone.status, 403);
  // the new collector owns it now
  const otherToken = await tokenFor((await db.query('SELECT username FROM v2_users WHERE id = $1', [otherUid])).rows[0].username);
  assert.equal((await pay(otherToken, { invoice_id: invList.id, amount: 1, currency: 'USD' })).status, 201);

  // A closed batch no longer grants ownership either.
  const sz3 = await mkSubZone(w, 1);
  await db.query('UPDATE routes SET collector_user_id = NULL WHERE id = $1', [sz3.route.id]);
  const inv3 = await invoice(w, sz3.custs[0], 4);
  assert.equal((await pay(sz3.token, { invoice_id: inv3.id, amount: 1, currency: 'USD' })).status, 201);
  await db.query(`UPDATE batches SET status = 'completed' WHERE id = $1`, [sz3.batch.id]);
  assert.equal((await pay(sz3.token, { invoice_id: inv3.id, amount: 1, currency: 'USD' })).status, 403);
});

test('sizing: overpayment, cents, SLSH whole numbers, cross-currency, already paid, voided', async () => {
  const w = await setupWorld();
  const rate = await ensureRate(w);
  const sz = await mkSubZone(w, 1);
  const c = sz.custs[0];
  const usd = await invoice(w, c, 10);
  const over = await pay(sz.token, { invoice_id: usd.id, amount: 12, currency: 'USD' });
  assert.equal(over.status, 409);
  assert.equal(over.body.error.code, 'OVERPAYMENT');
  assert.match(over.body.error.message, /Outstanding: \$10\.00/);
  assert.equal((await pay(sz.token, { invoice_id: usd.id, amount: 1.001, currency: 'USD' })).status, 400);
  assert.equal((await pay(sz.token, { invoice_id: usd.id, amount: 9.99, currency: 'USD' })).status, 201);
  assert.equal((await pay(sz.token, { invoice_id: usd.id, amount: 0.01, currency: 'USD' })).status, 201);
  const paid = await pay(sz.token, { invoice_id: usd.id, amount: 1, currency: 'USD' });
  assert.equal(paid.status, 409);
  assert.equal(paid.body.error.code, 'ALREADY_PAID');

  const slsh = await invoice(w, c, 50000, 'SLSH');
  const frac = await pay(sz.token, { invoice_id: slsh.id, amount: 100.5, currency: 'SLSH' });
  assert.equal(frac.status, 400);
  assert.match(frac.body.error.message, /whole numbers/);
  assert.equal((await pay(sz.token, { invoice_id: slsh.id, amount: 50001, currency: 'SLSH' })).body.error.code, 'OVERPAYMENT');
  assert.equal((await pay(sz.token, { invoice_id: slsh.id, amount: 20000, currency: 'SLSH' })).status, 201);
  // USD on the SLSH invoice: converted at the current rate (Billing rule).
  const usdOnSlsh = Math.floor((30000 / rate) * 100) / 100;
  const cross = await pay(sz.token, { invoice_id: slsh.id, amount: usdOnSlsh, currency: 'USD' });
  assert.equal(cross.status, 201, JSON.stringify(cross.body));
  assert.equal(cross.data.remaining.currency, 'SLSH');

  const voided = await invoice(w, c, 3);
  assert.equal((await api('PUT', `/invoices/${voided.id}/void`, { token: w.tokens.admin, body: { reason: 'test void' } })).status, 200);
  const v = await pay(sz.token, { invoice_id: voided.id, amount: 1, currency: 'USD' });
  assert.equal(v.status, 409);
  assert.equal(v.body.error.code, 'INVOICE_VOIDED');
});

test('idempotency: same action uuid replayed, online retry, concurrent duplicates, mismatched target', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const inv = await invoice(w, sz.custs[0], 20);
  const a = payAction({ invoice_id: inv.id, amount: 3, currency: 'USD' });
  const r1 = await replay(sz.token, [a]);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.results[0].outcome, 'accepted', JSON.stringify(r1.body));
  const pid = r1.body.results[0].data.payment_id;
  const r2 = await replay(sz.token, [a]);
  assert.equal(r2.body.results[0].outcome, 'already_applied');
  assert.equal(r2.body.results[0].data.payment_id, pid);
  const online = await pay(sz.token, { ...a, action_type: undefined });
  assert.equal(online.status, 200);
  assert.equal(online.body.meta.outcome, 'already_applied');
  assert.equal(online.data.payment_id, pid);
  assert.equal((await paymentsOf('client_action_uuid = $1', [a.action_uuid])).length, 1);
  // captured_at stored for an offline (replayed) payment, never for an online one
  assert.ok((await paymentsOf('id = $1', [pid]))[0].client_captured_at);
  const onl = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD', captured_at: new Date().toISOString() });
  assert.equal(onl.status, 201);
  assert.equal((await paymentsOf('id = $1', [onl.data.payment_id]))[0].client_captured_at, null);

  // 6 concurrent submissions of one action (replay + online) -> one payment.
  const b = payAction({ invoice_id: inv.id, amount: 2, currency: 'USD' });
  const results = await Promise.all([
    replay(sz.token, [b]), replay(sz.token, [b]), replay(sz.token, [b]),
    pay(sz.token, { ...b }), pay(sz.token, { ...b }), pay(sz.token, { ...b }),
  ]);
  const rows = await paymentsOf('client_action_uuid = $1', [b.action_uuid]);
  assert.equal(rows.length, 1, JSON.stringify(results.map((x) => x.body)));
  for (const x of results) {
    const out = x.body.results ? x.body.results[0].outcome : x.body.meta.outcome;
    assert.ok(['accepted', 'already_applied'].includes(out), JSON.stringify(x.body));
  }
  // Same uuid, different target -> refused, nothing recorded.
  const inv2 = await invoice(w, sz.custs[0], 5);
  const mm = await pay(sz.token, { ...a, invoice_id: inv2.id });
  assert.equal(mm.status, 409);
  assert.equal(mm.body.error.code, 'IDEMPOTENCY_MISMATCH');
  // ... and so is any other difference: amount, currency, method, reference.
  for (const diff of [{ amount: 4 }, { currency: 'SLSH', amount: 3 }, { method: 'edahab', reference_code: 'EDX-' + uniq() }, { method: 'cash', reference_code: 'X1' }]) {
    const r = await pay(sz.token, { ...a, action_type: undefined, ...diff });
    assert.equal(r.status, 409, JSON.stringify(diff));
    assert.equal(r.body.error.code, 'IDEMPOTENCY_MISMATCH', JSON.stringify(diff));
  }
  // Another user replaying the same uuid never sees the first collector's payment.
  const sz2 = await mkSubZone(w, 1);
  const foreign = await replay(sz2.token, [a]);
  assert.equal(foreign.body.results[0].outcome, 'rejected_invalid_state');
  assert.equal(foreign.body.results[0].code, 'NOT_YOUR_CUSTOMER');
  assert.ok(!foreign.body.results[0].data, 'never the first collector\'s receipt');
  // Replay rejections are terminal (retryable false) and carry a code.
  const big = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 999, currency: 'USD' })]);
  assert.equal(big.body.results[0].outcome, 'rejected_invalid_state');
  assert.equal(big.body.results[0].retryable, false);
  assert.equal(big.body.results[0].code, 'OVERPAYMENT');
  const badAction = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: -1, currency: 'USD' })]);
  assert.equal(badAction.body.results[0].code, 'VALIDATION');
});

test('debts: standalone debt collected in parts, invoice-linked auto debt collected through its invoice', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const c = sz.custs[0];
  const d = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: c.id, amount: 12, currency: 'USD', description: 'old balance' } });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  const p1 = await pay(sz.token, { debt_id: d.data.id, amount: 5, currency: 'USD' });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  assert.equal(p1.data.target.type, 'debt');
  assert.deepEqual(p1.data.remaining, { amount: 7, currency: 'USD' });
  assert.equal((await pay(sz.token, { debt_id: d.data.id, amount: 8, currency: 'USD' })).body.error.code, 'OVERPAYMENT');
  assert.equal((await pay(sz.token, { debt_id: d.data.id, amount: 7, currency: 'USD', method: 'edahab', reference_code: 'ED-' + uniq() })).status, 201);
  assert.equal((await db.query('SELECT status FROM debts WHERE id = $1', [d.data.id])).rows[0].status, 'paid');
  const again = await pay(sz.token, { debt_id: d.data.id, amount: 1, currency: 'USD' });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'ALREADY_PAID');
  const rows = await paymentsOf('debt_id = $1', [d.data.id]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.channel === 'collector' && r.cashier_id === sz.col.uid && r.invoice_id === null));

  // Invoice-linked: a Billing partial payment creates the auto debt; the
  // collector collects the debt, which settles it and pays the invoice.
  const inv = await invoice(w, c, 20);
  assert.equal((await api('POST', '/payments', { token: w.tokens.admin, body: { invoice_id: inv.id, amount: 5, currency: 'USD', method: 'cash' } })).status, 201);
  const auto = (await db.query(`SELECT * FROM debts WHERE invoice_id = $1 AND source = 'auto_invoice' AND status = 'unpaid'`, [inv.id])).rows[0];
  assert.equal(Number(auto.amount), 15);
  // my-assignments shows that money ONCE (as the debt, not also the invoice)
  const ma = await api('GET', '/collection-sync/my-assignments', { token: sz.token });
  const mc = ma.data.batches.flatMap((b) => b.customers).find((x) => x.customer_id === c.id);
  assert.ok(mc.money.debts.some((x) => x.id === auto.id && x.remaining === 15 && x.invoice_number === inv.invoice_number));
  assert.ok(!mc.money.invoices.some((x) => x.id === inv.id));
  assert.equal(mc.money.customer_total_due.USD, 15);
  const col = await pay(sz.token, { debt_id: auto.id, amount: 15, currency: 'USD' });
  assert.equal(col.status, 201, JSON.stringify(col.body));
  const [cp] = await paymentsOf('id = $1', [col.data.payment_id]);
  assert.equal(cp.invoice_id, inv.id);
  assert.equal(cp.collected_via_debt_id, auto.id);
  assert.equal((await db.query('SELECT status FROM debts WHERE id = $1', [auto.id])).rows[0].status, 'paid');
  assert.equal((await db.query('SELECT status FROM invoices WHERE id = $1', [inv.id])).rows[0].status, 'paid');
  // A manual debt linked to an invoice is not collectable in the field.
  const inv3 = await invoice(w, c, 4);
  const manual = (await db.query(`INSERT INTO debts (customer_id, invoice_id, amount, currency, status, source, created_by) VALUES ($1,$2,4,'USD','unpaid','manual',NULL) RETURNING id`, [c.id, inv3.id])).rows[0];
  assert.equal((await pay(sz.token, { debt_id: manual.id, amount: 1, currency: 'USD' })).body.error.code, 'MANUAL_INVOICE_DEBT');
  // Other customer's debt -> NOT_YOUR_CUSTOMER
  const dB = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: w.custB.id, amount: 3, currency: 'USD' } });
  assert.equal((await pay(sz.token, { debt_id: dB.data.id, amount: 1, currency: 'USD' })).body.error.code, 'NOT_YOUR_CUSTOMER');
});

test('eDahab / ZAAD manual need their transaction code, which is unique per method', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const inv = await invoice(w, sz.custs[0], 50);
  for (const method of ['edahab', 'zaad']) {
    const noRef = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD', method });
    assert.equal(noRef.status, 400);
    assert.match(noRef.body.error.message, /reference_code/);
    const ref = `${method.toUpperCase()}-${uniq()}`;
    const ok = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD', method, reference_code: ref });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.data.reference_code, ref);
    const dup = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD', method, reference_code: ref });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'DUPLICATE_REFERENCE');
    // A cashier's Billing payment with the same code is the same duplicate.
    const dupReplay = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 1, currency: 'USD', method, reference_code: ref })]);
    assert.equal(dupReplay.body.results[0].code, 'DUPLICATE_REFERENCE');
  }
  assert.equal((await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD', method: 'zaad', reference_code: 'bad ref <script>' })).status, 400);
});

test('ZAAD push: stub approval, in-flight guard, unknown outcome blocks resend, ownership, standalone debt refused', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const c = sz.custs[0];
  const zaad = (body) => api('POST', '/collection-sync/payments/zaad-request', { token: sz.token, body });
  // The push may only target one of the customer's own numbers: register
  // the stub-gateway phone as the customer's alternate phone first.
  const reg = async (kind) => { const ph = await freeMagicPhone(kind); await db.query('UPDATE customers SET alternate_phone = $1 WHERE id = $2', [ph, c.id]); return ph; };

  const inv = await invoice(w, c, 10);
  const ok = await zaad({ invoice_id: inv.id, amount: 4, currency: 'USD', phone: await reg('01') });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const [p] = await paymentsOf('id = $1', [ok.data.id]);
  assert.equal(p.method, 'zaad');
  assert.equal(p.channel, 'collector');
  assert.equal(p.cashier_id, sz.col.uid);
  const att = (await db.query('SELECT * FROM portal_zaad_attempts WHERE payment_id = $1', [p.id])).rows[0];
  assert.equal(att.source, 'staff');
  assert.equal(att.staff_user_id, sz.col.uid);
  assert.equal(att.status, 'ok');
  const receipt = await api('GET', `/collection-sync/payments/${p.id}/receipt`, { token: sz.token });
  assert.equal(receipt.status, 200);
  assert.equal(receipt.data.method, 'zaad');
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'collector.zaad_requested' AND entity_id = $1`, [p.id])).rows.length, 1);

  // overpaying push never reaches the gateway
  const over = await zaad({ invoice_id: inv.id, amount: 50, currency: 'USD', phone: await reg('01') });
  assert.equal(over.status, 409);
  assert.equal(over.body.error.code, 'OVERPAYMENT');

  // In flight: two concurrent pushes on one invoice -> one wins, one ZAAD_IN_PROGRESS.
  const inv2 = await invoice(w, c, 10);
  const slowPhone = await reg('03');
  const [x, y] = await Promise.all([
    zaad({ invoice_id: inv2.id, amount: 2, currency: 'USD', phone: slowPhone }),
    new Promise((r) => setTimeout(r, 200)).then(() => zaad({ invoice_id: inv2.id, amount: 2, currency: 'USD', phone: slowPhone })),
  ]);
  assert.deepEqual([x.status, y.status].sort(), [201, 409]);
  assert.equal([x, y].find((z) => z.status === 409).body.error.code, 'ZAAD_IN_PROGRESS');

  // Unknown outcome -> 504, then the invoice is blocked (never resend).
  const inv3 = await invoice(w, c, 10);
  const unk = await zaad({ invoice_id: inv3.id, amount: 2, currency: 'USD', phone: await reg('05') });
  assert.equal(unk.status, 504);
  assert.equal(unk.body.error.code, 'ZAAD_UNKNOWN');
  const blocked = await zaad({ invoice_id: inv3.id, amount: 2, currency: 'USD', phone: await reg('01') });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'PAYMENT_UNCONFIRMED');
  const note = await db.query(`SELECT body FROM v2_staff_notifications WHERE event_type = 'payment.zaad_reconciliation' AND body LIKE $1`, [`%${sz.col.username}%`]);
  assert.ok(note.rows.length >= 1, 'admins notified of the unknown outcome');

  // Not his customer: refused before any gateway call / attempt row.
  const invB = await invoice(w, w.custB, 10);
  const nb = await zaad({ invoice_id: invB.id, amount: 1, currency: 'USD', phone: await freeMagicPhone('01') });
  assert.equal(nb.status, 403);
  assert.equal(nb.body.error.code, 'NOT_YOUR_CUSTOMER');
  assert.equal((await db.query('SELECT 1 FROM portal_zaad_attempts WHERE invoice_id = $1', [invB.id])).rows.length, 0);

  // Auto debt -> collected via its invoice; standalone debt -> refused.
  const invD = await invoice(w, c, 10);
  assert.equal((await api('POST', '/payments', { token: w.tokens.admin, body: { invoice_id: invD.id, amount: 4, currency: 'USD', method: 'cash' } })).status, 201);
  const auto = (await db.query(`SELECT id FROM debts WHERE invoice_id = $1 AND source = 'auto_invoice' AND status = 'unpaid'`, [invD.id])).rows[0];
  const viaDebt = await zaad({ debt_id: auto.id, amount: 6, currency: 'USD', phone: await reg('01') });
  assert.equal(viaDebt.status, 201, JSON.stringify(viaDebt.body));
  assert.equal((await db.query('SELECT status FROM debts WHERE id = $1', [auto.id])).rows[0].status, 'paid');
  const sd = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: c.id, amount: 3, currency: 'USD' } });
  const sdz = await zaad({ debt_id: sd.data.id, amount: 1, currency: 'USD', phone: await reg('01') });
  assert.equal(sdz.status, 409);
  assert.equal(sdz.body.error.code, 'ZAAD_NOT_AVAILABLE');
  assert.equal((await zaad({ invoice_id: inv.id, amount: 1, currency: 'USD', phone: '12' })).status, 400);
});

test('receipt and my-collections are scoped to the caller; totals equal Transactions / moneyReceived; reversal handled', async () => {
  const w = await setupWorld();
  const rate = await ensureRate(w);
  const sz = await mkSubZone(w, 2);
  const sz2 = await mkSubZone(w, 1);
  const i1 = await invoice(w, sz.custs[0], 30);
  const i2 = await invoice(w, sz.custs[1], 100000, 'SLSH');
  const a = await pay(sz.token, { invoice_id: i1.id, amount: 10, currency: 'USD' });
  const b = await pay(sz.token, { invoice_id: i1.id, amount: 5, currency: 'USD', method: 'edahab', reference_code: 'EDR-' + uniq() });
  const c = await pay(sz.token, { invoice_id: i2.id, amount: 20000, currency: 'SLSH' });
  const d = await pay(sz.token, { invoice_id: i1.id, amount: 2, currency: 'USD' });
  for (const r of [a, b, c, d]) assert.equal(r.status, 201, JSON.stringify(r.body));

  // receipts: own -> 200, someone else's -> 404, Billing payment -> 404
  assert.equal((await api('GET', `/collection-sync/payments/${a.data.payment_id}/receipt`, { token: sz.token })).status, 200);
  assert.equal((await api('GET', `/collection-sync/payments/${a.data.payment_id}/receipt`, { token: sz2.token })).status, 404);
  const billing = await api('POST', '/payments', { token: w.tokens.admin, body: { invoice_id: i1.id, amount: 1, currency: 'USD', method: 'cash' } });
  assert.equal((await api('GET', `/collection-sync/payments/${billing.data.id}/receipt`, { token: w.tokens.admin })).status, 404);
  assert.equal((await api('GET', '/collection-sync/payments/abc/receipt', { token: sz.token })).status, 404);

  // Admin reverses one: listed as reversed, out of every money total.
  assert.equal((await api('PUT', `/payments/${d.data.payment_id}/reverse`, { token: w.tokens.admin, body: { reason: 'entered twice' } })).status, 200);

  const mine = await api('GET', '/collection-sync/my-collections', { token: sz.token });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  const t = await today(w);
  assert.equal(mine.data.date, t);
  assert.equal(mine.data.payments.length, 4);
  assert.equal(mine.data.payments.find((p) => p.id === d.data.payment_id).status, 'reversed');
  assert.deepEqual(mine.data.totals.by_currency, { USD: 15, SLSH: 20000 });
  assert.equal(mine.data.totals.count, 3);
  assert.equal(mine.data.totals.reversed_count, 1);
  assert.deepEqual(mine.data.totals.by_method.USD, { cash: 10, zaad: 0, edahab: 5 });
  assert.deepEqual(mine.data.totals.by_method.SLSH, { cash: 20000, zaad: 0, edahab: 0 });
  assert.deepEqual(mine.data.to_hand_over.cash, { USD: 10, SLSH: 20000 });
  assert.deepEqual(mine.data.to_hand_over.electronic, { USD: 5, SLSH: 0 });
  // The other collector sees none of it.
  const theirs = await api('GET', '/collection-sync/my-collections', { token: sz2.token });
  assert.equal(theirs.data.payments.length, 0);
  assert.equal(theirs.data.to_hand_over.count, 0);

  // Equal to Transactions (admin, channel=collector, today) for this collector.
  const tx = await api('GET', `/payments/transactions?channel=collector&date_from=${t}&date_to=${t}&page_size=100`, { token: w.tokens.admin });
  assert.equal(tx.status, 200, JSON.stringify(tx.body));
  const own = tx.data.filter((r) => r.cashier_id === sz.col.uid);
  assert.equal(own.length, 4);
  const sum = { USD: 0, SLSH: 0 };
  for (const r of own) if (r.status === 'recorded' && r.method !== 'debt') sum[r.currency] += Number(r.amount);
  assert.deepEqual(sum, mine.data.totals.by_currency);
  const staffOnly = await api('GET', `/payments/transactions?channel=staff&date_from=${t}&date_to=${t}&page_size=100`, { token: w.tokens.admin });
  assert.ok(!staffOnly.data.some((r) => r.cashier_id === sz.col.uid));
  const csv = await fetch(`${process.env.TEST_BASE}/api/v2/payments/transactions.csv?channel=collector&date_from=${t}&date_to=${t}`, { headers: { Authorization: 'Bearer ' + w.tokens.admin } });
  assert.match(await csv.text(), /Collector \(field\)/);
  // Reports revenue / Dashboard / cashout panels keep working with collector rows.
  assert.equal((await api('GET', `/reports/revenue?date_from=${t}&date_to=${t}`, { token: w.tokens.admin })).status, 200);
  assert.equal((await api('GET', '/cashouts/uncovered', { token: w.tokens.admin })).status, 200);
  assert.equal((await api('GET', '/dashboard/summary', { token: w.tokens.admin })).status, 200);
  assert.ok(rate > 0);

  // Bad date
  assert.equal((await api('GET', '/collection-sync/my-collections?date=2026-13-40', { token: sz.token })).status, 400);
});

test('company-timezone day boundaries for my-collections', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const inv = await invoice(w, sz.custs[0], 30);
  const a = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' });
  const b = await pay(sz.token, { invoice_id: inv.id, amount: 2, currency: 'USD' });
  const mine = await api('GET', '/collection-sync/my-collections', { token: sz.token });
  const tz = mine.data.timezone;
  const t = mine.data.date;
  const y = new Date(t + 'T00:00:00Z'); y.setUTCDate(y.getUTCDate() - 1);
  const yesterday = y.toISOString().slice(0, 10);
  // a: one second before local midnight (yesterday); b: exactly local midnight (today).
  await db.query(`UPDATE payments SET created_at = (((($1)::date)::timestamp AT TIME ZONE $2) - interval '1 second')::timestamp WHERE id = $3`, [t, tz, a.data.payment_id]);
  await db.query(`UPDATE payments SET created_at = ((($1)::date)::timestamp AT TIME ZONE $2)::timestamp WHERE id = $3`, [t, tz, b.data.payment_id]);
  const tday = await api('GET', `/collection-sync/my-collections?date=${t}`, { token: sz.token });
  const yday = await api('GET', `/collection-sync/my-collections?date=${yesterday}`, { token: sz.token });
  assert.deepEqual(tday.data.payments.map((p) => p.id), [b.data.payment_id]);
  assert.deepEqual(yday.data.payments.map((p) => p.id), [a.data.payment_id]);
  assert.equal(tday.data.payments[0].local_time, '00:00');
  assert.equal(yday.data.payments[0].local_time, '23:59');
  // to hand over is not per day: both still un-handed.
  assert.deepEqual(tday.data.to_hand_over.cash, { USD: 3, SLSH: 0 });
});

test('role walls: a collector cannot reach Billing / Transactions / Debts / Cashout / Reports money endpoints', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const inv = await invoice(w, sz.custs[0], 10);
  const p = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' });
  const d = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: sz.custs[0].id, amount: 3, currency: 'USD' } });
  const calls = [
    ['GET', '/payments/transactions'], ['GET', '/payments/transactions/summary'], ['GET', `/payments?invoice_id=${inv.id}`],
    ['POST', '/payments', { invoice_id: inv.id, amount: 1, currency: 'USD', method: 'cash' }],
    ['POST', '/payments/zaad-request', { invoice_id: inv.id, amount: 1, currency: 'USD', phone: '0699010000' }],
    ['PUT', `/payments/${p.data.payment_id}/reverse`, { reason: 'x' }],
    ['GET', '/invoices'], ['POST', '/invoices', { customer_id: sz.custs[0].id, invoice_total: 1 }],
    ['GET', '/debts'], ['POST', `/debts/${d.data.id}/collect`, { amount: 1, currency: 'USD', method: 'cash' }],
    ['GET', '/cashouts'], ['GET', '/cashouts/uncovered'], ['GET', '/cashouts/collectors-holding'],
    ['GET', '/reports/revenue'], ['GET', '/reports/payments-summary'], ['GET', '/reports/financial-summary'],
  ];
  for (const [m, url, body] of calls) {
    const r = await api(m, url, { token: sz.token, body });
    assert.equal(r.status, 403, `${m} ${url} -> ${r.status}`);
  }
  // other roles cannot use the collector money endpoints
  for (const k of ['cashier', 'head', 'gudoomiye']) {
    assert.equal((await pay(w.tokens[k], { invoice_id: inv.id, amount: 1, currency: 'USD' })).status, 403);
    assert.equal((await api('GET', '/collection-sync/my-collections', { token: w.tokens[k] })).status, 403);
  }
  assert.equal((await api('GET', '/collection-sync/my-collections')).status, 401);
});

test('rate limit: per collector, payment attempts per hour; replay gets a retryable outcome', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const inv = await invoice(w, sz.custs[0], 10);
  const LIMIT = 60;
  for (let i = 0; i < LIMIT; i++) {
    const r = await pay(sz.token, { invoice_id: 2147480000 - i, amount: 1, currency: 'USD' });
    assert.equal(r.status, 403, `attempt ${i}`);
  }
  const limited = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error.code, 'RATE_LIMITED');
  const rp = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 1, currency: 'USD' })]);
  assert.equal(rp.body.results[0].outcome, 'technical_error');
  assert.equal(rp.body.results[0].retryable, true);
  assert.equal(rp.body.results[0].code, 'RATE_LIMITED');
  assert.ok(rp.body.results[0].retry_after_sec > 0, 'tells the app when to retry');
  const z = await api('POST', '/collection-sync/payments/zaad-request', { token: sz.token, body: { invoice_id: inv.id, amount: 1, currency: 'USD', phone: await freeMagicPhone('01') } });
  assert.equal(z.status, 429);
  assert.equal((await paymentsOf('invoice_id = $1', [inv.id])).length, 0);
  // another collector is unaffected
  const sz2 = await mkSubZone(w, 1);
  const inv2 = await invoice(w, sz2.custs[0], 10);
  assert.equal((await pay(sz2.token, { invoice_id: inv2.id, amount: 1, currency: 'USD' })).status, 201);
});

test('my-assignments money block, due Sub Zone customers, and collectors holding cash scoping', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 2);
  const i1 = await invoice(w, sz.custs[0], 8);
  const late = await mkCust(w, sz);
  await invoice(w, late, 6);
  const noDue = await mkCust(w, sz);
  await invoice(w, w.custB, 9);
  const ma = await api('GET', '/collection-sync/my-assignments', { token: sz.token });
  assert.equal(ma.status, 200, JSON.stringify(ma.body));
  const listed = ma.data.batches.flatMap((b) => b.customers);
  const c0 = listed.find((x) => x.customer_id === sz.custs[0].id);
  assert.deepEqual(c0.money.invoices.map((x) => [x.id, x.outstanding, x.currency]), [[i1.id, 8, 'USD']]);
  assert.equal(c0.money.customer_total_due.USD, 8);
  const c1 = listed.find((x) => x.customer_id === sz.custs[1].id);
  assert.deepEqual(c1.money, { invoices: [], debts: [], customer_total_due: { USD: 0, SLSH: 0 } });
  assert.deepEqual(ma.data.due_customers.map((x) => x.customer_id), [late.id]);
  assert.equal(ma.data.due_customers[0].money.customer_total_due.USD, 6);
  assert.ok(!ma.data.due_customers.some((x) => x.customer_id === noDue.id || x.customer_id === w.custB.id));
  assert.ok('exchange_rate' in ma.data);

  // Collect, then the holdings list shows the collector to the right people.
  assert.equal((await pay(sz.token, { invoice_id: i1.id, amount: 8, currency: 'USD' })).status, 201);
  const admin = await api('GET', '/cashouts/collectors-holding', { token: w.tokens.admin });
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  const row = admin.data.find((r) => r.collector_id === sz.col.uid);
  assert.deepEqual(row.amounts, { USD: 8, SLSH: 0 });
  assert.deepEqual(row.cash, { USD: 8, SLSH: 0 });
  assert.equal(row.payment_count, 1);
  const mine = await api('GET', '/collection-sync/my-collections', { token: sz.token });
  assert.deepEqual(mine.data.to_hand_over.cash, row.cash);
  assert.ok((await api('GET', '/cashouts/collectors-holding', { token: w.tokens.head })).data.some((r) => r.collector_id === sz.col.uid));
  assert.ok((await api('GET', '/cashouts/collectors-holding', { token: w.tokens.gudoomiye })).data.some((r) => r.collector_id === sz.col.uid));
  // cashier: only when he holds the Sub Zone (or leads the Group)
  assert.ok(!(await api('GET', '/cashouts/collectors-holding', { token: w.tokens.cashier })).data.some((r) => r.collector_id === sz.col.uid));
  await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [w.ids.t_cashier, sz.route.id]);
  assert.ok((await api('GET', '/cashouts/collectors-holding', { token: w.tokens.cashier })).data.some((r) => r.collector_id === sz.col.uid));
  assert.ok(!(await api('GET', '/cashouts/collectors-holding', { token: w.tokens.cashierB })).data.some((r) => r.collector_id === sz.col.uid));
  // a scoped role without a district sees nothing (fail closed)
  await insertUser('cm_gud_nozone', 'gudoomiye', null);
  const nz = await api('GET', '/cashouts/collectors-holding', { token: await tokenFor('cm_gud_nozone') });
  assert.equal(nz.status, 200);
  assert.deepEqual(nz.data, []);
  // The "Not yet cashed out" panel still lists cashier-role users only.
  const unc = await api('GET', '/cashouts/uncovered', { token: w.tokens.admin });
  assert.ok(!unc.data.some((r) => r.cashier_id === sz.col.uid));

  // The money integrity checker finds nothing wrong with collector money.
  const ids = (await paymentsOf('cashier_id = $1', [sz.col.uid])).map((p) => p.id);
  const integ = await api('POST', '/admin/integrity', { token: w.tokens.admin });
  assert.equal(integ.status, 200, JSON.stringify(integ.body));
  assert.ok(!integ.data.violations.some((v) => (v.entity === 'payment' && ids.includes(v.id)) || (v.entity === 'invoice' && v.id === i1.id) || v.check === 'checker_error'),
    JSON.stringify(integ.data.violations.slice(0, 5)));
});

// ---------------------------------------------------------------------
// Security review fix round
// ---------------------------------------------------------------------
const dayShift = (date, n) => { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const noonUtc = (date) => new Date(date + 'T12:00:00Z').toISOString();
const notesFor = async (eventType, recipientId, entityId) => (await db.query(
  'SELECT 1 FROM v2_staff_notifications WHERE event_type = $1 AND recipient_id = $2 AND entity_id = $3', [eventType, recipientId, entityId])).rows.length;

test('P1-1: a rejected offline payment is kept as unapplied (idempotent), counted, notified once, resolvable with a note', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const adminId = (await db.query(`SELECT id FROM v2_users WHERE username = 't_admin'`)).rows[0].id;
  await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [w.ids.t_cashier, sz.route.id]);
  const inv = await invoice(w, sz.custs[0], 10);
  // Paid at the office while the collector was offline -> his replay overpays.
  assert.equal((await api('POST', '/payments', { token: w.tokens.admin, body: { invoice_id: inv.id, amount: 10, currency: 'USD', method: 'cash' } })).status, 201);
  const a = payAction({ invoice_id: inv.id, amount: 6, currency: 'USD' });
  const r1 = await replay(sz.token, [a]);
  const res1 = r1.body.results[0];
  assert.equal(res1.outcome, 'rejected_invalid_state');
  assert.equal(res1.retryable, false);
  assert.equal(res1.code, 'ALREADY_PAID');
  assert.ok(res1.unapplied && res1.unapplied.id, JSON.stringify(res1));
  assert.equal(res1.unapplied.status, 'open');
  const r2 = await replay(sz.token, [a]);
  assert.equal(r2.body.results[0].unapplied.id, res1.unapplied.id);
  const rows = (await db.query('SELECT * FROM field_collections_unapplied WHERE action_uuid = $1', [a.action_uuid])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customer_id, sz.custs[0].id);
  assert.equal(Number(rows[0].amount), 6);
  // notified once: the Sub Zone's cashier and the admins
  assert.equal(await notesFor('collector.unapplied_payment', w.ids.t_cashier, rows[0].id), 1);
  assert.equal(await notesFor('collector.unapplied_payment', adminId, rows[0].id), 1);
  assert.equal(await notesFor('collector.unapplied_payment', w.ids.t_cashier_b, rows[0].id), 0);
  // counted where the money is tracked
  const mine = await api('GET', '/collection-sync/my-collections', { token: sz.token });
  assert.deepEqual(mine.data.to_hand_over.unapplied, { count: 1, by_currency: { USD: 6, SLSH: 0 } });
  const hold = await api('GET', '/cashouts/collectors-holding', { token: w.tokens.admin });
  const row = hold.data.find((x) => x.collector_id === sz.col.uid);
  assert.deepEqual(row.unapplied, { count: 1, amounts: { USD: 6, SLSH: 0 } });
  assert.ok((await api('GET', '/cashouts/collectors-holding', { token: w.tokens.cashier })).data.some((x) => x.collector_id === sz.col.uid));
  assert.ok(!(await api('GET', '/cashouts/collectors-holding', { token: w.tokens.cashierB })).data.some((x) => x.collector_id === sz.col.uid));
  const list = await api('GET', '/cashouts/collector-unapplied', { token: w.tokens.cashier });
  assert.ok(list.data.some((x) => x.id === rows[0].id && x.reject_code === 'ALREADY_PAID'));
  assert.ok(!(await api('GET', '/cashouts/collector-unapplied', { token: w.tokens.cashierB })).data.some((x) => x.id === rows[0].id));
  // resolve: collector / out-of-scope cashier / missing note refused
  const url = `/cashouts/collector-unapplied/${rows[0].id}/resolve`;
  assert.equal((await api('PUT', url, { token: sz.token, body: { note: 'returned to customer' } })).status, 403);
  // phase 2 (review): a cashier never resolves — he receives that money, so he cannot also clear it
  assert.equal((await api('PUT', url, { token: w.tokens.cashierB, body: { note: 'returned to customer' } })).status, 403);
  assert.equal((await api('PUT', url, { token: w.tokens.cashier, body: { note: 'returned to customer' } })).status, 403);
  assert.equal((await api('PUT', url, { token: w.tokens.head, body: { note: 'returned to customer' } })).status, 403);
  assert.equal((await api('PUT', url, { token: w.tokens.gudoomiye, body: { note: 'ok' } })).status, 400);
  const ok = await api('PUT', url, { token: w.tokens.gudoomiye, body: { note: 'Returned the $6 to the customer' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.data.status, 'resolved');
  assert.equal((await api('PUT', url, { token: w.tokens.admin, body: { note: 'again again' } })).status, 409);
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'collector.unapplied_resolved' AND entity_id = $1`, [rows[0].id])).rows.length, 1);
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'collector.payment_unapplied' AND entity_id = $1`, [rows[0].id])).rows.length, 1);
  const after = await api('GET', '/collection-sync/my-collections', { token: sz.token });
  assert.equal(after.data.to_hand_over.unapplied.count, 0);
  // the replayed action is still answered as the same (now resolved) item
  const r3 = await replay(sz.token, [a]);
  assert.deepEqual(r3.body.results[0].unapplied, { id: rows[0].id, status: 'resolved' });
  // an online rejection is NOT stored (the collector sees it on the spot)
  const on = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' });
  assert.equal(on.status, 409);
  assert.equal((await db.query('SELECT 1 FROM field_collections_unapplied WHERE collector_user_id = $1', [sz.col.uid])).rows.length, 1);
  // an invalid-but-readable offline action is kept too; garbage is not
  const badCents = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 1.234, currency: 'USD' })]);
  assert.equal(badCents.body.results[0].code, 'VALIDATION');
  assert.ok(badCents.body.results[0].unapplied);
  const garbage = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 'x', currency: 'USD' })]);
  assert.equal(garbage.body.results[0].unapplied, undefined);
});

test('P1-1: replayed payments use ownership as of the capture day (48 h); online stays strict', async () => {
  const w = await setupWorld();
  const t = await today(w);
  const sz = await mkSubZone(w, 1);
  const c = sz.custs[0];
  await db.query('UPDATE routes SET collector_user_id = NULL WHERE id = $1', [sz.route.id]); // no Sub Zone fallback
  // The list was yesterday's (and is now closed).
  await db.query(`UPDATE batches SET start_date = $2::date, end_date = $2::date, status = 'completed' WHERE id = $1`, [sz.batch.id, dayShift(t, -1)]);
  const inv = await invoice(w, c, 20);
  const online = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' });
  assert.equal(online.status, 403);
  const yesterday = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 2, currency: 'USD', captured_at: noonUtc(dayShift(t, -1)) })]);
  assert.equal(yesterday.body.results[0].outcome, 'accepted', JSON.stringify(yesterday.body));
  const old = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 2, currency: 'USD', captured_at: noonUtc(dayShift(t, -3)) })]);
  assert.equal(old.body.results[0].code, 'NOT_YOUR_CUSTOMER');
  assert.ok(old.body.results[0].unapplied, 'the money is kept as unapplied');
  // A cancelled list grants nothing, even replayed.
  await db.query(`UPDATE batches SET status = 'cancelled' WHERE id = $1`, [sz.batch.id]);
  const cancelled = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 1, currency: 'USD', captured_at: noonUtc(dayShift(t, -1)) })]);
  assert.equal(cancelled.body.results[0].code, 'NOT_YOUR_CUSTOMER');
});

test('P2-6: archived customers, rescheduled rows and stale manual batches grant no ownership', async () => {
  const w = await setupWorld();
  const t = await today(w);
  const sz = await mkSubZone(w, 2);
  const [c1, c2] = sz.custs;
  const inv1 = await invoice(w, c1, 10);
  const inv2 = await invoice(w, c2, 10);
  // archived: refused even through his Sub Zone; dropped from money / due lists
  await db.query(`UPDATE customers SET status = 'archived' WHERE id = $1`, [c1.id]);
  assert.equal((await pay(sz.token, { invoice_id: inv1.id, amount: 1, currency: 'USD' })).body.error.code, 'NOT_YOUR_CUSTOMER');
  const late = await mkCust(w, sz);
  await invoice(w, late, 4);
  await db.query(`UPDATE customers SET status = 'archived' WHERE id = $1`, [late.id]);
  const ma = await api('GET', '/collection-sync/my-assignments', { token: sz.token });
  const listed = ma.data.batches.flatMap((b) => b.customers).find((x) => x.customer_id === c1.id);
  assert.deepEqual(listed.money.invoices, []);
  assert.ok(!ma.data.due_customers.some((x) => x.customer_id === late.id));
  // suspended stays collectable
  await db.query(`UPDATE customers SET status = 'suspended' WHERE id = $1`, [c2.id]);
  assert.equal((await pay(sz.token, { invoice_id: inv2.id, amount: 1, currency: 'USD' })).status, 201);
  // without the Sub Zone rule: rescheduled row and stale manual batch
  await db.query('UPDATE routes SET collector_user_id = NULL WHERE id = $1', [sz.route.id]);
  assert.equal((await pay(sz.token, { invoice_id: inv2.id, amount: 1, currency: 'USD' })).status, 201);
  await db.query(`UPDATE batch_customers SET status = 'rescheduled', rescheduled_to_batch_id = batch_id WHERE batch_id = $1 AND customer_id = $2`, [sz.batch.id, c2.id]);
  assert.equal((await pay(sz.token, { invoice_id: inv2.id, amount: 1, currency: 'USD' })).status, 403);
  await db.query(`UPDATE batch_customers SET status = 'pending', rescheduled_to_batch_id = NULL WHERE batch_id = $1 AND customer_id = $2`, [sz.batch.id, c2.id]);
  await db.query(`UPDATE batches SET auto_generated = FALSE, start_date = $2::date, end_date = NULL WHERE id = $1`, [sz.batch.id, dayShift(t, -5)]);
  assert.equal((await pay(sz.token, { invoice_id: inv2.id, amount: 1, currency: 'USD' })).status, 201);
  await db.query(`UPDATE batches SET start_date = $2::date WHERE id = $1`, [sz.batch.id, dayShift(t, -8)]);
  assert.equal((await pay(sz.token, { invoice_id: inv2.id, amount: 1, currency: 'USD' })).status, 403);
});

test('P2-2 / P2-1: ZAAD push — uniform 403 for missing or foreign ids, phone must be the customer\'s own', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const c = sz.custs[0];
  const zaad = (body) => api('POST', '/collection-sync/payments/zaad-request', { token: sz.token, body });
  const ph = await freeMagicPhone('01');
  for (const body of [{ invoice_id: 2147480001 }, { debt_id: 2147480001 }]) {
    const r = await zaad({ ...body, amount: 1, currency: 'USD', phone: ph });
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.body.error.code, 'NOT_YOUR_CUSTOMER');
  }
  // someone else's standalone debt: 403, not ZAAD_NOT_AVAILABLE
  const dB = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: w.custB.id, amount: 3, currency: 'USD' } });
  assert.equal((await zaad({ debt_id: dB.data.id, amount: 1, currency: 'USD', phone: ph })).body.error.code, 'NOT_YOUR_CUSTOMER');
  // someone else's voided invoice: 403, not CONFLICT
  const vB = await invoice(w, w.custB, 3);
  await api('PUT', `/invoices/${vB.id}/void`, { token: w.tokens.admin, body: { reason: 'test void' } });
  assert.equal((await zaad({ invoice_id: vB.id, amount: 1, currency: 'USD', phone: ph })).body.error.code, 'NOT_YOUR_CUSTOMER');

  const inv = await invoice(w, c, 10);
  const free = await zaad({ invoice_id: inv.id, amount: 1, currency: 'USD', phone: ph });
  assert.equal(free.status, 400);
  assert.equal(free.body.error.code, 'PHONE_NOT_REGISTERED');
  assert.equal((await db.query('SELECT 1 FROM portal_zaad_attempts WHERE invoice_id = $1', [inv.id])).rows.length, 0);
  // registered as WhatsApp in +252 form: matches on national digits
  await db.query('UPDATE customers SET whatsapp = $1 WHERE id = $2', ['+252' + ph.slice(1), c.id]);
  const ok = await zaad({ invoice_id: inv.id, amount: 1, currency: 'USD', phone: ph });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const ma = await api('GET', '/collection-sync/my-assignments', { token: sz.token });
  const listed = ma.data.batches.flatMap((b) => b.customers).find((x) => x.customer_id === c.id);
  assert.ok(listed.zaad_phones.length >= 2, JSON.stringify(listed.zaad_phones));
});

test('P2-3: no field payment while a ZAAD push is in flight or unconfirmed on the invoice (replay retries)', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const c = sz.custs[0];
  const inv = await invoice(w, c, 10);
  const att = (await db.query(
    `INSERT INTO portal_zaad_attempts (customer_id, invoice_id, amount, currency, phone, source, staff_user_id, status, finished_at)
     VALUES ($1,$2,1,'USD','0699019999','staff',$3,'unknown',NOW()) RETURNING id`, [c.id, inv.id, sz.col.uid])).rows[0].id;
  const on = await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' });
  assert.equal(on.status, 409);
  assert.equal(on.body.error.code, 'PAYMENT_UNCONFIRMED');
  const rp = await replay(sz.token, [payAction({ invoice_id: inv.id, amount: 1, currency: 'USD' })]);
  assert.equal(rp.body.results[0].outcome, 'technical_error');
  assert.equal(rp.body.results[0].retryable, true);
  assert.equal(rp.body.results[0].code, 'PAYMENT_UNCONFIRMED');
  assert.equal(rp.body.results[0].unapplied, undefined);
  await db.query(`UPDATE portal_zaad_attempts SET status = 'pending', finished_at = NULL, created_at = NOW() WHERE id = $1`, [att]);
  assert.equal((await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' })).body.error.code, 'ZAAD_IN_PROGRESS');
  await db.query(`UPDATE portal_zaad_attempts SET status = 'failed', finished_at = NOW() WHERE id = $1`, [att]);
  assert.equal((await pay(sz.token, { invoice_id: inv.id, amount: 1, currency: 'USD' })).status, 201);
});

test('P1-3 / P2-7: field eDahab / ZAAD manual tracked as unconfirmed, stale alert once a day; holdings keyed on channel', async () => {
  const w = await setupWorld();
  const sz = await mkSubZone(w, 1);
  const c = sz.custs[0];
  await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [w.ids.t_cashier, sz.route.id]);
  const inv = await invoice(w, c, 30);
  const ed = await pay(sz.token, { invoice_id: inv.id, amount: 5, currency: 'USD', method: 'edahab', reference_code: 'EDU-' + uniq() });
  assert.equal(ed.status, 201);
  const ph = await freeMagicPhone('01');
  await db.query('UPDATE customers SET alternate_phone = $1 WHERE id = $2', [ph, c.id]);
  assert.equal((await api('POST', '/collection-sync/payments/zaad-request', { token: sz.token, body: { invoice_id: inv.id, amount: 3, currency: 'USD', phone: ph } })).status, 201);
  const mine = await api('GET', '/collection-sync/my-collections', { token: sz.token });
  assert.deepEqual(mine.data.to_hand_over.electronic_unconfirmed, { count: 1, USD: 5, SLSH: 0 });
  assert.deepEqual(mine.data.to_hand_over.electronic, { USD: 8, SLSH: 0 });
  const hold = (await api('GET', '/cashouts/collectors-holding', { token: w.tokens.admin })).data.find((x) => x.collector_id === sz.col.uid);
  assert.deepEqual(hold.electronic_unconfirmed, { USD: 5, SLSH: 0, count: 1 });

  // older than 24 h -> the hourly monitor alerts the finance people and his cashier, once a day
  await db.query(`UPDATE payments SET created_at = created_at - interval '25 hours' WHERE id = $1`, [ed.data.payment_id]);
  const { checkOnce } = require('../lib/cashoutMonitor');
  await checkOnce();
  const adminId = (await db.query(`SELECT id FROM v2_users WHERE username = 't_admin'`)).rows[0].id;
  assert.equal(await notesFor('collector.electronic_unconfirmed', adminId, sz.col.uid), 1);
  assert.equal(await notesFor('collector.electronic_unconfirmed', w.ids.t_cashier, sz.col.uid), 1);
  assert.equal(await notesFor('collector.electronic_unconfirmed', w.ids.t_head, sz.col.uid), 1);
  await checkOnce();
  assert.equal(await notesFor('collector.electronic_unconfirmed', adminId, sz.col.uid), 1);

  // the user's role changes later: his field money is still listed
  await db.query(`UPDATE v2_users SET role = 'cashier' WHERE id = $1`, [sz.col.uid]);
  try {
    assert.ok((await api('GET', '/cashouts/collectors-holding', { token: w.tokens.admin })).data.some((x) => x.collector_id === sz.col.uid));
  } finally {
    await db.query(`UPDATE v2_users SET role = 'collector' WHERE id = $1`, [sz.col.uid]);
  }
});

test('queue recovery key: per user, stable, collector-only, never cached', async () => {
  const w = await setupWorld();
  const a = await mkSubZone(w, 1);
  const b = await mkSubZone(w, 1);
  const k1 = await api('GET', '/collection-sync/queue-key', { token: a.token });
  const k2 = await api('GET', '/collection-sync/queue-key', { token: a.token });
  const k3 = await api('GET', '/collection-sync/queue-key', { token: b.token });
  assert.equal(k1.status, 200);
  assert.equal(k1.data.key, k2.data.key);
  assert.notEqual(k1.data.key, k3.data.key);
  assert.equal(Buffer.from(k1.data.key, 'base64').length, 32);
  assert.equal((await api('GET', '/collection-sync/queue-key', { token: w.tokens.cashier })).status, 403);
  const raw = await fetch(`${process.env.TEST_BASE}/api/v2/collection-sync/queue-key`, { headers: { Authorization: 'Bearer ' + a.token } });
  assert.equal(raw.headers.get('cache-control'), 'no-store');
});
