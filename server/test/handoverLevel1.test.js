// Collector money chain, phase 2 — Cashier/Leader scope + cashout LEVEL 1
// (collector -> cashier handover with the collector's acknowledgement).
// Every test uses its own cashier + Sub Zone + collector, so periods and
// payments never collide with each other or with the rest of the suite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { api, db, setupWorld, insertUser, tokenFor } = require('./helpers');
const { resolveCashierScope } = require('../lib/cashierScope');

const BASE = process.env.TEST_BASE;
const ALL_DAYS = ['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
let seq = 0;
const uniq = () => `${Date.now().toString().slice(-6)}${++seq}`;
const iso = (ms) => new Date(ms).toISOString();
const soon = () => iso(Date.now() + 30 * 1000);
const hourAgo = () => iso(Date.now() - 3600 * 1000);

let todayCache = null;
async function today(w) {
  if (todayCache) return todayCache;
  todayCache = (await api('GET', '/daily-lists', { token: w.tokens.admin })).data.today;
  return todayCache;
}
async function ensureRate(w) {
  const r = (await db.query('SELECT rate FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1')).rows[0];
  if (r) return Number(r.rate);
  assert.equal((await api('POST', '/exchange-rates', { token: w.tokens.admin, body: { rate: 10000 } })).status, 201);
  return 10000;
}

async function mkCashier(w, zoneName = w.zoneA.name) {
  const username = 'ho_cash_' + uniq();
  const id = await insertUser(username, 'cashier', zoneName);
  return { id, username, token: await tokenFor(username) };
}

// A Group + Sub Zone with its own collector (user + employee), customers,
// today's auto list, and (optionally) the cashier holding the Sub Zone.
async function mkSubZone(w, { cashier = null, leader = null, customers = 2 } = {}) {
  const k = uniq();
  const username = 'ho_col_' + k;
  const uid = await insertUser(username, 'collector', w.zoneA.name);
  const emp = (await db.query(
    `INSERT INTO employees (name, employee_type, collector_type, phone, zone_id, user_id) VALUES ($1,'collector','residential',$2,$3,$4) RETURNING id`,
    ['HO ' + username, '0657' + String(uid).padStart(6, '0'), w.zoneA.id, uid])).rows[0].id;
  const g = await api('POST', '/groups', { token: w.tokens.admin, body: { zone_id: w.zoneA.id, code: 'HOG' + k, name: 'HO Group ' + k, ...(leader ? { leader_user_id: leader.id } : {}) } });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const r = await api('POST', '/routes', { token: w.tokens.admin, body: { group_id: g.data.id, code: 'HOR' + k, name: 'HO Sub ' + k, work_days: ALL_DAYS, collector_user_id: uid } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (cashier) await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [cashier.id, r.data.id]);
  const sz = { group: g.data, route: r.data, col: { uid, emp, username }, custs: [] };
  for (let i = 0; i < customers; i++) {
    const kk = uniq();
    const c = await api('POST', '/customers', { token: w.tokens.admin, body: {
      customer_type: 'residential', name: 'HOCust ' + kk, phone: '0658' + kk.slice(-6).padStart(6, '0'), zone_id: w.zoneA.id, door_number: '8' + kk, fee: 5 } });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    await db.query('UPDATE customers SET group_id = $1, route_id = $2 WHERE id = $3', [g.data.id, r.data.id, c.data.id]);
    sz.custs.push(c.data);
  }
  const run = await api('POST', '/daily-lists/run', { token: w.tokens.admin, body: { date: await today(w) } });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  sz.token = await tokenFor(username);
  return sz;
}

async function invoice(w, cust, total, currency = 'USD') {
  const r = await api('POST', '/invoices', { token: w.tokens.admin, body: { customer_id: cust.id, invoice_total: total, currency } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}
async function collect(w, sz, amount, { method = 'cash', currency = 'USD', cust = sz.custs[0] } = {}) {
  const inv = await invoice(w, cust, currency === 'SLSH' ? Math.max(amount, 1000) : amount + 5, currency);
  const ref = method === 'cash' ? {} : { reference_code: `${method.toUpperCase()}${uniq()}${crypto.randomInt(1e6)}` };
  const r = await api('POST', '/collection-sync/payments', { token: sz.token, body: { action_uuid: crypto.randomUUID(), invoice_id: inv.id, amount, currency, method, ...ref } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}
async function unapplied(sz, amount, { method = 'cash', currency = 'USD' } = {}) {
  return (await db.query(
    `INSERT INTO field_collections_unapplied (collector_user_id, action_uuid, customer_id, amount, currency, method, reference_code, reject_code, reject_message)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'ALREADY_PAID','test') RETURNING *`,
    [sz.col.uid, crypto.randomUUID(), sz.custs[0].id, amount, currency, method, method === 'cash' ? null : 'REF' + uniq()])).rows[0];
}

const preview = (token, collectorId, start, end, extra = '') =>
  api('GET', `/cashouts/reconciliation-preview?cashier_id=${collectorId}&period_start=${encodeURIComponent(start)}&period_end=${encodeURIComponent(end)}${extra}`, { token });

// Counted exactly as expected (+ cash deltas), every manual electronic
// payment ticked unless listed in `untick`.
function counts(p, { cash = {}, untick = [], addCash = {} } = {}) {
  const b = p.breakdown.currencies;
  const cash_count = {};
  const electronic_confirm = {};
  for (const cur of ['USD', 'SLSH']) cash_count[cur] = { mode: 'manual', total: (cash[cur] ?? b[cur].cash.expected) + (addCash[cur] || 0), remark: 'counted' };
  for (const e of p.electronic || []) {
    if (e.gateway_verified) continue;
    const cur = e.currency === 'SLSH' ? 'SLSH' : 'USD';
    electronic_confirm[cur] = electronic_confirm[cur] || {};
    const line = (electronic_confirm[cur][e.method] = electronic_confirm[cur][e.method] || { confirmed_ids: [] });
    if (!untick.includes(e.id)) line.confirmed_ids.push(e.id);
  }
  return { cash_count, electronic_confirm };
}
const body1 = (w, sz, start, end, c, extra = {}) => ({ level: 1, zone_id: w.zoneA.id, cashier_id: sz.col.uid, period_start: start, period_end: end, ...c, ...extra });

async function handover(w, cashier, sz, { start = hourAgo(), end = soon(), cash, addCash, unappliedIds, extra = {} } = {}) {
  const p = await preview(cashier.token, sz.col.uid, start, end);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const c = counts(p.data, { cash, addCash });
  const r = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c, { ...(unappliedIds ? { unapplied_received_ids: unappliedIds } : {}), ...extra }) });
  return { r, p: p.data, start, end };
}
const ack = (sz, co, totals) => api('POST', `/collection-sync/handovers/${co.id}/acknowledge`, { token: sz.token, body: { totals: totals || { USD: Number(co.breakdown.totals.USD.actual), SLSH: Number(co.breakdown.totals.SLSH.actual) } } });
const dispute = (sz, id, note) => api('POST', `/collection-sync/handovers/${id}/dispute`, { token: sz.token, body: { note } });
const row = async (id) => (await db.query('SELECT * FROM cashouts WHERE id = $1', [id])).rows[0];
async function upload(path, token, fields) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'statement.png');
  const res = await fetch(BASE + '/api/v2' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form });
  let body = null; try { body = await res.json(); } catch (_) { /* none */ }
  return { status: res.status, body };
}

