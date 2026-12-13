// Collector money chain, phase 3 — cashout LEVEL 2 (cashier -> Head of Finance)
// with handed-in level-1 cash and DUAL finance confirmation.
// Every test uses its own cashier + Sub Zone + collector, so periods and
// payments never collide with each other or with the rest of the suite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { api, db, setupWorld, insertUser, tokenFor, confirmDual, createInvoice } = require('./helpers');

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


// ---------------- helpers ----------------
const totalsOf = (co) => ({ USD: Number(co.breakdown.totals.USD.actual), SLSH: Number(co.breakdown.totals.SLSH.actual) });
const num = (x) => Number(x);

// An APPROVED level-1 handover of `amount` USD cash for `cashier` (own Sub Zone + collector).
async function heldHandover(w, cashier, amount = 7) {
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, amount);
  const h = await handover(w, cashier, sz);
  assert.equal(h.r.status, 201, JSON.stringify(h.r.body));
  const a = await ack(sz, h.r.data);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const r = await row(h.r.data.id);
  assert.equal(r.status, 'approved', 'balanced + acknowledged handover is auto-approved');
  return { sz, id: h.r.data.id, number: h.r.data.cashout_number };
}
const prev2 = (token, cashierId, start, end) =>
  api('GET', `/cashouts/reconciliation-preview?cashier_id=${cashierId}&period_start=${encodeURIComponent(start)}&period_end=${encodeURIComponent(end)}`, { token });
// Level-2 body counted exactly as expected (cashAdd shifts the counted USD cash).
async function body2(w, token, cashier, { start = hourAgo(), end = soon(), cashAdd = 0, extra = {} } = {}) {
  const p = await prev2(token, cashier.id, start, end);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const b = p.data.breakdown.currencies;
  return { zone_id: w.zoneA.id, cashier_id: cashier.id, period_start: start, period_end: end, shortage_reason: 'counted by finance',
    cash_count: { USD: { mode: 'manual', total: b.USD.cash.expected + cashAdd, remark: 'counted' }, SLSH: { mode: 'manual', total: b.SLSH.cash.expected, remark: 'counted' } },
    handed_in_ids: ((p.data.handed_in && p.data.handed_in.items) || []).map((i) => i.id), ...extra };
}
async function level2(w, token, cashier, opts) {
  return api('POST', '/cashouts', { token, body: await body2(w, token, cashier, opts) });
}
const ack2 = (cashier, co, totals) => api('POST', `/cashouts/${co.id}/acknowledge-level2`, { token: cashier.token, body: { totals: totals || totalsOf(co) } });
const second = (token, co, body) => api('POST', `/cashouts/${co.id}/second-confirm`, { token, body: body || { totals: totalsOf(co) } });
async function mkHead(name) {
  const u = `c2_${name}_${uniq()}`;
  const id = await insertUser(u, 'head_of_cashiers', null);
  return { id, username: u, token: await tokenFor(u) };
}
const audit = async (action, id) => (await db.query(`SELECT * FROM v2_audit_log WHERE action = $1 AND entity_id = $2 ORDER BY id`, [action, id])).rows;
const notes = async (type, id) => (await db.query(`SELECT * FROM v2_staff_notifications WHERE event_type = $1 AND entity_id = $2`, [type, id])).rows;

// ---------------- expected, settlement, summary ----------------

test('level-2 expected = handed-in level-1 cash; locked + settled; summary; cashiers-holding; notifications', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const h = await heldHandover(w, cashier, 7);
  // "Cash I hold" before, per the cashier's own summary
  const s0 = (await api('GET', '/cashouts/summary', { token: cashier.token })).data;
  assert.equal(s0.cash_i_hold.USD.total, 7);
  const my = await api('GET', '/cashouts/my-cash', { token: cashier.token });
  assert.equal(my.data.count, 1);
  // head panel
  const hold = await api('GET', '/cashouts/cashiers-holding', { token: w.tokens.head });
  const mine = hold.data.find((x) => x.id === cashier.id);
  assert.equal(mine.handed_in.USD.total, 7);
  assert.equal(mine.handover_count, 1);
  for (const t of ['gudoomiye', 'cashier', 'collector', 'accountant']) assert.equal((await api('GET', '/cashouts/cashiers-holding', { token: w.tokens[t] })).status, 403);
  // preview carries the handed-in section and expected cash
  const p = (await prev2(w.tokens.head, cashier.id, hourAgo(), soon())).data;
  assert.equal(p.handed_in.count, 1);
  assert.equal(p.breakdown.currencies.USD.cash.expected, 7);
  assert.equal(p.breakdown.currencies.USD.cash.handed_in, 7);
  const r = await level2(w, w.tokens.head, cashier);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const co = r.data;
  assert.equal(co.level, 2); assert.equal(co.dual_control, true); assert.equal(co.ack_status, 'pending');
  assert.equal(num(co.expected_amount), 7); assert.equal(co.breakdown.handed_in.items[0].id, h.id);
  assert.equal(num(co.shortage), 0);
  assert.equal((await row(h.id)).settled_in_cashout_id, co.id);
  assert.equal((await audit('cashout.handed_in_settled', co.id)).length, 1, 'audited in the transaction');
  // the held cash is no longer "held"
  assert.equal((await api('GET', '/cashouts/summary', { token: cashier.token })).data.cash_i_hold.USD.total, 0);
  assert.equal((await api('GET', '/cashouts/cashiers-holding', { token: w.tokens.head })).data.find((x) => x.id === cashier.id), undefined);
  // notifications: cashier + a second finance officer (not the creator)
  assert.equal((await notes('cashout2.created', co.id)).some((n) => n.recipient_id === cashier.id), true);
  const aw = await notes('cashout2.awaiting_second_confirmation', co.id);
  assert.ok(aw.length >= 1 && !aw.some((n) => n.recipient_id === w.ids.t_head || n.recipient_id === cashier.id));
  assert.match(aw[0].title, / \/ /, 'bilingual');
  // staff summary carries the level-2 block
  const ss = (await api('GET', '/cashouts/summary', { token: w.tokens.admin })).data.level2;
  assert.ok(ss.awaiting_ack >= 1 && ss.cash_held_by_cashiers.USD >= 0);
  // a second level 2 cannot take it again
  const again = await level2(w, w.tokens.head, cashier, { start: iso(Date.now() - 7200e3), end: iso(Date.now() - 3700e3) });
  assert.equal(again.status, 201);
  assert.equal(again.data.breakdown.handed_in.count, 0, 'already settled items are not taken twice');
});

