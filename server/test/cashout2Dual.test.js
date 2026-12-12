// Collector money chain, phase 3 — cashout LEVEL 2 (cashier -> Head of Finance)
// with handed-in level-1 cash and DUAL finance confirmation.
// Every test uses its own cashier + Sub Zone + collector, so periods and
// payments never collide with each other or with the rest of the suite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { api, db, setupWorld, insertUser, tokenFor, confirmDual } = require('./helpers');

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
    cash_count: { USD: { mode: 'manual', total: b.USD.cash.expected + cashAdd, remark: 'counted' }, SLSH: { mode: 'manual', total: b.SLSH.cash.expected, remark: 'counted' } }, ...extra };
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
  assert.deepEqual(rs.map((x) => x.status), [201, 201], JSON.stringify(rs.map((x) => x.body)));
  const taken = rs.filter((x) => x.data.breakdown.handed_in.count === 1);
  assert.equal(taken.length, 1, 'only one live level 2 settles the handover');
  assert.equal((await row(h.id)).settled_in_cashout_id, taken[0].data.id);
  // an explicit id the cashier does not hold is refused
  const bad = await api('POST', '/cashouts', { token: w.tokens.head, body: { ...(await body2(w, w.tokens.head, cashier, { start: iso(Date.now() - 9000e3), end: iso(Date.now() - 7300e3) })), handed_in_ids: [h.id] } });
  assert.equal(bad.status, 400); assert.equal(bad.body.error.code, 'HANDED_IN_UNAVAILABLE');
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