// ---------------- scope ----------------

test('cashier scope: Sub Zone cashier, Group leader, open-batch holder, fail closed', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const leader = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  const led = await mkSubZone(w, { leader });
  const s1 = await resolveCashierScope({ id: cashier.id, role: 'cashier', zone: w.zoneA.name });
  assert.deepEqual(s1.routeIds, [sz.route.id]);
  assert.deepEqual(s1.collectorUserIds, [sz.col.uid]);
  assert.equal(s1.zoneId, w.zoneA.id);
  assert.equal(s1.empty, false);
  const s2 = await resolveCashierScope({ id: leader.id, role: 'cashier', zone: w.zoneA.name });
  assert.deepEqual(s2.routeIds, [led.route.id]);
  assert.ok(s2.groupIds.includes(led.group.id));
  assert.deepEqual(s2.collectorUserIds, [led.col.uid]);
  // Sub Zone handed to another collector: the old one still holds today's
  // open batch there, so he stays in scope; the new one joins.
  const other = await insertUser('ho_col_new_' + uniq(), 'collector', w.zoneA.name);
  await db.query('UPDATE routes SET collector_user_id = $1 WHERE id = $2', [other, sz.route.id]);
  const s3 = await resolveCashierScope({ id: cashier.id, role: 'cashier', zone: w.zoneA.name });
  assert.deepEqual(s3.collectorUserIds.slice().sort((a, b) => a - b), [sz.col.uid, other].sort((a, b) => a - b));
  await db.query('UPDATE routes SET collector_user_id = $1 WHERE id = $2', [sz.col.uid, sz.route.id]);
  // fail closed
  const none = await mkCashier(w);
  assert.equal((await resolveCashierScope({ id: none.id, role: 'cashier', zone: w.zoneA.name })).empty, true, 'no Sub Zone / Group');
  assert.equal((await resolveCashierScope({ id: cashier.id, role: 'cashier', zone: null })).empty, true, 'no district');
  assert.equal((await resolveCashierScope({ id: cashier.id, role: 'cashier', zone: w.zoneB.name })).empty, true, 'other district');
  assert.equal((await resolveCashierScope({ id: cashier.id, role: 'gudoomiye', zone: w.zoneA.name })).empty, true, 'not a cashier');
  // the API surfaces use the same scope
  const subj = await api('GET', '/cashouts/level1-subjects', { token: cashier.token });
  assert.deepEqual(subj.data.map((x) => x.id), [sz.col.uid]);
  assert.deepEqual((await api('GET', '/cashouts/level1-subjects', { token: none.token })).data, []);
  const hold = await api('GET', '/cashouts/collectors-holding', { token: none.token });
  assert.deepEqual(hold.data, []);
});

// ---------------- create + validation ----------------

test('level-1 create: roles, subject, scope, zone, receiver, period guards', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  const outside = await mkSubZone(w); // nobody's Sub Zone
  await collect(w, sz, 4);
  const start = hourAgo();
  const end = soon();
  const p = (await preview(cashier.token, sz.col.uid, start, end)).data;
  assert.equal(p.level, 1);
  assert.deepEqual(p.unapplied, []);
  const c = counts(p);
  // Head of Cashiers: level 2 only. Cashier: level 1 only. Collector: never.
  assert.equal((await api('POST', '/cashouts', { token: w.tokens.head, body: body1(w, sz, start, end, c) })).status, 403);
  assert.equal((await api('POST', '/cashouts', { token: cashier.token, body: { ...body1(w, sz, start, end, c), level: 2 } })).status, 403);
  assert.equal((await api('POST', '/cashouts', { token: sz.token, body: body1(w, sz, start, end, c) })).status, 403);
  assert.equal((await api('POST', '/cashouts', { token: cashier.token, body: { ...body1(w, sz, start, end, c), level: 3 } })).status, 400);
  // subject must be an active collector of the cashier's scope
  // a cashier learns nothing about users outside his scope (403); an admin
  // naming a non-collector gets the validation error
  const notCol = await api('POST', '/cashouts', { token: cashier.token, body: { ...body1(w, sz, start, end, c), cashier_id: cashier.id } });
  assert.equal(notCol.body.error.code, 'OUT_OF_SCOPE');
  const notColAdmin = await api('POST', '/cashouts', { token: w.tokens.admin, body: { ...body1(w, sz, start, end, c), cashier_id: cashier.id, receiver_user_id: cashier.id } });
  assert.equal(notColAdmin.body.error.code, 'INVALID_COLLECTOR');
  // an inactive collector of his scope is refused
  await db.query('UPDATE v2_users SET is_active = FALSE WHERE id = $1', [sz.col.uid]);
  assert.equal((await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c) })).body.error.code, 'INVALID_COLLECTOR');
  await db.query('UPDATE v2_users SET is_active = TRUE WHERE id = $1', [sz.col.uid]);
  const oos = await api('POST', '/cashouts', { token: cashier.token, body: { ...body1(w, sz, start, end, c), cashier_id: outside.col.uid } });
  assert.equal(oos.status, 403);
  assert.equal(oos.body.error.code, 'OUT_OF_SCOPE');
  assert.equal((await preview(cashier.token, outside.col.uid, start, end)).status, 403, 'preview is scope-checked too');
  const zm = await api('POST', '/cashouts', { token: cashier.token, body: { ...body1(w, sz, start, end, c), zone_id: w.zoneB.id } });
  assert.equal(zm.body.error.code, 'ZONE_MISMATCH');
  const fut = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, iso(Date.now() + 3600e3), c) });
  assert.equal(fut.body.error.code, 'PERIOD_IN_FUTURE');
  const leg = await api('POST', '/cashouts', { token: cashier.token, body: { level: 1, zone_id: w.zoneA.id, cashier_id: sz.col.uid, period_start: start, period_end: end, actual_amount: 4 } });
  assert.equal(leg.body.error.code, 'LEGACY_FORMAT_REMOVED');
  // admin must name the receiving cashier (who must hold the collector)
  assert.equal((await api('POST', '/cashouts', { token: w.tokens.admin, body: body1(w, sz, start, end, c) })).status, 400);
  const wrongRecv = await api('POST', '/cashouts', { token: w.tokens.admin, body: { ...body1(w, sz, start, end, c), receiver_user_id: w.ids.t_cashier_b } });
  assert.ok([400, 403].includes(wrongRecv.status), JSON.stringify(wrongRecv.body));
  // success
  const ok = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const co = await row(ok.data.id);
  assert.deepEqual([co.level, co.receiver_user_id, co.ack_status, co.status, co.head_of_cashiers_id, co.cashier_id], [1, cashier.id, 'pending', 'pending', cashier.id, sz.col.uid]);
  assert.equal(Number(co.expected_amount), 4);
  assert.equal(co.covered_payment_ids.length, 1);
  assert.deepEqual(co.covered_unapplied_ids, []);
  assert.equal(co.assignment_snapshot.subject, 'collector');
  assert.deepEqual(co.assignment_snapshot.subzones.map((s) => s.id), [sz.route.id]);
  // the collector is told
  const n = await db.query(`SELECT 1 FROM v2_staff_notifications WHERE recipient_id = $1 AND event_type = 'cashout.handover_created' AND entity_id = $2`, [sz.col.uid, co.id]);
  assert.equal(n.rows.length, 1);
  // overlap
  const ov = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c) });
  assert.equal(ov.status, 409);
  assert.equal(ov.body.error.code, 'PERIOD_OVERLAP');
  // admin creating for a named receiver works (separate period)
  await collect(w, sz, 2);
  const s2 = iso(new Date(end).getTime());
  const e2 = iso(new Date(end).getTime() + 20 * 1000);
  await new Promise((r) => setTimeout(r, 50));
  const p2 = (await preview(w.tokens.admin, sz.col.uid, s2, e2, `&level=1&receiver_user_id=${cashier.id}`));
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  const adm = await api('POST', '/cashouts', { token: w.tokens.admin, body: { ...body1(w, sz, s2, e2, counts(p2.data)), receiver_user_id: cashier.id } });
  assert.equal(adm.status, 201, JSON.stringify(adm.body));
  assert.equal((await row(adm.data.id)).receiver_user_id, cashier.id);
});