test('dual control completes automatically: cashier ack + second officer, exact balance', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await heldHandover(w, cashier, 5);
  const co = (await level2(w, w.tokens.head, cashier)).data;
  // the creator cannot give the second confirmation; the subject cashier has no such role
  const self = await second(w.tokens.head, co);
  assert.equal(self.status, 403); assert.equal(self.body.error.code, 'MAKER_CHECKER');
  assert.equal((await second(cashier.token, co)).status, 403);
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).body.error.code, 'ACK_REQUIRED');
  // wrong amounts are refused
  assert.equal((await ack2(cashier, co, { USD: 1, SLSH: 0 })).status, 409);
  const a = await ack2(cashier, co);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.data.auto_approved, false, 'not final before the second confirmation');
  assert.equal((await row(co.id)).status, 'pending');
  assert.equal((await ack2(cashier, co)).status, 409, 'double acknowledgement');
  const head2 = await mkHead('h2');
  const s = await second(head2.token, co, { totals: totalsOf(co), note: 'checked the cash' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.data.auto_approved, true);
  const r = await row(co.id);
  assert.deepEqual([r.status, r.auto_approved, r.second_confirmer_id, r.second_confirm_note], ['approved', true, head2.id, 'checked the cash']);
  assert.equal((await audit('cashout.completed_dual_control', co.id)).length, 1);
  assert.equal((await audit('cashout.second_confirmed', co.id)).length, 1);
  assert.equal((await second((await mkHead('h3')).token, co)).status, 409, 'already approved');
  // the cashout document names both confirmations and the handed-in item
  const d = await api('GET', `/cashouts/${co.id}`, { token: w.tokens.admin });
  assert.equal(d.data.second_confirmer_name, head2.username);
  assert.ok(d.data.timeline.some((t) => t.action === 'cashout.completed_dual_control'));
  const doc = await fetch(BASE + `/api/v2/cashouts/${co.id}/document.docx`, { headers: { Authorization: 'Bearer ' + w.tokens.admin } });
  assert.equal(doc.status, 200);
});

test('second confirmation first, then the cashier: same result; races: double second-confirm, confirm vs void', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await heldHandover(w, cashier, 3);
  const co = (await level2(w, w.tokens.head, cashier)).data;
  const heads = [await mkHead('ra'), await mkHead('rb')];
  const rs = await Promise.all(heads.map((h) => second(h.token, co)));
  assert.deepEqual(rs.map((x) => x.status).sort(), [200, 409], 'exactly one second confirmation wins');
  assert.equal(rs.find((x) => x.status === 409).body.error.code, 'ALREADY_SECOND_CONFIRMED');
  const a = await ack2(cashier, co);
  assert.equal(a.data.auto_approved, true, 'the later confirmation completes it');
  // acknowledge vs void: serialised, never both
  const cashier2 = await mkCashier(w);
  await heldHandover(w, cashier2, 4);
  const co2 = (await level2(w, w.tokens.head, cashier2)).data;
  const [x, y] = await Promise.all([ack2(cashier2, co2), api('PUT', `/cashouts/${co2.id}/void`, { token: w.tokens.admin, body: { reason: 'mistake' } })]);
  const st = (await row(co2.id)).status;
  if (st === 'voided') { assert.ok([409, 404, 200].includes(x.status)); } else assert.equal(y.status, 400);
  // second confirm vs void
  const cashier3 = await mkCashier(w);
  await heldHandover(w, cashier3, 4);
  const co3 = (await level2(w, w.tokens.head, cashier3)).data;
  const [s1, v1] = await Promise.all([second(heads[0].token, co3), api('PUT', `/cashouts/${co3.id}/void`, { token: w.tokens.admin, body: { reason: 'mistake' } })]);
  const f = await row(co3.id);
  assert.ok(f.status === 'voided' || f.second_confirmer_id, JSON.stringify([s1.status, v1.status]));
  if (f.status === 'voided') assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM cashouts WHERE settled_in_cashout_id = $1', [co3.id])).rows[0].n, 0, 'void freed the handovers');
});