// ---------------- expected incl. unapplied ----------------

test('level-1 expected: collector payments + unapplied cash received; electronic unapplied refused; covered once', async () => {
  const w = await setupWorld();
  await ensureRate(w);
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 6);
  const uCash = await unapplied(sz, 3);
  const uEd = await unapplied(sz, 2, { method: 'edahab' });
  const before = (await api('GET', '/collection-sync/my-collections', { token: sz.token })).data.to_hand_over;
  assert.equal(before.unapplied.count, 2);
  const start = hourAgo();
  const end = soon();
  const p = (await preview(cashier.token, sz.col.uid, start, end)).data;
  assert.deepEqual(p.unapplied.map((u) => [u.id, u.receivable]), [[uCash.id, true], [uEd.id, false]]);
  const c = counts(p, { addCash: { USD: 3 } });
  const el = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c, { unapplied_received_ids: [uEd.id] }) });
  assert.equal(el.body.error.code, 'UNAPPLIED_NOT_RECEIVABLE');
  const other = await mkSubZone(w);
  const foreignU = await unapplied(other, 1);
  const fr = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c, { unapplied_received_ids: [foreignU.id] }) });
  assert.equal(fr.body.error.code, 'FOREIGN_UNAPPLIED');
  assert.equal((await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c, { unapplied_received_ids: [uCash.id, uCash.id] }) })).status, 400);
  const ok = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c, { unapplied_received_ids: [uCash.id] }) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const co = await row(ok.data.id);
  assert.equal(Number(co.expected_amount), 9, 'payments 6 + unapplied cash 3');
  assert.equal(Number(co.breakdown.currencies.USD.cash.expected), 9);
  assert.equal(co.variance_status, 'balanced');
  assert.deepEqual(co.covered_unapplied_ids, [uCash.id]);
  assert.equal(co.breakdown.unapplied.usd_total, 3);
  // the collector no longer holds that unapplied cash; the electronic one stays
  const after = (await api('GET', '/collection-sync/my-collections', { token: sz.token })).data.to_hand_over;
  assert.equal(after.unapplied.count, 1);
  assert.deepEqual(after.cash, { USD: 0, SLSH: 0 });
  assert.equal(after.handovers.awaiting_ack, 1);
  // ...and it cannot be taken over twice
  const again = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, end, iso(new Date(end).getTime() + 10000), { cash_count: { USD: { mode: 'manual', total: 3, remark: 'x' } } }, { unapplied_received_ids: [uCash.id] }) });
  assert.equal(again.body.error.code, 'FOREIGN_UNAPPLIED');
  // detail exposes the unapplied snapshot; unapplied list flags it
  const d = await api('GET', `/cashouts/${co.id}`, { token: cashier.token });
  assert.equal(d.status, 200);
  assert.equal(d.data.covered_unapplied_count, 1);
  assert.equal(d.data.deposit_status, 'not_applicable');
  const list = await api('GET', '/cashouts/collector-unapplied', { token: cashier.token });
  assert.equal(list.data.find((x) => x.id === uCash.id).in_handover, true);
  // integrity: stored expected = payments + unapplied snapshot
  const integ = await api('POST', '/admin/integrity', { token: w.tokens.admin });
  assert.ok(!integ.data.violations.some((v) => v.entity === 'cashout' && v.id === co.id), JSON.stringify(integ.data.violations.filter((v) => v.id === co.id)));
  // void gives the unapplied item back to the collector
  assert.equal((await api('PUT', `/cashouts/${co.id}/void`, { token: w.tokens.admin, body: { reason: 'recount' } })).status, 200);
  assert.equal((await api('GET', '/collection-sync/my-collections', { token: sz.token })).data.to_hand_over.unapplied.count, 2);
});

// ---------------- electronic confirm + statement gate ----------------

test('level-1 electronic: manual eDahab/ZAAD confirmed here clears "unconfirmed"; statement gate blocks auto-approval; receiver may upload, collector not', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 5);
  const ed = await collect(w, sz, 4, { method: 'edahab' });
  const mine = (await api('GET', '/collection-sync/my-collections', { token: sz.token })).data.to_hand_over;
  assert.equal(mine.electronic_unconfirmed.count, 1);
  const start = hourAgo();
  const end = soon();
  const p = (await preview(cashier.token, sz.col.uid, start, end)).data;
  assert.ok(p.electronic.some((e) => e.id === ed.payment_id && !e.gateway_verified));
  const noConfirm = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, { cash_count: counts(p).cash_count }) });
  assert.equal(noConfirm.body.error.code, 'ELECTRONIC_CONFIRM_REQUIRED');
  const ok = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, counts(p)) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const left = (await api('GET', '/collection-sync/my-collections', { token: sz.token })).data.to_hand_over;
  assert.equal(left.electronic_unconfirmed.count, 0, 'confirmed at the handover');
  assert.deepEqual(left.electronic, { USD: 0, SLSH: 0 });
  // acknowledged but no merchant statement yet -> stays pending
  const co = await row(ok.data.id);
  const a = await ack(sz, co);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.data.auto_approved, false);
  assert.equal(a.data.pending_reason, 'statement_missing');
  assert.equal((await row(co.id)).status, 'pending');
  // independence at level 1: the collector never; the receiving cashier / preparer never
  assert.equal((await upload(`/cashouts/${co.id}/attachments`, sz.token, { document_type: 'merchant_statement' })).status, 403, 'collector role cannot reach it');
  const mine1 = await upload(`/cashouts/${co.id}/attachments`, cashier.token, { document_type: 'merchant_statement' });
  assert.equal(mine1.status, 403, JSON.stringify(mine1.body));
  assert.equal(mine1.body.error.code, 'STATEMENT_UPLOADER_CONFLICT');
  // he may still attach other evidence
  assert.equal((await upload(`/cashouts/${co.id}/attachments`, cashier.token, { document_type: 'cash_handover_evidence' })).status, 201);
  const up = await upload(`/cashouts/${co.id}/attachments`, w.tokens.gudoomiye, { document_type: 'merchant_statement' });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const outsider = await mkCashier(w);
  assert.equal((await upload(`/cashouts/${co.id}/attachments`, outsider.token, { document_type: 'merchant_statement' })).status, 404, 'another cashier cannot touch it');
  // Behaviour change (fix round P2-3): the independent statement was the last missing piece,
  // so attaching it completes the acknowledged handover by itself (no approver needed).
  assert.equal(up.body.data.cashout_completed, true);
  const fin = await row(co.id);
  assert.deepEqual([fin.status, fin.auto_approved, fin.ack_override_reason], ['approved', true, null]);
});
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  const fin = await row(co.id);
  assert.deepEqual([fin.status, fin.auto_approved, fin.ack_override_reason], ['approved', false, null]);
});

// ---------------- acknowledgement + tolerance ----------------

test('acknowledge: balanced -> auto-approved by the system; shortage / needs_admin stay pending for approvers', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  // exactly balanced
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 10);
  const h = await handover(w, cashier, sz);
  assert.equal(h.r.status, 201, JSON.stringify(h.r.body));
  const co = await row(h.r.data.id);
  assert.equal(co.variance_status, 'balanced');
  // wrong totals -> AMOUNTS_CHANGED; missing -> 400
  assert.equal((await ack(sz, co, { USD: 9, SLSH: 0 })).body.error.code, 'AMOUNTS_CHANGED');
  assert.equal((await api('POST', `/collection-sync/handovers/${co.id}/acknowledge`, { token: sz.token, body: {} })).status, 400);
  const a = await ack(sz, co);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.data.auto_approved, true);
  const fin = await row(co.id);
  assert.deepEqual([fin.status, fin.ack_status, fin.auto_approved, fin.approved_by, fin.acknowledged_by], ['approved', 'acknowledged', true, null, sz.col.uid]);
  const au = await db.query(`SELECT actor_id, actor_username FROM v2_audit_log WHERE action = 'cashout.auto_approved_on_acknowledgement' AND entity_id = $1`, [co.id]);
  assert.equal(au.rows.length, 1);
  assert.equal(au.rows[0].actor_username, 'system');
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'cashout.acknowledged' AND entity_id = $1 AND actor_id = $2`, [co.id, sz.col.uid])).rows.length, 1);
  assert.equal((await db.query(`SELECT 1 FROM v2_staff_notifications WHERE recipient_id = $1 AND entity_id = $2 AND event_type = 'cashout.handover_approved'`, [cashier.id, co.id])).rows.length, 1);
  // second acknowledge -> 409
  assert.equal((await ack(sz, co)).status, 409);

  // a shortage INSIDE the tolerance (0.50 of a $1 tolerance) is NOT auto-approved any more:
  // the tolerance cannot be farmed between cashier and collector; the shortage is recorded
  // against the COLLECTOR and a manager reviews it.
  const szT = await mkSubZone(w, { cashier });
  await collect(w, szT, 10);
  const hT = await handover(w, cashier, szT, { cash: { USD: 9.5 } });
  assert.equal(hT.r.status, 201, JSON.stringify(hT.r.body));
  const coT = await row(hT.r.data.id);
  assert.equal(coT.variance_status, 'balanced');
  const aT = await ack(szT, coT);
  assert.equal(aT.data.auto_approved, false);
  assert.equal(aT.data.pending_reason, 'variance_nonzero');
  const sh = (await db.query('SELECT * FROM cashout_shortages WHERE cashout_id = $1', [coT.id])).rows[0];
  assert.equal(sh.cashier_id, szT.col.uid);
  assert.equal(Number(sh.shortage_amount), 0.5);
  // ...and so does a surplus
  const szS = await mkSubZone(w, { cashier });
  await collect(w, szS, 10);
  const hS = await handover(w, cashier, szS, { addCash: { USD: 0.5 } });
  assert.equal((await ack(szS, await row(hS.r.data.id))).data.pending_reason, 'variance_nonzero');
  // audit rows are written with the change
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'cashout.acknowledged' AND entity_id = $1`, [coT.id])).rows.length, 1);

  // shortage above tolerance: reason required, stays pending after ack
  const sz2 = await mkSubZone(w, { cashier });
  await collect(w, sz2, 10);
  const noReason = await handover(w, cashier, sz2, { cash: { USD: 7 } });
  assert.equal(noReason.r.status, 400);
  const h2 = await handover(w, cashier, sz2, { cash: { USD: 7 }, extra: { shortage_reason: 'Collector short by 3' } });
  assert.equal(h2.r.status, 201, JSON.stringify(h2.r.body));
  const a2 = await ack(sz2, await row(h2.r.data.id));
  assert.equal(a2.data.auto_approved, false);
  assert.equal(a2.data.pending_reason, 'variance_shortage');
  assert.equal((await db.query(`SELECT 1 FROM v2_staff_notifications WHERE recipient_id = (SELECT id FROM v2_users WHERE username = 't_gudoomiye') AND entity_id = $1 AND event_type = 'cashout.handover_needs_approval'`, [h2.r.data.id])).rows.length, 1);
  assert.equal((await api('PUT', `/cashouts/${h2.r.data.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).status, 200);

  // cumulative shortage above the admin threshold -> needs_admin
  const sz3 = await mkSubZone(w, { cashier });
  await collect(w, sz3, 20);
  const h3 = await handover(w, cashier, sz3, { cash: { USD: 5 }, extra: { shortage_reason: 'Big shortage' } });
  assert.equal(h3.r.status, 201, JSON.stringify(h3.r.body));
  const co3 = await row(h3.r.data.id);
  assert.equal(co3.needs_admin, true);
  const a3 = await ack(sz3, co3);
  assert.equal(a3.data.pending_reason, 'needs_admin');
  const g3 = await api('PUT', `/cashouts/${co3.id}/approve`, { token: w.tokens.gudoomiye, body: {} });
  assert.equal(g3.body.error.code, 'NEEDS_ADMIN_APPROVAL');
  assert.equal((await api('PUT', `/cashouts/${co3.id}/approve`, { token: w.tokens.admin, body: {} })).status, 200);
});

// ---------------- dispute ----------------

test('dispute: note rules, stays pending, notifies, only gudoomiye/admin resolve with a reason', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 8);
  const h = await handover(w, cashier, sz);
  const id = h.r.data.id;
  assert.equal((await dispute(sz, id, 'no')).status, 400);
  assert.equal((await dispute(sz, id, 'x'.repeat(501))).status, 400);
  const d = await dispute(sz, id, 'I handed over $10, not $8');
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const co = await row(id);
  assert.deepEqual([co.status, co.ack_status, co.dispute_note], ['pending', 'disputed', 'I handed over $10, not $8']);
  assert.equal((await ack(sz, co)).body.error.code, 'DISPUTED');
  assert.equal((await dispute(sz, id, 'again and again')).status, 409);
  const notified = (await db.query(`SELECT recipient_id FROM v2_staff_notifications WHERE entity_id = $1 AND event_type = 'cashout.handover_disputed'`, [id])).rows.map((r) => r.recipient_id);
  assert.ok(notified.includes(cashier.id), 'receiver told');
  assert.ok(notified.includes((await db.query(`SELECT id FROM v2_users WHERE username = 't_gudoomiye'`)).rows[0].id), 'district manager told');
  // cashier / head of cashiers cannot resolve
  assert.equal((await api('PUT', `/cashouts/${id}/approve`, { token: cashier.token, body: { reason: 'looks fine to me' } })).status, 403);
  assert.equal((await api('PUT', `/cashouts/${id}/reject`, { token: cashier.token, body: { reason: 'x' } })).status, 403);
  assert.equal((await api('PUT', `/cashouts/${id}/void`, { token: cashier.token, body: { reason: 'x' } })).status, 409, 'cashier may void only an unanswered handover');
  assert.equal((await api('PUT', `/cashouts/${id}/approve`, { token: w.tokens.head, body: { reason: 'looks fine to me' } })).status, 403);
  // gudoomiye: reason required (>= 10 chars)
  assert.equal((await api('PUT', `/cashouts/${id}/approve`, { token: w.tokens.gudoomiye, body: {} })).body.error.code, 'ACK_REQUIRED');
  assert.equal((await api('PUT', `/cashouts/${id}/approve`, { token: w.tokens.gudoomiye, body: { reason: 'short' } })).status, 400);
  const ap = await api('PUT', `/cashouts/${id}/approve`, { token: w.tokens.gudoomiye, body: { reason: 'Recounted with both present: $8 is right' } });
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  const fin = await row(id);
  assert.equal(fin.status, 'approved');
  assert.match(fin.ack_override_reason, /Recounted/);
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'cashout.ack_override' AND entity_id = $1`, [id])).rows.length, 1);
  // integrity accepts an override-approved handover
  const integ = await api('POST', '/admin/integrity', { token: w.tokens.admin });
  assert.ok(!integ.data.violations.some((v) => v.check === 'handover_ack' && v.id === id));
});