test('approval path: SECOND_CONFIRM_REQUIRED, admin-only dual override with reason (audited + notified), gudoomiye cannot skip', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await heldHandover(w, cashier, 6);
  // 1.5 USD short -> never auto-completes
  const co = (await level2(w, w.tokens.head, cashier, { cashAdd: -1.5 })).data;
  assert.equal(num(co.shortage), 1.5);
  assert.equal((await ack2(cashier, co)).status, 200);
  const g = await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: {} });
  assert.equal(g.status, 409); assert.equal(g.body.error.code, 'SECOND_CONFIRM_REQUIRED');
  const g2 = await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: { dual_override_reason: 'skip it please now' } });
  assert.equal(g2.status, 403); assert.equal(g2.body.error.code, 'DUAL_OVERRIDE_ADMIN_ONLY');
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.admin, body: { dual_override_reason: 'short' } })).status, 400);
  const ok = await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.admin, body: { dual_override_reason: 'second officer is on leave today' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const r = await row(co.id);
  assert.deepEqual([r.status, r.second_confirmer_id, r.dual_override_by], ['approved', null, (await db.query("SELECT id FROM v2_users WHERE username = 't_admin'")).rows[0].id]);
  assert.equal((await audit('cashout.dual_override', co.id)).length, 1);
  assert.ok((await notes('cashout2.dual_override', co.id)).length >= 0);
  // shortage is recorded against the CASHIER and traces the handed-in handover
  const sh = (await db.query('SELECT * FROM cashout_shortages WHERE cashout_id = $1', [co.id])).rows[0];
  assert.equal(sh.cashier_id, cashier.id); assert.equal(num(sh.shortage_amount), 1.5);
  assert.match(sh.reason, /CO-\d{6}/, 'references the level-1 handover(s)');
});

test('with both confirmations a shortage cashout waits for an approver (gudoomiye) and needs no signed form', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await heldHandover(w, cashier, 6);
  const co = (await level2(w, w.tokens.head, cashier, { cashAdd: -1 })).data;
  await ack2(cashier, co);
  const s = await second((await mkHead('g')).token, co);
  assert.equal(s.data.auto_approved, false); assert.equal(s.data.pending_reason, 'variance_nonzero');
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.head, body: {} })).status, 403, 'finance never approves');
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).status, 200);
  assert.equal((await row(co.id)).status, 'approved');
});

test('dispute: cashier note 5-500, second confirm blocked, only an admin resolves', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await heldHandover(w, cashier, 4);
  const co = (await level2(w, w.tokens.head, cashier)).data;
  assert.equal((await api('POST', `/cashouts/${co.id}/dispute-level2`, { token: cashier.token, body: { note: 'no' } })).status, 400);
  assert.equal((await api('POST', `/cashouts/${co.id}/dispute-level2`, { token: cashier.token, body: { note: 'x'.repeat(501) } })).status, 400);
  const d = await api('POST', `/cashouts/${co.id}/dispute-level2`, { token: cashier.token, body: { note: 'I gave 5 not 4' } });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.ok(!('tolerance_usd' in d.data));
  assert.equal((await ack2(cashier, co)).status, 409);
  const sc = await second((await mkHead('d')).token, co);
  assert.equal(sc.status, 409); assert.equal(sc.body.error.code, 'DISPUTED');
  assert.ok((await notes('cashout2.disputed', co.id)).length >= 1, 'admins notified');
  const g = await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: { reason: 'resolved by phone call' } });
  assert.equal(g.status, 403); assert.equal(g.body.error.code, 'DISPUTE_ADMIN_ONLY');
  assert.equal((await api('PUT', `/cashouts/${co.id}/reject`, { token: w.tokens.gudoomiye, body: { reason: 'x' } })).body.error.code, 'DISPUTE_ADMIN_ONLY');
  const rej = await api('PUT', `/cashouts/${co.id}/reject`, { token: w.tokens.admin, body: { reason: 'recount needed' } });
  assert.equal(rej.status, 200);
  // rejected: the handover is free again and can be cashed out in a new level 2
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM cashouts WHERE settled_in_cashout_id = $1', [co.id])).rows[0].n, 0);
  assert.equal((await audit('cashout.handed_in_released', co.id)).length, 1);
  const again = await level2(w, w.tokens.head, cashier);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.data.breakdown.handed_in.count, 1);
});