// ---------------- maker-checker, roles, IDOR ----------------

test('maker-checker + IDOR: only the subject answers; cashier sees only his receipts; collector sees nothing else', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const cashier2 = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  const sz2 = await mkSubZone(w, { cashier: cashier2 });
  await collect(w, sz, 3);
  await collect(w, sz2, 3);
  const h = await handover(w, cashier, sz);
  const h2 = await handover(w, cashier2, sz2);
  assert.equal(h.r.status, 201);
  assert.equal(h2.r.status, 201);
  const co = await row(h.r.data.id);
  // another collector: 404 for answer, never sees it in his list
  assert.equal((await ack(sz2, co)).status, 404);
  assert.equal((await dispute(sz2, co.id, 'not my handover')).status, 404);
  const list2 = await api('GET', '/collection-sync/handovers', { token: sz2.token });
  assert.deepEqual(list2.data.pending.map((x) => x.id), [h2.r.data.id]);
  assert.equal((await api('GET', '/collection-sync/handovers', { token: cashier.token })).status, 403, 'cashier is not a collector');
  // collectors never reach staff cashout endpoints
  for (const [m, url] of [['GET', '/cashouts'], ['GET', `/cashouts/${co.id}`], ['PUT', `/cashouts/${co.id}/approve`], ['GET', '/cashouts/my-collectors'], ['GET', '/cashouts/summary']]) {
    assert.equal((await api(m, url, { token: sz.token, body: m === 'PUT' ? {} : undefined })).status, 403, `${m} ${url}`);
  }
  // cashier: own receipts only
  const l1 = await api('GET', '/cashouts', { token: cashier.token });
  assert.deepEqual(l1.data.map((x) => x.id), [co.id]);
  assert.equal((await api('GET', `/cashouts/${h2.r.data.id}`, { token: cashier.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/${h2.r.data.id}/transactions`, { token: cashier.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/${h2.r.data.id}/document.docx`, { token: cashier.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/${co.id}/document.docx`, { token: cashier.token })).status, 200);
  // Phase 3 (intended change): a dual-control level-2 cashout is visible to
  // its SUBJECT cashier only (without deposit data); any other cashier gets 404.
  const l2 = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: cashier.id, period_start: hourAgo(), period_end: soon(), cash_count: {} } });
  assert.equal(l2.status, 201, JSON.stringify(l2.body));
  const own = await api('GET', `/cashouts/${l2.data.id}`, { token: cashier.token });
  assert.equal(own.status, 200);
  assert.ok(!('deposit_status' in own.data) && !('tolerance_usd' in own.data));
  assert.ok((await api('GET', '/cashouts', { token: cashier.token })).data.some((x) => x.id === l2.data.id));
  const strangerCashier = await mkCashier(w);
  assert.equal((await api('GET', `/cashouts/${l2.data.id}`, { token: strangerCashier.token })).status, 404);
  assert.ok(!(await api('GET', '/cashouts', { token: strangerCashier.token })).data.some((x) => x.id === l2.data.id));
  // my-collectors: only his collectors
  const mc = await api('GET', '/cashouts/my-collectors', { token: cashier.token });
  assert.equal(mc.status, 200, JSON.stringify(mc.body));
  assert.deepEqual(mc.data.collectors.map((x) => x.collector_id), [sz.col.uid]);
  assert.equal((await api('GET', '/cashouts/my-collectors', { token: w.tokens.head })).status, 403);
  assert.equal((await api('GET', '/cashouts/my-collectors?date_from=nope', { token: cashier.token })).status, 400);
  // unapplied resolve outside his scope -> 404
  const u2 = await unapplied(sz2, 1);
  assert.equal((await api('PUT', `/cashouts/collector-unapplied/${u2.id}/resolve`, { token: cashier.token, body: { note: 'returned to customer' } })).status, 403);
  // the counting cashier never confirms: forced conflict -> MAKER_CHECKER
  await db.query('UPDATE cashouts SET head_of_cashiers_id = $1 WHERE id = $2', [sz.col.uid, co.id]);
  assert.equal((await ack(sz, co)).body.error.code, 'MAKER_CHECKER');
  await db.query('UPDATE cashouts SET head_of_cashiers_id = $1 WHERE id = $2', [cashier.id, co.id]);
  // admin who created a handover cannot approve it
  await collect(w, sz, 1);
  const s2 = h.end;
  const e2 = iso(new Date(s2).getTime() + 20000);
  const p2 = await preview(w.tokens.admin, sz.col.uid, s2, e2, `&level=1&receiver_user_id=${cashier.id}`);
  const adm = await api('POST', '/cashouts', { token: w.tokens.admin, body: { ...body1(w, sz, s2, e2, counts(p2.data)), receiver_user_id: cashier.id } });
  assert.equal(adm.status, 201, JSON.stringify(adm.body));
  assert.equal((await api('PUT', `/cashouts/${adm.data.id}/approve`, { token: w.tokens.admin, body: { reason: 'override without ack' } })).status, 403);
  // deposits never apply to level 1
  const dep = await api('POST', `/cashouts/${co.id}/deposits`, { token: w.tokens.admin, body: { deposit_account_id: 1, currency: 'USD', amount: 1 } });
  assert.ok([400, 409].includes(dep.status));
});

// ---------------- money flow + races ----------------

test('to hand over: covered payments leave it; reject gives them back; races serialise', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 7);
  const holdBefore = (await api('GET', '/cashouts/collectors-holding', { token: cashier.token })).data.find((x) => x.collector_id === sz.col.uid);
  assert.deepEqual(holdBefore.cash, { USD: 7, SLSH: 0 });
  const start = hourAgo();
  const end = soon();
  const p = (await preview(cashier.token, sz.col.uid, start, end)).data;
  const b = body1(w, sz, start, end, counts(p));
  // concurrent creates for the same collector / period: exactly one wins
  const [c1, c2] = await Promise.all([api('POST', '/cashouts', { token: cashier.token, body: b }), api('POST', '/cashouts', { token: cashier.token, body: b })]);
  assert.deepEqual([c1.status, c2.status].sort(), [201, 409]);
  const id = (c1.status === 201 ? c1 : c2).data.id;
  const th = (await api('GET', '/collection-sync/my-collections', { token: sz.token })).data.to_hand_over;
  assert.deepEqual(th.cash, { USD: 0, SLSH: 0 });
  assert.ok(!(await api('GET', '/cashouts/collectors-holding', { token: cashier.token })).data.some((x) => x.collector_id === sz.col.uid && x.cash.USD > 0));
  // reject (gudoomiye) -> money back with the collector
  assert.equal((await api('PUT', `/cashouts/${id}/reject`, { token: w.tokens.gudoomiye, body: { reason: 'recount please' } })).status, 200);
  assert.deepEqual((await api('GET', '/collection-sync/my-collections', { token: sz.token })).data.to_hand_over.cash, { USD: 7, SLSH: 0 });
  // redo; double acknowledge in parallel -> one 200, one 409; ack vs void serialise
  const r2 = await api('POST', '/cashouts', { token: cashier.token, body: b });
  assert.equal(r2.status, 201, JSON.stringify(r2.body));
  const co = await row(r2.data.id);
  const [a1, a2] = await Promise.all([ack(sz, co), ack(sz, co)]);
  assert.deepEqual([a1.status, a2.status].sort(), [200, 409]);
  assert.equal((await row(co.id)).status, 'approved');
  const voidApproved = await api('PUT', `/cashouts/${co.id}/void`, { token: w.tokens.admin, body: { reason: 'too late' } });
  assert.equal(voidApproved.status, 400, 'approved is final');
  // cashier summary: cash I hold = the approved receipt
  const sum = await api('GET', '/cashouts/summary', { token: cashier.token });
  assert.equal(sum.status, 200);
  assert.equal(sum.data.cash_i_hold.USD.cash, 7);
  assert.equal(sum.data.approved_unsettled, 1);
  // collector history lists it
  const mine = await api('GET', '/collection-sync/handovers', { token: sz.token });
  assert.ok(mine.data.history.some((x) => x.id === co.id && x.status === 'approved' && x.auto_approved));
  // ack vs void on a fresh pending one: void first -> ack 409
  await collect(w, sz, 2);
  const s3 = end;
  const e3 = iso(new Date(end).getTime() + 15000);
  const p3 = (await preview(cashier.token, sz.col.uid, s3, e3)).data;
  const r3 = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, s3, e3, counts(p3)) });
  assert.equal(r3.status, 201, JSON.stringify(r3.body));
  const co3 = await row(r3.data.id);
  const [v, a] = await Promise.all([api('PUT', `/cashouts/${co3.id}/void`, { token: w.tokens.admin, body: { reason: 'void race' } }), ack(sz, co3)]);
  const fin = await row(co3.id);
  if (fin.status === 'voided') assert.ok(v.status === 200 && (a.status === 409 || a.status === 200));
  else assert.equal(fin.status, 'approved');
  assert.ok(!(fin.status === 'voided' && fin.auto_approved), 'never both voided and auto-approved');
});

// ---------------- integrity + monitor ----------------

test('integrity: ack consistency and unapplied double take-over are reported', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 2);
  const h = await handover(w, cashier, sz);
  const id = h.r.data.id;
  await db.query(`UPDATE cashouts SET status = 'approved', approved_at = NOW() WHERE id = $1`, [id]);
  let integ = await api('POST', '/admin/integrity', { token: w.tokens.admin });
  assert.ok(integ.data.violations.some((v) => v.check === 'handover_ack' && v.id === id), 'approved without acknowledgement');
  const u = await unapplied(sz, 1);
  await db.query(`UPDATE cashouts SET covered_unapplied_ids = ARRAY[$2::int] WHERE id = $1`, [id, u.id]);
  const other = await mkSubZone(w);
  const foreignU = await unapplied(other, 1);
  const twin = (await db.query(
    `INSERT INTO cashouts (cashout_number, zone_id, cashier_id, head_of_cashiers_id, period_start, period_end, expected_amount, actual_amount, status, created_by, level, receiver_user_id, ack_status, covered_unapplied_ids, covered_payment_ids)
     VALUES ('CO-T' || $5, $1, $2, $3, NOW() - INTERVAL '10 days', NOW() - INTERVAL '9 days', 0, 0, 'pending', $3, 1, $3, 'pending', ARRAY[$4::int, $6::int], ARRAY[]::int[]) RETURNING id`,
    [w.zoneA.id, sz.col.uid, cashier.id, u.id, uniq(), foreignU.id])).rows[0].id;
  integ = await api('POST', '/admin/integrity', { token: w.tokens.admin });
  assert.ok(integ.data.violations.some((v) => v.check === 'handover_unapplied_double' && v.id === u.id));
  assert.ok(integ.data.violations.some((v) => v.check === 'handover_unapplied_foreign' && v.id === twin));
  // clean up so later suites see a clean ledger
  await db.query(`UPDATE cashouts SET status = 'voided', voided_at = NOW(), voided_reason = 'test' WHERE id = ANY($1::int[])`, [[id, twin]]);
  integ = await api('POST', '/admin/integrity', { token: w.tokens.admin });
  assert.ok(!integ.data.violations.some((v) => [id, twin].includes(v.id) && v.entity === 'cashout'));
});

test('monitor: handover waiting for the collector > 24 h alerts the receiving cashier once a day', async () => {
  const w = await setupWorld();
  const { checkOnce } = require('../lib/cashoutMonitor');
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 2);
  const h = await handover(w, cashier, sz);
  await db.query(`UPDATE cashouts SET created_at = NOW() - INTERVAL '30 hours' WHERE id = $1`, [h.r.data.id]);
  await checkOnce();
  const n = async (ev, who) => (await db.query(`SELECT COUNT(*)::int AS n FROM v2_staff_notifications WHERE event_type = $1 AND entity_id = $2 AND recipient_id = $3`, [ev, h.r.data.id, who])).rows[0].n;
  assert.equal(await n('cashout.handover_ack_overdue', cashier.id), 1);
  const headId = w.ids.t_head;
  assert.equal(await n('cashout.handover_ack_overdue', headId), 0, 'only the receiving cashier');
  assert.equal(await n('cashout.pending_overdue', headId), 0, 'not an approver item while the collector has not answered');
  await checkOnce();
  assert.equal(await n('cashout.handover_ack_overdue', cashier.id), 1, 'deduped per day');
});

// ---------------- level 2 unchanged ----------------

test('level 2 unchanged: Head of Cashiers flow, summary and reports exclude level-1 handovers', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 5);
  const sumBefore = (await api('GET', '/cashouts/summary', { token: w.tokens.head })).data;
  const h = await handover(w, cashier, sz);
  assert.equal(h.r.status, 201);
  const sumAfter = (await api('GET', '/cashouts/summary', { token: w.tokens.head })).data;
  assert.equal(sumAfter.pending, sumBefore.pending, 'level-2 pending count unchanged');
  assert.equal(sumAfter.level1.awaiting_ack, sumBefore.level1.awaiting_ack + 1);
  // reports cashout summary ignores level 1
  const rep = await api('GET', '/reports/cashout-summary?period=this_month', { token: w.tokens.admin });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  const repRows = rep.data.rows || rep.data;
  assert.ok(!JSON.stringify(repRows).includes(h.r.data.cashout_number));
  // a level-2 cashout is created under dual control (phase 3): the cashier's ack is pending
  const l2 = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: cashier.id, period_start: hourAgo(), period_end: soon(), cash_count: {} } });
  assert.equal(l2.status, 201, JSON.stringify(l2.body));
  const r2 = await row(l2.data.id);
  assert.deepEqual([r2.level, r2.ack_status, r2.receiver_user_id], [2, 'pending', null]);
  // level-2 approval needs the cashier's acknowledgement (no signed form any more)
  assert.equal((await api('PUT', `/cashouts/${l2.data.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).body.error.code, 'ACK_REQUIRED');
  // a collector can never be the subject of a level-2 cashout
  const bad = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: sz.col.uid, period_start: hourAgo(), period_end: soon(), cash_count: {} } });
  assert.equal(bad.body.error.code, 'INVALID_CASHIER');
  // list filter by level
  const lv1 = await api('GET', '/cashouts?level=1', { token: w.tokens.admin });
  assert.ok(lv1.data.every((x) => x.level === 1));
  assert.ok(lv1.data.some((x) => x.id === h.r.data.id));
  assert.equal((await api('GET', '/cashouts?level=7', { token: w.tokens.admin })).status, 400);
});