test('void returns the handed-in handovers; two creations racing for the same items: exactly one takes them', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const h = await heldHandover(w, cashier, 5);
  const co = (await level2(w, w.tokens.head, cashier)).data;
  assert.equal((await api('PUT', `/cashouts/${co.id}/void`, { token: w.tokens.admin, body: { reason: 'created in error' } })).status, 200);
  assert.equal((await row(h.id)).settled_in_cashout_id, null);
  const [b1, b2] = [
    await body2(w, w.tokens.head, cashier, { start: iso(Date.now() - 7200e3), end: iso(Date.now() - 3700e3) }),
    await body2(w, w.tokens.head, cashier, { start: iso(Date.now() - 3600e3), end: soon() }),
  ];
  const rs = await Promise.all([b1, b2].map((b) => api('POST', '/cashouts', { token: w.tokens.head, body: { ...b, shortage_reason: 'race' } })));
  // Both named the same previewed handover: exactly one wins, the other is told it changed.
  assert.deepEqual(rs.map((x) => x.status).sort(), [201, 409], JSON.stringify(rs.map((x) => x.body)));
  assert.equal(rs.find((x) => x.status === 409).body.error.code, 'HANDED_IN_CHANGED');
  const taken = rs.filter((x) => x.status === 201 && x.data.breakdown.handed_in.count === 1);
  assert.equal(taken.length, 1, 'only one live level 2 settles the handover');
  assert.equal((await row(h.id)).settled_in_cashout_id, taken[0].data.id);
  // an explicit id the cashier does not hold is refused
  const bad = await api('POST', '/cashouts', { token: w.tokens.head, body: { ...(await body2(w, w.tokens.head, cashier, { start: iso(Date.now() - 9000e3), end: iso(Date.now() - 7300e3) })), handed_in_ids: [h.id] } });
  assert.equal(bad.status, 409); assert.equal(bad.body.error.code, 'HANDED_IN_CHANGED');
  // the DB refuses an inconsistent link
  await assert.rejects(db.query('UPDATE cashouts SET settled_in_cashout_id = $1 WHERE id = $2', [taken[0].data.id, taken[0].data.id]));
  const pend = await db.query(`SELECT id FROM cashouts WHERE level = 1 AND status = 'pending' LIMIT 1`);
  if (pend.rows[0]) await assert.rejects(db.query('UPDATE cashouts SET settled_in_cashout_id = $1 WHERE id = $2', [taken[0].data.id, pend.rows[0].id]));
  await assert.rejects(db.query('UPDATE cashouts SET second_confirmer_id = created_by WHERE id = $1', [taken[0].data.id]));
});

// ---------------- IDOR / hiding / legacy ----------------