// ---------------- unapplied resolve vs live handover ----------------

test('an unapplied item received on a live handover cannot be resolved separately; resolvable again after a void', async () => {
  const w = await setupWorld();
  await ensureRate(w);
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 4);
  const u = await unapplied(sz, 2);
  const start = hourAgo();
  const end = soon();
  const p = (await preview(cashier.token, sz.col.uid, start, end)).data;
  const ok = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, counts(p, { addCash: { USD: 2 } }), { unapplied_received_ids: [u.id] }) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const res = await api('PUT', `/cashouts/collector-unapplied/${u.id}/resolve`, { token: w.tokens.gudoomiye, body: { note: 'returned to customer' } });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'IN_HANDOVER');
  assert.equal((await db.query('SELECT status FROM field_collections_unapplied WHERE id = $1', [u.id])).rows[0].status, 'open');
  assert.equal((await api('PUT', `/cashouts/${ok.data.id}/void`, { token: w.tokens.admin, body: { reason: 'recount' } })).status, 200);
  assert.equal((await api('PUT', `/cashouts/collector-unapplied/${u.id}/resolve`, { token: w.tokens.gudoomiye, body: { note: 'returned to customer' } })).status, 200);
});


// ---------------- review round fixes ----------------

test('auto-approval with manual electronic money needs an INDEPENDENT statement (not receiver / preparer / collector)', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 5);
  await collect(w, sz, 4, { method: 'edahab' });
  const h = await handover(w, cashier, sz);
  assert.equal(h.r.status, 201, JSON.stringify(h.r.body));
  const co = await row(h.r.data.id);
  // a statement planted by the receiver directly in the table (bypassing the route) does not count
  await db.query("INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, uploaded_by, kind) VALUES ($1,'merchant_statement','s.png','x/s.png',$2,'statement')", [co.id, cashier.id]);
  const a = await ack(sz, co);
  assert.equal(a.data.auto_approved, false);
  assert.equal(a.data.pending_reason, 'statement_missing');
  // an independent one (head of cashiers uploads through the route? preparer = cashier, head is not involved)
  const up = await upload(`/cashouts/${co.id}/attachments`, w.tokens.head, { document_type: 'merchant_statement' });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const sz2 = await mkSubZone(w, { cashier });
  await collect(w, sz2, 3);
  await collect(w, sz2, 2, { method: 'edahab' });
  const h2 = await handover(w, cashier, sz2);
  const co2 = await row(h2.r.data.id);
  assert.equal((await upload(`/cashouts/${co2.id}/attachments`, w.tokens.gudoomiye, { document_type: 'merchant_statement' })).status, 201);
  const a2 = await ack(sz2, co2);
  assert.equal(a2.data.auto_approved, true, JSON.stringify(a2.data));
});