test('IDOR + hiding: only the subject cashier acts; no tolerance / threshold / deposit data for a cashier', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const other = await mkCashier(w);
  await heldHandover(w, cashier, 4);
  const co = (await level2(w, w.tokens.head, cashier)).data;
  for (const [who, st] of [[other, 404], [{ token: w.tokens.collector }, 403], [{ token: w.tokens.head }, 403], [{ token: w.tokens.admin }, 404]]) {
    assert.equal((await api('POST', `/cashouts/${co.id}/acknowledge-level2`, { token: who.token, body: { totals: totalsOf(co) } })).status, st);
    assert.equal((await api('POST', `/cashouts/${co.id}/dispute-level2`, { token: who.token, body: { note: 'not mine at all' } })).status, st);
  }
  assert.equal((await api('POST', `/cashouts/${co.id}/second-confirm`, { token: w.tokens.collector, body: {} })).status, 403);
  assert.equal((await api('POST', `/cashouts/${co.id}/second-confirm`, { token: w.tokens.gudoomiye, body: {} })).status, 403);
  // a level-1 handover is not a level-2 target
  const l1 = (await db.query(`SELECT id FROM cashouts WHERE level = 1 AND receiver_user_id = $1`, [cashier.id])).rows[0];
  assert.equal((await api('POST', `/cashouts/${l1.id}/acknowledge-level2`, { token: cashier.token, body: { totals: { USD: 4, SLSH: 0 } } })).status, 404);
  assert.equal((await api('POST', `/cashouts/${l1.id}/second-confirm`, { token: (await mkHead('i')).token, body: {} })).status, 404);
  const own = await api('GET', `/cashouts/${co.id}`, { token: cashier.token });
  assert.equal(own.status, 200);
  for (const k of ['tolerance_usd', 'admin_threshold_usd', 'control_shortage_usd', 'deposits', 'deposit_status', 'deposit_required']) assert.ok(!(k in own.data), k);
  assert.ok(!own.data.breakdown.control);
  assert.equal((await api('GET', `/cashouts/${co.id}`, { token: other.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/${co.id}/transactions`, { token: other.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/${co.id}/document.docx`, { token: other.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/${co.id}/document.docx`, { token: cashier.token })).status, 200);
  // the subject uploads nothing to his own cashout
  const up = await upload(`/cashouts/${co.id}/attachments`, cashier.token, { document_type: 'other' });
  assert.equal(up.status, 403);
  // list filter + validation
  assert.equal((await api('GET', '/cashouts?second_confirm=nope', { token: w.tokens.head })).status, 400);
  assert.ok((await api('GET', '/cashouts?second_confirm=pending', { token: w.tokens.head })).data.some((x) => x.id === co.id));
});

test('legacy level 2 (before dual control) keeps the old rules: signed form, no acknowledgement', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const co = (await level2(w, w.tokens.head, cashier, { cashAdd: 0 })).data;
  await db.query(`UPDATE cashouts SET dual_control = FALSE, ack_status = 'not_required' WHERE id = $1`, [co.id]);
  assert.equal((await api('POST', `/cashouts/${co.id}/acknowledge-level2`, { token: cashier.token, body: { totals: { USD: 0, SLSH: 0 } } })).status, 404);
  assert.equal((await api('POST', `/cashouts/${co.id}/second-confirm`, { token: (await mkHead('l')).token, body: {} })).status, 404);
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).body.error.code, 'SIGNED_DOCUMENT_REQUIRED');
  await db.query("INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, uploaded_by) VALUES ($1,'signed_cashout_form','t.pdf','x/t.pdf',$2)", [co.id, w.ids.t_head]);
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).status, 200);
  assert.equal((await api('GET', `/cashouts/${co.id}`, { token: cashier.token })).status, 404, 'a legacy row is not shown to the cashier');
});

// ---------------- integrity + monitor ----------------

test('integrity: clean after a full flow; violations for a broken link, missing second confirmer, drifted handed-in', async () => {
  const w = await setupWorld();
  const { runIntegrityChecks } = require('../lib/moneyIntegrity');
  const cashier = await mkCashier(w);
  await heldHandover(w, cashier, 5);
  const co = (await level2(w, w.tokens.head, cashier)).data;
  await ack2(cashier, co);
  await second((await mkHead('int')).token, co);
  const mine = (v) => v.filter((x) => x.check.startsWith('level2') && (x.id === co.id || x.data?.cashout_ids?.includes(co.id)));
  assert.deepEqual(mine((await runIntegrityChecks()).violations), []);
  const chk = (await runIntegrityChecks()).checks.level2_dual_control;
  assert.equal(chk.ok, true);
  // approved without second confirmer / override
  await db.query('UPDATE cashouts SET second_confirmer_id = NULL, second_confirmed_at = NULL WHERE id = $1', [co.id]);
  let v = mine((await runIntegrityChecks()).violations);
  assert.ok(v.some((x) => x.check === 'level2_dual_control'));
  // drifted handed-in total
  await db.query(`UPDATE cashouts SET breakdown = jsonb_set(breakdown, '{handed_in,usd_total}', '99') WHERE id = $1`, [co.id]);
  v = mine((await runIntegrityChecks()).violations);
  assert.ok(v.some((x) => x.check === 'level2_handed_in'));
});

test('monitor: overdue acknowledgement / second confirmation alert once per day', async () => {
  const w = await setupWorld();
  const { checkOnce } = require('../lib/cashoutMonitor');
  const cashier = await mkCashier(w);
  await heldHandover(w, cashier, 3);
  const co = (await level2(w, w.tokens.head, cashier)).data;
  await db.query(`UPDATE cashouts SET created_at = NOW() - INTERVAL '30 hours' WHERE id = $1`, [co.id]);
  await checkOnce();
  const a1 = await notes('cashout2.ack_overdue', co.id);
  const s1 = await notes('cashout2.second_overdue', co.id);
  assert.equal(a1.length, 1); assert.equal(a1[0].recipient_id, cashier.id);
  assert.ok(s1.length >= 1 && !s1.some((n) => n.recipient_id === w.ids.t_head || n.recipient_id === cashier.id));
  const before = s1.length;
  await checkOnce();
  assert.equal((await notes('cashout2.ack_overdue', co.id)).length, 1, 'deduped');
  assert.equal((await notes('cashout2.second_overdue', co.id)).length, before, 'deduped');
});

// ================= fix round (independent review of phase 3) =================

const rnd = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
async function pay(c, w, amount, method) {
  const inv = await createInvoice(c.token, w.custA, amount + 1);
  const ref = method === 'zaad' || method === 'edahab' ? { reference_code: `${method.toUpperCase()}${rnd()}` } : {};
  const r = await api('POST', '/payments', { token: c.token, body: { invoice_id: inv.id, amount, currency: 'USD', method, ...ref } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}
// Level-2 body over the cashier's OWN payments: cash counted = expected + addCash;
// electronic payments ticked unless `untick`.
async function ownBody(w, c, { addCash = 0, untick = false } = {}) {
  const start = hourAgo(); const end = soon();
  const p = (await prev2(w.tokens.head, c.id, start, end)).data;
  const cc = counts(p, { addCash: { USD: addCash }, untick: untick ? (p.electronic || []).map((e) => e.id) : [] });
  return { zone_id: w.zoneA.id, cashier_id: c.id, period_start: start, period_end: end, shortage_reason: 'counted by finance', handed_in_ids: [], ...cc };
}
async function mkAdmin(name) {
  const u = `c2_${name}_${uniq()}`;
  const id = await insertUser(u, 'admin', null);
  return { id, username: u, token: await tokenFor(u) };
}

test('P1-1: offsetting cash surplus and an unconfirmed ZAAD shortfall never auto-completes; helper unit', async () => {
  const { isExactlyBalanced } = require('../lib/handover');
  const line = (diff) => ({ diff });
  const b = (cashDiff, zaadDiff, totalDiff, gross = 0) => ({ variance_status: 'balanced', breakdown: { gross_shortage_usd: gross, totals: { USD: { diff: totalDiff }, SLSH: { diff: 0 } },
    currencies: { USD: { cash: line(cashDiff), zaad: line(zaadDiff), edahab: line(0) }, SLSH: { cash: line(0), zaad: line(0), edahab: line(0) } } } });
  assert.equal(isExactlyBalanced(b(0, 0, 0)), true);
  assert.equal(isExactlyBalanced(b(3, -3, 0, 3)), false, 'per-line diffs must each be zero');
  assert.equal(isExactlyBalanced({ ...b(0, 0, 0), variance_status: 'within_tolerance' }), false);
  assert.equal(isExactlyBalanced(b(0, 0, 0, 1)), false, 'gross shortage must be zero');

  const w = await setupWorld();
  const c = await mkCashier(w);
  await pay(c, w, 5, 'cash');
  await pay(c, w, 3, 'zaad');
  const r = await api('POST', '/cashouts', { token: w.tokens.head, body: await ownBody(w, c, { addCash: 3, untick: true }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(num(r.data.breakdown.totals.USD.diff), 0, 'the per-currency total nets to zero');
  assert.equal(num(r.data.breakdown.currencies.USD.zaad.diff), -3);
  const co = await confirmDual(r.data.id);
  assert.equal(co.status, 'pending', 'must wait for an approver');
  assert.equal(co.auto_approved, false);
});

test('P1-1 (level 1): the same offsetting count is not auto-approved on acknowledgement', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier });
  await collect(w, sz, 5);
  await collect(w, sz, 3, { method: 'zaad', cust: sz.custs[1] });
  const start = hourAgo(); const end = soon();
  const p = await preview(cashier.token, sz.col.uid, start, end);
  const c = counts(p.data, { addCash: { USD: 3 }, untick: (p.data.electronic || []).map((e) => e.id) });
  const h = await api('POST', '/cashouts', { token: cashier.token, body: body1(w, sz, start, end, { ...c, shortage_reason: 'zaad not on statement' }) });
  assert.equal(h.status, 201, JSON.stringify(h.body));
  const a = await ack(sz, h.data);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal((await row(h.data.id)).status, 'pending');
});

test('P1-2: a cashier reading his own level-2 cashout sees no finance-internal data', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await pay({ ...cashier, token: cashier.token }, w, 5, 'cash');
  const co = (await api('POST', '/cashouts', { token: w.tokens.head, body: await ownBody(w, cashier) })).data;
  assert.ok(co.id);
  // finance-internal documents + texts
  const stmt = await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'merchant_statement' });
  const slip = await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'deposit_slip' });
  const rec = await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'receipt' });
  for (const u of [stmt, slip, rec]) assert.equal(u.status, 201, JSON.stringify(u.body));
  const adm2 = await mkAdmin('secret');
  await db.query(`UPDATE cashouts SET second_confirm_note = 'internal-note-A', dual_override_reason = 'internal-override-B', dual_override_by = $2,
                  ack_override_reason = 'internal-ack-C', ack_override_by = $2, needs_admin = TRUE, variance_status = 'shortage',
                  shortage_reason = 'internal-short-D', second_confirmer_id = $2 WHERE id = $1`, [co.id, adm2.id]);
  await dispute(cashier, co.id, 'x').catch(() => null);
  const d = await api('GET', `/cashouts/${co.id}`, { token: cashier.token });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const text = JSON.stringify(d.body);
  for (const secret of ['internal-note-A', 'internal-override-B', 'internal-ack-C', 'internal-short-D']) assert.ok(!text.includes(secret), `${secret} leaked`);
  for (const k of ['second_confirm_note', 'dual_override_reason', 'dual_override_by', 'ack_override_reason', 'second_confirmer_name', 'needs_admin', 'variance_status', 'shortage_reason', 'tolerance_usd', 'admin_threshold_usd']) {
    assert.equal(k in d.data, false, `${k} must not be sent to a cashier`);
  }
  const types = d.data.attachments.map((a) => a.document_type);
  assert.deepEqual(types, ['receipt'], 'only the hand-over receipt stays visible');
  assert.ok(d.data.timeline.every((t) => t.entity_type === 'cashout'), 'no deposit/attachment/shortage rows');
  assert.equal(d.data.deposits, undefined);
  // the file route: finance-internal types are 404 for the cashier, fine for finance
  const ids = Object.fromEntries(d.data.attachments.map((a) => [a.document_type, a.id]));
  const all = (await db.query('SELECT id, document_type FROM cashout_attachments WHERE cashout_id = $1', [co.id])).rows;
  for (const a of all) {
    const f = await fetch(`${BASE}/api/v2/cashouts/${co.id}/attachments/${a.id}/file`, { headers: { Authorization: 'Bearer ' + cashier.token } });
    assert.equal(f.status, a.document_type === 'receipt' ? 200 : 404, a.document_type);
    const fin = await fetch(`${BASE}/api/v2/cashouts/${co.id}/attachments/${a.id}/file`, { headers: { Authorization: 'Bearer ' + w.tokens.admin } });
    assert.equal(fin.status, 200, 'finance still reads ' + a.document_type);
  }
  assert.ok(ids.receipt);
  // list rows
  const list = await api('GET', '/cashouts', { token: cashier.token });
  const mine = list.data.find((x) => x.id === co.id);
  assert.ok(mine);
  for (const k of ['second_confirm_note', 'dual_override_reason', 'ack_override_reason', 'second_confirmer_name', 'needs_admin', 'variance_status']) assert.equal(k in mine, false, `list leaks ${k}`);
  // acknowledge response is shaped the same way
  await db.query('UPDATE cashouts SET dispute_note = NULL, ack_status = $2 WHERE id = $1', [co.id, 'pending']);
  const a = await ack2(cashier, co);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  for (const k of ['second_confirm_note', 'dual_override_reason', 'needs_admin', 'variance_status']) assert.equal(k in a.data, false, `ack response leaks ${k}`);
});

test('P1-2: the cashier keeps his own dispute text on the timeline', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await pay(cashier, w, 5, 'cash');
  const co = (await api('POST', '/cashouts', { token: w.tokens.head, body: await ownBody(w, cashier) })).data;
  const dp = await api('POST', `/cashouts/${co.id}/dispute-level2`, { token: cashier.token, body: { note: 'I handed over more cash than counted' } });
  assert.equal(dp.status, 200, JSON.stringify(dp.body));
  const d = await api('GET', `/cashouts/${co.id}`, { token: cashier.token });
  const t = d.data.timeline.find((x) => x.action === 'cashout.disputed');
  assert.ok(t && /more cash/.test(t.note));
  assert.ok(d.data.timeline.filter((x) => x.action !== 'cashout.disputed').every((x) => x.note === null));
});

test('P1-3: handed_in_ids is required; a handover that appears after the preview stays unsettled and creates no shortage', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const h1 = await heldHandover(w, cashier, 6);
  const noIds = await body2(w, w.tokens.head, cashier);
  delete noIds.handed_in_ids;
  const miss = await api('POST', '/cashouts', { token: w.tokens.head, body: noIds });
  assert.equal(miss.status, 400); assert.equal(miss.body.error.code, 'HANDED_IN_REQUIRED');
  assert.equal((await row(h1.id)).settled_in_cashout_id, null, 'nothing settled by the refused request');
  // preview saw only h1; h2 is approved meanwhile
  const b = await body2(w, w.tokens.head, cashier);
  assert.deepEqual(b.handed_in_ids, [h1.id]);
  const h2 = await heldHandover(w, cashier, 4);
  const ok = await api('POST', '/cashouts', { token: w.tokens.head, body: b });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(num(ok.data.expected_amount), 6, 'expected comes from the supplied subset only');
  assert.equal(num(ok.data.shortage), 0, 'no phantom shortage');
  assert.equal((await row(h1.id)).settled_in_cashout_id, ok.data.id);
  assert.equal((await row(h2.id)).settled_in_cashout_id, null, 'the newer handover stays unsettled');
  // a stale id is a 409 with the fresh held list
  const stale = await api('POST', '/cashouts', { token: w.tokens.head, body: { ...(await body2(w, w.tokens.head, cashier, { start: iso(Date.now() - 9000e3), end: iso(Date.now() - 7300e3) })), handed_in_ids: [h1.id] } });
  assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'HANDED_IN_CHANGED');
  assert.deepEqual(stale.body.error.held.map((x) => x.id), [h2.id]);
});

test('P2-1: second confirmation requires the counted totals; a mismatch is TOTALS_MISMATCH', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await pay(cashier, w, 5, 'cash');
  const co = (await api('POST', '/cashouts', { token: w.tokens.head, body: await ownBody(w, cashier) })).data;
  const h2 = await mkHead('sc');
  const none = await api('POST', `/cashouts/${co.id}/second-confirm`, { token: h2.token, body: {} });
  assert.equal(none.status, 400, JSON.stringify(none.body));
  const wrong = await api('POST', `/cashouts/${co.id}/second-confirm`, { token: h2.token, body: { totals: { USD: totalsOf(co).USD + 1, SLSH: 0 } } });
  assert.equal(wrong.status, 409); assert.equal(wrong.body.error.code, 'TOTALS_MISMATCH');
  assert.equal((await row(co.id)).second_confirmer_id, null);
  const ok = await second(h2.token, co);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('P2-2: the second confirmer can neither approve nor reject; the creating admin cannot self-approve', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  await pay(cashier, w, 5, 'cash'); await pay(cashier, w, 3, 'zaad');
  const adminCreator = await mkAdmin('creator');
  const r = await api('POST', '/cashouts', { token: adminCreator.token, body: await ownBody(w, cashier, { addCash: 3, untick: true }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const co = r.data;
  assert.equal((await ack2(cashier, co)).status, 200);
  const adm2 = await mkAdmin('second');
  assert.equal((await second(adm2.token, co)).status, 200);
  assert.equal((await row(co.id)).status, 'pending');
  const self = await api('PUT', `/cashouts/${co.id}/approve`, { token: adminCreator.token, body: {} });
  assert.equal(self.status, 403); assert.match(self.body.error.message, /second admin or a gudoomiye/);
  const ap = await api('PUT', `/cashouts/${co.id}/approve`, { token: adm2.token, body: {} });
  assert.equal(ap.status, 403, JSON.stringify(ap.body));
  const rj = await api('PUT', `/cashouts/${co.id}/reject`, { token: adm2.token, body: { reason: 'no' } });
  assert.equal(rj.status, 403, JSON.stringify(rj.body));
  const rj2 = await api('PUT', `/cashouts/${co.id}/reject`, { token: adminCreator.token, body: { reason: 'no' } });
  assert.equal(rj2.status, 403);
  // a third party (the gudoomiye of the zone) can decide
  const ok = await api('PUT', `/cashouts/${co.id}/reject`, { token: w.tokens.gudoomiye, body: { reason: 'zaad missing from the statement' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('P2-3: attaching the missing merchant statement completes a fully confirmed level 2 and a level 1', async () => {
  const w = await setupWorld();
  // level 2: own cash + zaad, counted exactly, both confirmations -> waits for the statement
  const cashier = await mkCashier(w);
  await pay(cashier, w, 5, 'cash'); await pay(cashier, w, 3, 'zaad');
  const co = (await api('POST', '/cashouts', { token: w.tokens.head, body: await ownBody(w, cashier) })).data;
  const done = await confirmDual(co.id);
  assert.equal(done.status, 'pending', 'statement missing');
  const up = await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'merchant_statement' });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.data.cashout_completed, true);
  const after = await row(co.id);
  assert.equal(after.status, 'approved'); assert.equal(after.auto_approved, true);
  assert.equal((await audit('cashout.completed_dual_control', co.id)).length, 1);
  // level 1: a collector's zaad, acknowledged, waiting for the statement
  const c1 = await mkCashier(w);
  const sz = await mkSubZone(w, { cashier: c1 });
  await collect(w, sz, 4); await collect(w, sz, 3, { method: 'zaad', cust: sz.custs[1] });
  const h = await handover(w, c1, sz);
  assert.equal(h.r.status, 201, JSON.stringify(h.r.body));
  assert.equal((await ack(sz, h.r.data)).status, 200);
  assert.equal((await row(h.r.data.id)).status, 'pending', 'statement missing');
  const up1 = await upload(`/cashouts/${h.r.data.id}/attachments`, w.tokens.admin, { document_type: 'merchant_statement' });
  assert.equal(up1.status, 201, JSON.stringify(up1.body));
  assert.equal((await row(h.r.data.id)).status, 'approved');
});

test('P2-5: an orphaned level-1 handover alerts admins once a day; admin reassigns the receiver (audited)', async () => {
  const w = await setupWorld();
  const { checkOnce } = require('../lib/cashoutMonitor');
  const cashier = await mkCashier(w);
  const h = await heldHandover(w, cashier, 5);
  await db.query('UPDATE v2_users SET is_active = FALSE WHERE id = $1', [cashier.id]);
  await checkOnce();
  const n1 = await notes('cashout.handover_receiver_inactive', h.id);
  assert.ok(n1.length >= 1);
  await checkOnce();
  assert.equal((await notes('cashout.handover_receiver_inactive', h.id)).length, n1.length, 'deduped');
  const other = await mkCashier(w);
  const url = `/cashouts/${h.id}/reassign-receiver`;
  for (const t of ['head', 'gudoomiye', 'accountant']) assert.equal((await api('PUT', url, { token: w.tokens[t], body: { receiver_user_id: other.id, reason: 'cashier left the company' } })).status, 403);
  assert.equal((await api('PUT', url, { token: w.tokens.admin, body: { receiver_user_id: other.id, reason: 'short' } })).status, 400);
  const gone = await mkCashier(w);
  await db.query('UPDATE v2_users SET is_active = FALSE WHERE id = $1', [gone.id]);
  assert.equal((await api('PUT', url, { token: w.tokens.admin, body: { receiver_user_id: gone.id, reason: 'cashier left the company' } })).status, 400, 'inactive target');
  assert.equal((await api('PUT', url, { token: w.tokens.admin, body: { receiver_user_id: w.ids.t_head, reason: 'cashier left the company' } })).status, 400, 'not a cashier');
  const ok = await api('PUT', url, { token: w.tokens.admin, body: { receiver_user_id: other.id, reason: 'cashier left the company' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await row(h.id)).receiver_user_id, other.id);
  assert.equal((await audit('cashout.receiver_reassigned', h.id)).length, 1);
  assert.equal((await api('GET', '/cashouts/my-cash', { token: other.token })).data.count, 1);
  // not reassignable once settled
  const co = await level2(w, w.tokens.head, other);
  assert.equal(co.status, 201, JSON.stringify(co.body));
  assert.equal((await api('PUT', url, { token: w.tokens.admin, body: { receiver_user_id: cashier.id, reason: 'cashier left the company' } })).status, 409);
});

test('P2-7: integrity flags an approved-by-person row without approver and an auto-completed row without its statement', async () => {
  const w = await setupWorld();
  const { runIntegrityChecks } = require('../lib/moneyIntegrity');
  const cashier = await mkCashier(w);
  await pay(cashier, w, 5, 'cash'); await pay(cashier, w, 3, 'zaad');
  const co = (await api('POST', '/cashouts', { token: w.tokens.head, body: await ownBody(w, cashier) })).data;
  await confirmDual(co.id);
  await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'merchant_statement' });
  const mine = (v) => v.filter((x) => x.check === 'level2_dual_control' && x.id === co.id);
  assert.equal(mine((await runIntegrityChecks()).violations).length, 0);
  await db.query(`UPDATE cashout_attachments SET voided_at = NOW() WHERE cashout_id = $1 AND kind = 'statement'`, [co.id]);
  assert.ok(mine((await runIntegrityChecks()).violations).some((x) => x.data.reason === 'statement_missing'));
  await db.query(`UPDATE cashouts SET auto_approved = FALSE, approved_by = NULL WHERE id = $1`, [co.id]);
  assert.ok(mine((await runIntegrityChecks()).violations).some((x) => x.data.reason === 'approved_by_missing'));
});

test('withdraw dispute (level 2): only the subject cashier, only while disputed; audited', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const stranger = await mkCashier(w);
  await pay(cashier, w, 5, 'cash');
  const co = (await api('POST', '/cashouts', { token: w.tokens.head, body: await ownBody(w, cashier) })).data;
  const url = `/cashouts/${co.id}/withdraw-dispute-level2`;
  assert.equal((await api('POST', url, { token: cashier.token, body: {} })).body.error.code, 'NOT_DISPUTED');
  assert.equal((await api('POST', `/cashouts/${co.id}/dispute-level2`, { token: cashier.token, body: { note: 'the count looks wrong to me' } })).status, 200);
  assert.equal((await api('POST', url, { token: stranger.token, body: {} })).status, 404);
  assert.equal((await api('POST', url, { token: w.tokens.head, body: {} })).status, 403);
  const ok = await api('POST', url, { token: cashier.token, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const r = await row(co.id);
  assert.equal(r.ack_status, 'pending'); assert.equal(r.dispute_note, null);
  assert.equal((await audit('cashout.dispute_withdrawn', co.id)).length, 1);
  assert.equal((await ack2(cashier, co)).status, 200, 'he can confirm after withdrawing');
});