test('cashier never sees tolerance numbers or deposit accounts; level must be a strict 1 or 2', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 5);
  const meta = (await api('GET', '/cashouts/meta', { token: cashier.token })).data;
  assert.deepEqual(meta.deposit_accounts, []);
  assert.deepEqual(meta.controls, { hidden: true });
  const hm = (await api('GET', '/cashouts/meta', { token: w.tokens.head })).data;
  assert.ok(hm.controls.tolerance_usd > 0);
  const pv = await preview(cashier.token, sz.col.uid, hourAgo(), soon());
  assert.deepEqual(pv.data.controls, { hidden: true });
  const h = await handover(w, cashier, sz);
  assert.equal(h.r.status, 201);
  assert.equal(JSON.stringify(h.r.data).includes('tolerance_usd'), false);
  const d = await api('GET', `/cashouts/${h.r.data.id}`, { token: cashier.token });
  assert.equal(d.data.tolerance_usd, undefined);
  assert.equal(d.data.admin_threshold_usd, undefined);
  assert.equal(d.data.breakdown.control, undefined);
  const list = await api('GET', '/cashouts', { token: cashier.token });
  assert.equal(JSON.stringify(list.data).includes('admin_threshold_usd'), false);
  // strict level
  for (const bad of [1.5, '', true, [1], '1.0', 'x', 0, 3, {}]) {
    const r = await api('POST', '/cashouts', { token: cashier.token, body: { level: bad, zone_id: w.zoneA.id, cashier_id: sz.col.uid, period_start: hourAgo(), period_end: soon(), cash_count: {} } });
    assert.equal(r.status, 400, `level ${JSON.stringify(bad)}`);
  }
});

test('unapplied resolve: cashier cannot; district gudoomiye / admin can; collector and manager are notified', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  const u = await unapplied(sz, 3);
  assert.equal((await api('PUT', `/cashouts/collector-unapplied/${u.id}/resolve`, { token: cashier.token, body: { note: 'returned to customer' } })).status, 403);
  const ok = await api('PUT', `/cashouts/collector-unapplied/${u.id}/resolve`, { token: w.tokens.gudoomiye, body: { note: 'returned to customer' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const n = await db.query(`SELECT recipient_id, title FROM v2_staff_notifications WHERE event_type = 'collector.unapplied_resolved' AND entity_id = $1`, [u.id]);
  assert.ok(n.rows.some((r) => r.recipient_id === sz.col.uid), 'collector told');
  assert.match(n.rows[0].title, / \/ /, 'bilingual');
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'collector.unapplied_resolved' AND entity_id = $1`, [u.id])).rows.length, 1);
});

test('collector withdraws a dispute; the receiving cashier voids his own unanswered handover only', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const other = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 6);
  const h = await handover(w, cashier, sz);
  const id = h.r.data.id;
  const wd = (tok) => api('POST', `/collection-sync/handovers/${id}/withdraw-dispute`, { token: tok, body: {} });
  assert.equal((await wd(sz.token)).status, 409, 'not disputed yet');
  assert.equal((await dispute(sz, id, 'the amount is wrong')).status, 200);
  assert.equal((await wd(cashier.token)).status, 403);
  const r = await wd(sz.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const co = await row(id);
  assert.deepEqual([co.ack_status, co.dispute_note], ['pending', null]);
  assert.equal((await db.query(`SELECT 1 FROM v2_audit_log WHERE action = 'cashout.dispute_withdrawn' AND entity_id = $1`, [id])).rows.length, 1);
  assert.equal((await db.query(`SELECT 1 FROM v2_staff_notifications WHERE event_type = 'cashout.handover_dispute_withdrawn' AND entity_id = $1 AND recipient_id = $2`, [id, cashier.id])).rows.length, 1);
  assert.equal((await ack(sz, co)).status, 200, 'he can confirm now');
  // cashier void rules: another cashier 404; answered one 409; his own unanswered one 200
  assert.equal((await api('PUT', `/cashouts/${id}/void`, { token: other.token, body: { reason: 'mine' } })).status, 404);
  assert.equal((await api('PUT', `/cashouts/${id}/void`, { token: cashier.token, body: { reason: 'oops' } })).status, 409);
  const sz2 = await mkSubZone(w, { cashier });
  await collect(w, sz2, 2);
  const h2 = await handover(w, cashier, sz2);
  assert.equal((await api('PUT', `/cashouts/${h2.r.data.id}/void`, { token: cashier.token, body: { reason: 'counted wrongly' } })).status, 200);
  assert.equal((await row(h2.r.data.id)).status, 'voided');
  // never a level-2 cashout
  const l2 = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: cashier.id, period_start: hourAgo(), period_end: soon(), cash_count: {}, handed_in_ids: [] } });
  assert.equal(l2.status, 201, JSON.stringify(l2.body));
  assert.equal((await api('PUT', `/cashouts/${l2.data.id}/void`, { token: cashier.token, body: { reason: 'x' } })).status, 404);
});

test('My collectors: only payments / shortages inside the cashier\'s own scope', async () => {
  const w = await setupWorld();
  const cashierA = await mkCashier(w);
  const cashierB = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier: cashierA });
  // the SAME collector also serves a second Sub Zone held by cashier B
  const g = await api('POST', '/groups', { token: w.tokens.admin, body: { zone_id: w.zoneA.id, code: 'HOX' + uniq(), name: 'HO X ' + uniq() } });
  const r2 = await api('POST', '/routes', { token: w.tokens.admin, body: { group_id: g.data.id, code: 'HOXR' + uniq(), name: 'HO XR', work_days: ALL_DAYS, collector_user_id: sz.col.uid } });
  await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [cashierB.id, r2.data.id]);
  const c2 = await api('POST', '/customers', { token: w.tokens.admin, body: { customer_type: 'residential', name: 'HOX ' + uniq(), phone: '0659' + uniq().slice(-6).padStart(6, '0'), zone_id: w.zoneA.id, door_number: '9' + uniq(), fee: 5 } });
  await db.query('UPDATE customers SET group_id = $1, route_id = $2 WHERE id = $3', [g.data.id, r2.data.id, c2.data.id]);
  await collect(w, sz, 7);
  const sz2like = { ...sz, custs: [c2.data] };
  await collect(w, sz2like, 11, { cust: c2.data });
  const a = (await api('GET', '/cashouts/my-collectors', { token: cashierA.token })).data.collectors.find((x) => x.collector_id === sz.col.uid);
  assert.equal(a.collected_today.by_currency.USD, 7, 'A sees only his Sub Zone customers');
  const b = (await api('GET', '/cashouts/my-collectors', { token: cashierB.token })).data.collectors.find((x) => x.collector_id === sz.col.uid);
  assert.equal(b.collected_today.by_currency.USD, 11);
});

test('integrity: 120 SLSH unapplied items on one handover add up without rounding drift', async () => {
  const w = await setupWorld();
  await ensureRate(w);
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 3);
  const ids = [];
  let total = 0;
  for (let i = 0; i < 120; i++) {
    const amt = 1000 + i * 37 + (i % 7); // whole shillings, awkward USD equivalents
    ids.push((await unapplied(sz, amt, { currency: 'SLSH' })).id);
    total += amt;
  }
  const start = hourAgo();
  const end = soon();
  const p = (await preview(cashier.token, sz.col.uid, start, end)).data;
  const c = counts(p, { addCash: { SLSH: total } });
  const ok = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, c, { unapplied_received_ids: ids }) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const co = await row(ok.data.id);
  assert.equal(co.covered_unapplied_ids.length, 120);
  assert.equal(co.variance_status, 'balanced');
  const integ = await api('POST', '/admin/integrity', { token: w.tokens.admin });
  assert.ok(!integ.data.violations.some((v) => v.entity === 'cashout' && v.id === co.id), JSON.stringify(integ.data.violations.filter((v) => v.id === co.id)));
});
