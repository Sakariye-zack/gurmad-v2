// Collector money chain, phase 4 — finance ledger, expenses, other income,
// adjustments, owner reports, integrity and monitor. The test DB is shared
// with the other files, so every money assertion uses DELTAS or its own
// historical date range, never absolute balances.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, insertUser, tokenFor, createInvoice, confirmDual } = require('./helpers');
const { EICAR } = require('./stubclamd');
const ct = require('../lib/companyTime');
const L = require('../lib/financeLedger');
const R = require('../lib/financeReports');
const monitor = require('../lib/financeMonitor');
const integrity = require('../lib/moneyIntegrity');
const { classify } = require('../lib/auditTaxonomy');
const { getTimezone } = require('../lib/autoBilling');

const BASE = process.env.TEST_BASE;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
let seq = 0;
const uniq = () => `${Date.now().toString().slice(-6)}${++seq}`;
const iso = (ms) => new Date(ms).toISOString();
const num = (x) => Number(x);

let todayCache;
async function today() {
  if (!todayCache) todayCache = ct.localDate(new Date(), await getTimezone());
  return todayCache;
}
const daysAgo = async (n) => ct.addDays(await today(), -n);

async function ensureRate(w, value = null) {
  if (value) { assert.equal((await api('POST', '/exchange-rates', { token: w.tokens.admin, body: { rate: value } })).status, 201); return value; }
  const r = (await db.query('SELECT rate FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1')).rows[0];
  if (r) return Number(r.rate);
  assert.equal((await api('POST', '/exchange-rates', { token: w.tokens.admin, body: { rate: 10000 } })).status, 201);
  return 10000;
}
async function setThreshold(w, v = 50) {
  const r = await api('PUT', '/finance/settings', { token: w.tokens.admin, body: { dual_threshold_usd: v } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function setTiers(w, dual = 50, admin = 500) {
  const r = await api('PUT', '/finance/settings', { token: w.tokens.admin, body: { dual_threshold_usd: dual, admin_threshold_usd: admin } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function mkHead(name) {
  const u = `fl_${name}_${uniq()}`;
  const id = await insertUser(u, 'head_of_cashiers', null);
  return { id, username: u, token: await tokenFor(u) };
}
async function mkUser(name, role, zoneName = null) {
  const u = `fl_${name}_${uniq()}`;
  const id = await insertUser(u, role, zoneName);
  return { id, username: u, token: await tokenFor(u) };
}

// multipart POST (expenses carry their receipt in the same request).
async function multipart(path, token, fields, file = { data: PNG, name: 'receipt.png', type: 'image/png' }, headers = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, String(v));
  if (file) form.append('receipt', new Blob([file.data], { type: file.type }), file.name);
  const res = await fetch(BASE + '/api/v2' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token, ...headers }, body: form });
  let body = null; try { body = await res.json(); } catch (_) { /* none */ }
  return { status: res.status, body, data: body && body.data };
}

let catId;
async function category(w) {
  if (catId) return catId;
  catId = (await api('GET', '/finance/categories', { token: w.tokens.admin })).data[0].id;
  return catId;
}
async function expenseBody(w, over = {}) {
  return { category_id: await category(w), amount: '10.00', currency: 'USD', payee: 'Test Payee', reason: 'Office supplies purchase', expense_date: await today(), ...over };
}
// The anti-splitting rule sums a recorder's items of the day, so tests that pass the
// shared head token get a FRESH recorder for every item (unless they ask otherwise).
async function recorderFor(w, token) { return token === w.tokens.head ? (await mkHead('r')).token : token; }
async function expense(w, token, over = {}, file, headers) {
  return multipart('/finance/expenses', await recorderFor(w, token), await expenseBody(w, over), file, headers);
}
// A different finance officer gives the second confirmation (admin when asked).
async function confirmWith(w, id, amount, currency = 'USD', asAdmin = false) {
  const token = asAdmin ? w.tokens.admin : (await mkHead('c')).token;
  return api('POST', `/finance/expenses/${id}/second-confirm`, { token, body: { amount: String(amount), currency } });
}
const entriesOf = async (srcType, id) => (await db.query('SELECT * FROM finance_ledger_entries WHERE source_type = $1 AND source_id = $2 ORDER BY id', [srcType, id])).rows;
const balance = async (token, cur = 'USD') => num((await api('GET', '/finance/ledger?limit=1', { token })).body.meta.balances[cur]);
const audit = async (action, id) => (await db.query('SELECT * FROM v2_audit_log WHERE action = $1 AND entity_id = $2 ORDER BY id', [action, id])).rows;
const notes = async (type, id) => (await db.query('SELECT * FROM v2_staff_notifications WHERE event_type = $1 AND entity_id = $2', [type, id])).rows;

// An APPROVED level-2 cashout through the real flow (cashier payments ->
// finance count -> cashier acknowledgement -> second finance confirmation).
async function approvedLevel2(w, { usd = 12, slsh = 0 } = {}) {
  const username = 'fl_cash_' + uniq();
  const id = await insertUser(username, 'cashier', w.zoneA.name);
  const token = await tokenFor(username);
  const pay = async (amount, currency) => {
    const inv = await createInvoice(token, w.custA, 50);
    const r = await api('POST', '/payments', { token, body: { invoice_id: inv.id, amount, currency, method: 'cash' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  };
  if (usd) await pay(usd, 'USD');
  if (slsh) await pay(slsh, 'SLSH');
  const start = iso(Date.now() - 3600e3); const end = iso(Date.now() + 30e3);
  const p = await api('GET', `/cashouts/reconciliation-preview?cashier_id=${id}&period_start=${encodeURIComponent(start)}&period_end=${encodeURIComponent(end)}`, { token: w.tokens.head });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const b = p.data.breakdown.currencies;
  const r = await api('POST', '/cashouts', { token: w.tokens.head, body: {
    zone_id: w.zoneA.id, cashier_id: id, period_start: start, period_end: end, shortage_reason: 'counted by finance',
    cash_count: { USD: { mode: 'manual', total: b.USD.cash.expected, remark: 'c' }, SLSH: { mode: 'manual', total: b.SLSH.cash.expected, remark: 'c' } },
    handed_in_ids: ((p.data.handed_in && p.data.handed_in.items) || []).map((i) => i.id) } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const co = await confirmDual(r.data.id);
  assert.equal(co.status, 'approved', 'both confirmations + exact balance complete the cashout');
  return { id: co.id, row: co, cashier: { id, token } };
}

// ---------------------------------------------------------------- RBAC

test('RBAC matrix: finance roles read/write, gudoomiye read-only, everyone else 403', async () => {
  const w = await setupWorld();
  const reads = ['/finance/meta', '/finance/settings', '/finance/categories', '/finance/expenses', '/finance/other-income', '/finance/ledger', '/finance/ledger/summary', '/finance/overview', '/finance/reports/finance'];
  for (const p of reads) {
    for (const role of ['admin', 'head', 'gudoomiye']) assert.equal((await api('GET', p, { token: w.tokens[role] })).status, 200, `${role} GET ${p}`);
    for (const role of ['cashier', 'collector', 'accountant']) assert.equal((await api('GET', p, { token: w.tokens[role] })).status, 403, `${role} GET ${p}`);
    assert.equal((await api('GET', p)).status, 401, `anonymous GET ${p}`);
  }
  // gudoomiye never writes; cashier / collector never anything
  for (const role of ['gudoomiye', 'cashier', 'collector', 'accountant']) {
    assert.equal((await expense(w, w.tokens[role])).status, 403, `${role} cannot record an expense`);
    assert.equal((await api('POST', '/finance/other-income', { token: w.tokens[role], body: {} })).status, 403);
    assert.equal((await api('POST', '/finance/expenses/1/second-confirm', { token: w.tokens[role], body: {} })).status, 403);
    assert.equal((await api('POST', '/finance/expenses/1/void', { token: w.tokens[role], body: {} })).status, 403);
  }
  // admin-only: categories, settings, adjustments, backfill
  for (const [m, p, body] of [['POST', '/finance/categories', { name_en: 'x1', name_so: 'x1' }], ['PUT', '/finance/categories/1', { sort: 1 }], ['PUT', '/finance/settings', { dual_threshold_usd: 50 }],
    ['POST', '/finance/adjustments', { currency: 'USD', amount: 1, reason: 'long enough reason' }], ['POST', '/finance/ledger/backfill', {}]]) {
    assert.equal((await api(m, p, { token: w.tokens.head, body })).status, 403, `head ${m} ${p}`);
    assert.equal((await api(m, p, { token: w.tokens.gudoomiye, body })).status, 403, `gudoomiye ${m} ${p}`);
  }
  // head may record, admin may too
  assert.equal((await expense(w, w.tokens.head, { amount: '1.00' })).status, 201);
  assert.equal((await expense(w, w.tokens.admin, { amount: '1.00' })).status, 201);
});

// ---------------------------------------------------------------- settings + categories

test('threshold setting: default, strict validation, admin only, audited', async () => {
  const w = await setupWorld();
  await setThreshold(w, 50);
  assert.deepEqual((await api('GET', '/finance/settings', { token: w.tokens.head })).data, { dual_threshold_usd: 50, admin_threshold_usd: 500, default_threshold_usd: 50, default_admin_threshold_usd: 500 });
  for (const bad of [-1, 1000001, '50', null, NaN, 10.123, undefined]) {
    assert.equal((await api('PUT', '/finance/settings', { token: w.tokens.admin, body: { dual_threshold_usd: bad } })).status, 400, `bad ${bad}`);
  }
  const ok = await api('PUT', '/finance/settings', { token: w.tokens.admin, body: { dual_threshold_usd: 75.5 } });
  assert.equal(ok.status, 200);
  assert.equal((await api('GET', '/finance/settings', { token: w.tokens.admin })).data.dual_threshold_usd, 75.5);
  const a = (await db.query(`SELECT * FROM v2_audit_log WHERE action = 'finance.threshold_changed' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.deepEqual([a.before_data.dual_threshold_usd, a.after_data.dual_threshold_usd], [50, 75.5]);
  await setThreshold(w, 50);
});

test('categories: create, duplicate, update, soft-deactivate (never used once inactive), validation', async () => {
  const w = await setupWorld();
  const name = 'Cat ' + uniq();
  const c = await api('POST', '/finance/categories', { token: w.tokens.admin, body: { name_en: name, name_so: 'Qayb ' + name } });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.equal((await api('POST', '/finance/categories', { token: w.tokens.admin, body: { name_en: name.toUpperCase(), name_so: 'x2' } })).status, 409);
  for (const bad of [{}, { name_en: 'a', name_so: 'bb' }, { name_en: 'ok name', name_so: 5 }, { name_en: 'ok name', name_so: 'ok', sort: -1 }, { name_en: 'ok name', name_so: 'ok', active: 'yes' }]) {
    assert.equal((await api('POST', '/finance/categories', { token: w.tokens.admin, body: bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await api('PUT', `/finance/categories/${c.data.id}`, { token: w.tokens.admin, body: { name_so: 'Magac cusub', sort: 5 } })).data.name_so, 'Magac cusub');
  assert.equal((await api('PUT', `/finance/categories/${c.data.id}`, { token: w.tokens.admin, body: {} })).status, 400);
  assert.equal((await api('PUT', '/finance/categories/999999', { token: w.tokens.admin, body: { sort: 1 } })).status, 404);
  const used = await expense(w, w.tokens.head, { category_id: c.data.id, amount: '2.00' });
  assert.equal(used.status, 201);
  assert.equal((await api('PUT', `/finance/categories/${c.data.id}`, { token: w.tokens.admin, body: { active: false } })).data.active, false);
  assert.ok(!(await api('GET', '/finance/categories', { token: w.tokens.head })).data.some((x) => x.id === c.data.id), 'inactive hidden by default');
  assert.ok((await api('GET', '/finance/categories?all=1', { token: w.tokens.head })).data.some((x) => x.id === c.data.id), 'all=1 shows it');
  assert.equal((await expense(w, w.tokens.head, { category_id: c.data.id, amount: '2.00' })).status, 400, 'inactive category cannot take a new expense');
  assert.equal((await api('GET', `/finance/expenses/${used.data.id}`, { token: w.tokens.head })).data.category_name_en, name, 'history keeps the category');
  assert.equal((await audit('finance.category_created', c.data.id)).length, 1);
});

// ---------------------------------------------------------------- expense validation + threshold

test('expense validation: receipt required, strict amount / currency / dates / text / category', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const t = w.tokens.head;
  assert.equal((await expense(w, t, {}, null)).body.error.code, 'RECEIPT_REQUIRED');
  assert.equal((await api('POST', '/finance/expenses', { token: t, body: await expenseBody(w) })).body.error.code, 'RECEIPT_REQUIRED', 'JSON body carries no receipt');
  const bad = [
    { amount: 'abc' }, { amount: '-5' }, { amount: '0' }, { amount: '0.00' }, { amount: '1.234' }, { amount: '' }, { amount: '1e3' }, { amount: '99999999999999999' },
    { currency: 'EUR' }, { currency: '' }, { currency: 'SLSH', amount: '10.5' }, { currency: 'SLSH', amount: '100000000001' }, { amount: '10000001' },
    { payee: 'x' }, { payee: 'p'.repeat(151) }, { reason: 'abcd' }, { reason: 'r'.repeat(1001) },
    { expense_date: '2026-13-40' }, { expense_date: 'yesterday' }, { expense_date: '' }, { expense_date: ct.addDays(await today(), 1) }, { expense_date: ct.addDays(await today(), -91) },
    { category_id: 'x' }, { category_id: '0' }, { category_id: '99999999' }, { zone_id: 'abc' }, { zone_id: '99999999' },
  ];
  for (const b of bad) assert.equal((await expense(w, t, b)).status, 400, JSON.stringify(b));
  const good = await expense(w, t, { payee: '  Padded Payee  ', zone_id: w.zoneA.id });
  assert.equal(good.status, 201, JSON.stringify(good.body));
  assert.equal(good.data.payee, 'Padded Payee');
  assert.equal(good.data.status, 'recorded');
  assert.equal(good.data.zone_id, w.zoneA.id);
  assert.match(good.data.ref_number, /^EXP-\d{6}$/);
});

test('threshold: below / exactly equal = single recorder; above = pending second; SLSH converted at the frozen rate', async () => {
  const w = await setupWorld();
  const prev = await ensureRate(w);
  await ensureRate(w, 10000);
  try {
    await setThreshold(w, 50);
    const t = w.tokens.head;
    const below = await expense(w, t, { amount: '49.99' });
    const equal = await expense(w, t, { amount: '50.00' });
    const above = await expense(w, t, { amount: '50.01' });
    assert.deepEqual([below.data.status, equal.data.status, above.data.status], ['recorded', 'recorded', 'pending_second']);
    assert.deepEqual([below.data.requires_second, equal.data.requires_second, above.data.requires_second], [false, false, true]);
    assert.equal((await entriesOf('expense', equal.data.id)).length, 1);
    assert.equal(num((await entriesOf('expense', equal.data.id))[0].amount), -50);
    assert.equal((await entriesOf('expense', above.data.id)).length, 0, 'no ledger entry before the second confirmation');
    // SLSH at 10000 / USD: 500000 = exactly $50, 500001 is above
    const s1 = await expense(w, t, { amount: '500000', currency: 'SLSH' });
    const s2 = await expense(w, t, { amount: '500001', currency: 'SLSH' });
    assert.equal(s1.data.status, 'recorded'); assert.equal(s2.data.status, 'pending_second');
    assert.equal(num(s1.data.amount_usd), 50); assert.equal(num(s1.data.exchange_rate), 10000);
    assert.ok(s1.data.exchange_rate_id > 0);
    // the rate used is frozen: a new rate does not move amount_usd
    await ensureRate(w, 20000);
    assert.equal(num((await api('GET', `/finance/expenses/${s1.data.id}`, { token: t })).data.amount_usd), 50);
    // threshold 0: every positive amount needs a second confirmation
    await setThreshold(w, 0);
    assert.equal((await expense(w, t, { amount: '0.01' })).data.status, 'pending_second');
    // a changed threshold never rewrites an existing record
    await setTiers(w, 1000, 5000);
    assert.equal((await api('GET', `/finance/expenses/${above.data.id}`, { token: t })).data.status, 'pending_second');
    assert.equal(num((await api('GET', `/finance/expenses/${above.data.id}`, { token: t })).data.threshold_usd), 50, 'threshold snapshot kept');
  } finally {
    await setTiers(w, 50, 500);
    await ensureRate(w, prev);
  }
});

// ---------------------------------------------------------------- maker-checker

test('second confirmation: maker-checker, typed amount, double confirm, ledger entry, audit, notifications', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const rec = await mkHead('rec'); const other = await mkHead('oth');
  const e = await expense(w, rec.token, { amount: '120.00', payee: 'Big Supplier' });
  assert.equal(e.status, 201); assert.equal(e.data.status, 'pending_second');
  const id = e.data.id;
  // notified: other finance officers, never the recorder; bilingual
  const n = await notes('finance.expense_awaiting_second', id);
  assert.ok(n.some((x) => x.recipient_id === other.id) && !n.some((x) => x.recipient_id === rec.id));
  assert.match(n[0].title, / \/ /);
  const before = await balance(w.tokens.admin);
  const c = (token, body) => api('POST', `/finance/expenses/${id}/second-confirm`, { token, body });
  const good = { amount: '120.00', currency: 'USD' };
  assert.equal((await c(rec.token, good)).body.error.code, 'MAKER_CHECKER', 'recorder cannot confirm his own');
  assert.equal((await c(w.tokens.gudoomiye, good)).status, 403);
  assert.equal((await c(other.token, {})).status, 400, 'typed amount required');
  assert.equal((await c(other.token, { amount: 'abc', currency: 'USD' })).status, 400);
  assert.equal((await c(other.token, { amount: '120.00' })).status, 400, 'typed currency required');
  assert.equal((await c(other.token, { amount: '119.99', currency: 'USD' })).body.error.code, 'AMOUNT_MISMATCH');
  assert.equal((await c(other.token, { amount: '120.00', currency: 'SLSH' })).body.error.code, 'AMOUNT_MISMATCH');
  assert.equal((await c(other.token, { ...good, note: 'n'.repeat(501) })).status, 400);
  assert.equal(await balance(w.tokens.admin), before, 'nothing posted yet');
  const ok = await c(other.token, { ...good, note: 'receipt checked' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([ok.data.status, ok.data.second_confirmer_id, ok.data.second_confirm_note], ['confirmed', other.id, 'receipt checked']);
  assert.equal(await balance(w.tokens.admin), before - 120);
  const en = await entriesOf('expense', id);
  assert.equal(en.length, 1); assert.equal(num(en[0].amount), -120); assert.equal(en[0].kind, 'expense'); assert.equal(en[0].currency, 'USD');
  assert.equal((await c(w.tokens.admin, good)).body.error.code, 'ALREADY_CONFIRMED');
  assert.equal((await audit('finance.expense_second_confirmed', id)).length, 1);
  assert.ok((await notes('finance.expense_confirmed', id)).some((x) => x.recipient_id === rec.id));
  // admin may be the second confirmer of a head's record
  const e2 = await expense(w, rec.token, { amount: '300.00' });
  assert.equal((await c2(w.tokens.admin, e2.data.id, { amount: '300.00', currency: 'USD' })).status, 200);
});
const c2 = (token, id, body) => api('POST', `/finance/expenses/${id}/second-confirm`, { token, body });

test('admin override: an admin who recorded it can confirm only with a documented reason (audited, admins told)', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const adm = await mkUser('adm', 'admin');
  const adm2 = await mkUser('adm2', 'admin');
  const e = await expense(w, adm.token, { amount: '200.00' });
  assert.equal(e.data.status, 'pending_second');
  const body = { amount: '200.00', currency: 'USD' };
  assert.equal((await c2(adm.token, e.data.id, body)).body.error.code, 'MAKER_CHECKER');
  assert.equal((await c2(adm.token, e.data.id, { ...body, override_reason: 'short' })).status, 400);
  const ok = await c2(adm.token, e.data.id, { ...body, override_reason: 'No other finance officer is available today' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.data.status, 'confirmed');
  assert.equal((await audit('finance.expense_override_confirmed', e.data.id)).length, 1);
  assert.equal((await entriesOf('expense', e.data.id)).length, 1);
  assert.ok((await notes('finance.expense_override', e.data.id)).some((x) => x.recipient_id === adm2.id));
  // the recorder who is NOT an admin cannot use the override
  const h = await mkHead('ov');
  const e2 = await expense(w, h.token, { amount: '200.00' });
  assert.equal((await c2(h.token, e2.data.id, { ...body, override_reason: 'I really want to confirm this' })).body.error.code, 'MAKER_CHECKER');
});

// ---------------------------------------------------------------- void

test('void: soft, reason >= 10, admin only (recorder may withdraw a pending one), compensating entry, double void 409', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const rec = await mkHead('vr');
  const b0 = await balance(w.tokens.admin);
  const e = await expense(w, rec.token, { amount: '30.00' });
  assert.equal(await balance(w.tokens.admin), b0 - 30);
  const v = (token, id, body) => api('POST', `/finance/expenses/${id}/void`, { token, body });
  assert.equal((await v(rec.token, e.data.id, { reason: 'duplicate entry made by mistake' })).status, 403, 'a recorder cannot void an effective expense');
  assert.equal((await v(w.tokens.head, e.data.id, { reason: 'duplicate entry made by mistake' })).status, 403);
  assert.equal((await v(w.tokens.admin, e.data.id, {})).status, 400);
  assert.equal((await v(w.tokens.admin, e.data.id, { reason: 'too short' })).status, 400);
  const ok = await v(w.tokens.admin, e.data.id, { reason: 'duplicate entry made by mistake' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.data.status, 'voided');
  assert.equal(await balance(w.tokens.admin), b0, 'balance restored');
  const en = await db.query(`SELECT * FROM finance_ledger_entries WHERE source_id = $1 AND source_type IN ('expense', 'expense_void') ORDER BY id`, [e.data.id]);
  assert.equal(en.rows.length, 2, 'original + compensating, nothing deleted');
  assert.equal(en.rows.reduce((s, r) => s + num(r.amount), 0), 0);
  assert.equal(en.rows[1].source_type, 'expense_void'); assert.equal(num(en.rows[1].amount), 30);
  assert.equal((await v(w.tokens.admin, e.data.id, { reason: 'duplicate entry made by mistake' })).body.error.code, 'ALREADY_VOIDED');
  assert.equal((await c2(w.tokens.head, e.data.id, { amount: '30.00', currency: 'USD' })).body.error.code, 'ALREADY_VOIDED');
  assert.equal((await db.query('SELECT 1 FROM finance_expenses WHERE id = $1', [e.data.id])).rows.length, 1, 'the row still exists');
  assert.equal((await audit('finance.expense_voided', e.data.id)).length, 1);
  assert.equal((await api('GET', `/finance/expenses/${e.data.id}`, { token: w.tokens.admin })).data.voided_reason, 'duplicate entry made by mistake');
  // pending: the recorder may withdraw; another head may not; no ledger entries ever
  const p = await expense(w, rec.token, { amount: '500.00' });
  assert.equal((await v((await mkHead('vo')).token, p.data.id, { reason: 'not my expense to withdraw' })).status, 403);
  assert.equal((await v(rec.token, p.data.id, { reason: 'entered the wrong amount' })).status, 200);
  assert.equal((await entriesOf('expense', p.data.id)).length + (await entriesOf('expense_void', p.data.id)).length, 0);
  // admins are told about voids
  assert.ok((await notes('finance.expense_voided', e.data.id)).length >= 1);
});

test('concurrency: two second-confirms and two voids at once -> exactly one winner, one ledger entry', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const rec = await mkHead('cr'); const a = await mkHead('ca'); const b = await mkHead('cb');
  const e = await expense(w, rec.token, { amount: '400.00' });
  const body = { amount: '400.00', currency: 'USD' };
  const rs = await Promise.all([c2(a.token, e.data.id, body), c2(b.token, e.data.id, body)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await entriesOf('expense', e.data.id)).length, 1);
  const vs = await Promise.all([1, 2].map(() => api('POST', `/finance/expenses/${e.data.id}/void`, { token: w.tokens.admin, body: { reason: 'racing void request' } })));
  assert.deepEqual(vs.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await entriesOf('expense_void', e.data.id)).length, 1, 'exactly one compensating entry');
  // confirm racing void on a fresh pending record: either order ends consistent
  const e2 = await expense(w, rec.token, { amount: '410.00' });
  const rr = await Promise.all([c2(a.token, e2.data.id, { amount: '410.00', currency: 'USD' }), api('POST', `/finance/expenses/${e2.data.id}/void`, { token: w.tokens.admin, body: { reason: 'void racing the confirm' } })]);
  assert.ok(rr.every((r) => [200, 409].includes(r.status)));
  const main = (await entriesOf('expense', e2.data.id)).length; const rev = (await entriesOf('expense_void', e2.data.id)).length;
  assert.ok((main === 0 && rev === 0) || (main === 1 && rev === 1), 'never an unreversed entry on a voided expense');
});

// ---------------------------------------------------------------- other income + adjustments

test('other income: threshold + maker-checker + positive ledger entry + void; validation', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const rec = await mkHead('oi'); const other = await mkHead('oi2');
  const mk = async (token, over = {}) => api('POST', '/finance/other-income', { token, body: { amount: 20, currency: 'USD', payer: 'Recycling buyer', reason: 'Sale of scrap metal', income_date: await today(), ...over } });
  for (const bad of [{ amount: 0 }, { amount: -1 }, { amount: 'x' }, { currency: 'EUR' }, { payer: '' }, { reason: 'abc' }, { income_date: 'nope' }, { income_date: ct.addDays(await today(), 2) }]) {
    assert.equal((await mk(rec.token, bad)).status, 400, JSON.stringify(bad));
  }
  const b0 = await balance(w.tokens.admin);
  const small = await mk(rec.token);
  assert.equal(small.status, 201); assert.equal(small.data.status, 'recorded'); assert.match(small.data.ref_number, /^INC-\d{6}$/);
  assert.equal(await balance(w.tokens.admin), b0 + 20);
  const big = await mk(rec.token, { amount: 90 });
  assert.equal(big.data.status, 'pending_second');
  assert.equal(await balance(w.tokens.admin), b0 + 20);
  assert.equal((await api('POST', `/finance/other-income/${big.data.id}/second-confirm`, { token: rec.token, body: { amount: 90, currency: 'USD' } })).status, 403);
  assert.equal((await api('POST', `/finance/other-income/${big.data.id}/second-confirm`, { token: other.token, body: { amount: 91, currency: 'USD' } })).status, 409);
  assert.equal((await api('POST', `/finance/other-income/${big.data.id}/second-confirm`, { token: other.token, body: { amount: 90, currency: 'USD' } })).status, 200);
  assert.equal(await balance(w.tokens.admin), b0 + 110);
  assert.equal(num((await entriesOf('other_income', big.data.id))[0].amount), 90);
  assert.equal((await api('POST', `/finance/other-income/${big.data.id}/void`, { token: w.tokens.head, body: { reason: 'wrongly recorded income' } })).status, 403);
  assert.equal((await api('POST', `/finance/other-income/${big.data.id}/void`, { token: w.tokens.admin, body: { reason: 'wrongly recorded income' } })).status, 200);
  assert.equal(await balance(w.tokens.admin), b0 + 20);
  assert.equal((await entriesOf('other_income_void', big.data.id)).length, 1);
  assert.equal((await audit('finance.other_income_voided', big.data.id)).length, 1);
});

test('adjustments: admin only, reason + non-zero + bounds, signed ledger entry, audited, admins notified', async () => {
  const w = await setupWorld();
  const adm2 = await mkUser('adjadm', 'admin');
  const post = (body, token = w.tokens.admin) => api('POST', '/finance/adjustments', { token, body });
  for (const bad of [{}, { currency: 'USD', amount: 0, reason: 'a long enough reason' }, { currency: 'USD', amount: 5, reason: 'short' }, { currency: 'EUR', amount: 5, reason: 'a long enough reason' },
    { currency: 'SLSH', amount: 5.5, reason: 'a long enough reason' }, { currency: 'USD', amount: 'abc', reason: 'a long enough reason' }, { currency: 'USD', amount: 1e12, reason: 'a long enough reason' },
    { currency: 'USD', amount: 5, reason: 'a long enough reason', entry_date: ct.addDays(await today(), 3) }, { currency: 'USD', amount: 5, reason: 'a long enough reason', zone_id: 99999999 }]) {
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post({ currency: 'USD', amount: 5, reason: 'a long enough reason' }, w.tokens.head)).status, 403);
  const b0 = await balance(w.tokens.admin); const s0 = await balance(w.tokens.admin, 'SLSH');
  const up = await post({ currency: 'USD', amount: 25.5, reason: 'Opening cash counted in the safe' });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const down = await post({ currency: 'SLSH', amount: -100000, reason: 'Bank charge not previously recorded' });
  assert.equal(down.status, 201);
  assert.equal(await balance(w.tokens.admin), b0 + 25.5); assert.equal(await balance(w.tokens.admin, 'SLSH'), s0 - 100000);
  assert.equal(num((await entriesOf('adjustment', up.data.id))[0].amount), 25.5);
  assert.equal((await audit('finance.adjustment_posted', up.data.id)).length, 1);
  assert.ok((await notes('finance.adjustment_posted', up.data.id)).some((x) => x.recipient_id === adm2.id));
});

// ---------------------------------------------------------------- ledger derivation from cashouts

test('ledger derivation: approved level-2 cashout posts income per currency, exactly once; not for pending / rejected / level 1', async () => {
  const w = await setupWorld();
  await ensureRate(w);
  const b0 = await balance(w.tokens.admin); const s0 = await balance(w.tokens.admin, 'SLSH');
  const a = await approvedLevel2(w, { usd: 12, slsh: 20000 });
  const en = await entriesOf('cashout', a.id);
  assert.deepEqual(en.map((e) => [e.currency, num(e.amount), e.kind, e.zone_id]).sort(), [['SLSH', 20000, 'income_cashout', w.zoneA.id], ['USD', 12, 'income_cashout', w.zoneA.id]]);
  assert.equal(await balance(w.tokens.admin), b0 + 12); assert.equal(await balance(w.tokens.admin, 'SLSH'), s0 + 20000);
  assert.equal(en[0].entry_date, await today());
  // idempotent: posting again changes nothing
  const client = await db.connect();
  try { assert.equal((await L.postCashoutIncome(client, (await db.query('SELECT * FROM cashouts WHERE id = $1', [a.id])).rows[0])).length, 0); } finally { client.release(); }
  assert.deepEqual(await (await api('POST', '/finance/ledger/backfill', { token: w.tokens.admin })).data.entries, 0);
  assert.equal((await entriesOf('cashout', a.id)).length, 2);
  // a pending level-2 posts nothing, and neither does a rejected one
  const cashier = await mkUser('pend', 'cashier', w.zoneA.name);
  const inv = await createInvoice(cashier.token, w.custA, 50);
  assert.equal((await api('POST', '/payments', { token: cashier.token, body: { invoice_id: inv.id, amount: 7, currency: 'USD', method: 'cash' } })).status, 201);
  const start = iso(Date.now() - 3600e3); const end = iso(Date.now() + 30e3);
  const p = (await api('GET', `/cashouts/reconciliation-preview?cashier_id=${cashier.id}&period_start=${encodeURIComponent(start)}&period_end=${encodeURIComponent(end)}`, { token: w.tokens.head })).data;
  const co = (await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: cashier.id, period_start: start, period_end: end, shortage_reason: 'x counted',
    cash_count: { USD: { mode: 'manual', total: p.breakdown.currencies.USD.cash.expected, remark: 'c' }, SLSH: { mode: 'manual', total: 0, remark: 'c' } }, handed_in_ids: [] } })).data;
  assert.equal((await entriesOf('cashout', co.id)).length, 0, 'pending');
  const rej = await api('PUT', `/cashouts/${co.id}/reject`, { token: w.tokens.admin, body: { reason: 'recount needed' } });
  assert.equal(rej.status, 200, JSON.stringify(rej.body));
  assert.equal((await entriesOf('cashout', co.id)).length, 0, 'rejected');
  assert.equal(await balance(w.tokens.admin), b0 + 12);
  // ledger rows name their cashout
  const l = (await api('GET', `/finance/ledger?source_type=cashout&limit=100`, { token: w.tokens.admin })).data.find((r) => r.source_id === a.id && r.currency === 'USD');
  assert.equal(l.source_ref, a.row.cashout_number);
  assert.equal((await audit('finance.income_posted', a.id)).length, 1);
});

test('admin approval path (non-automatic) also posts income; legacy USD-only row; backfill restores missing entries; ledger is append-only', async () => {
  const w = await setupWorld();
  await ensureRate(w);
  const a = await approvedLevel2(w, { usd: 9 });
  // append-only: UPDATE and DELETE are refused by the database itself
  await assert.rejects(() => db.query('UPDATE finance_ledger_entries SET amount = 1 WHERE source_id = $1 AND source_type = $2', [a.id, 'cashout']), /append-only/);
  await assert.rejects(() => db.query('DELETE FROM finance_ledger_entries WHERE source_id = $1 AND source_type = $2', [a.id, 'cashout']), /append-only/);
  // simulate a cashout approved before the ledger existed (entries removed with the guard off)
  await db.query('ALTER TABLE finance_ledger_entries DISABLE TRIGGER trg_finance_ledger_append_only');
  try {
    await db.query('DELETE FROM finance_ledger_entries WHERE source_id = $1 AND source_type = $2', [a.id, 'cashout']);
  } finally { await db.query('ALTER TABLE finance_ledger_entries ENABLE TRIGGER trg_finance_ledger_append_only'); }
  assert.equal((await entriesOf('cashout', a.id)).length, 0);
  const bad = (await integrity.runIntegrityChecks()).violations.filter((v) => v.check === 'finance_cashout_income' && v.id === a.id);
  assert.ok(bad.length >= 1, 'integrity flags the missing income');
  const r = await api('POST', '/finance/ledger/backfill', { token: w.tokens.admin });
  assert.equal(r.status, 200);
  assert.ok(r.data.cashouts >= 1);
  assert.deepEqual((await entriesOf('cashout', a.id)).map((e) => [e.currency, num(e.amount)]), [['USD', 9]]);
  assert.equal((await api('POST', '/finance/ledger/backfill', { token: w.tokens.admin })).data.entries, 0, 'second run is a no-op');
  assert.ok((await db.query("SELECT 1 FROM v2_audit_log WHERE action = 'finance.ledger_backfill'")).rows.length >= 1);
  // legacy-shaped row (no counted breakdown): USD-equivalent actual_amount
  assert.deepEqual(L.cashoutIncomeLines({ breakdown: null, actual_amount: '33.5' }), { USD: 33.5, SLSH: 0, legacy: true });
  assert.deepEqual(L.cashoutIncomeLines({ breakdown: { mode: 'counted', totals: { USD: { actual: 4 }, SLSH: { actual: 15000 } } } }), { USD: 4, SLSH: 15000, legacy: false });
});

// ---------------------------------------------------------------- attachments

test('receipts: type, content sniffing, size, antivirus, authorised download, extra receipts', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const t = w.tokens.head;
  const text = await expense(w, t, {}, { data: Buffer.from('just text'), name: 'a.txt', type: 'text/plain' });
  assert.equal(text.status, 400); assert.equal(text.body.error.code, 'RECEIPT_REQUIRED');
  const spoof = await expense(w, t, {}, { data: Buffer.from('MZ not an image at all'), name: 'x.png', type: 'image/png' });
  assert.equal(spoof.status, 400, 'content does not match the claimed type');
  const big = await expense(w, t, {}, { data: Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024 + 10)]), name: 'big.png', type: 'image/png' });
  assert.equal(big.status, 400, 'over 10 MB');
  const virus = await expense(w, t, {}, { data: Buffer.concat([PNG, Buffer.from(EICAR)]), name: 'evil.png', type: 'image/png' });
  assert.equal(virus.status, 422); assert.equal(virus.body.error.code, 'MALWARE_DETECTED');
  assert.equal((await db.query(`SELECT 1 FROM finance_expenses WHERE payee = 'Test Payee' AND created_at > NOW() - interval '1 minute' AND amount = 10 AND id > 0 AND reason = 'x'`)).rows.length, 0);
  const ok = await expense(w, t, { zone_id: w.zoneA.id }, { data: PDF, name: 'inv.pdf', type: 'application/pdf' });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const d = (await api('GET', `/finance/expenses/${ok.data.id}`, { token: t })).data;
  assert.equal(d.attachments.length, 1); assert.equal(d.attachments[0].mime_type, 'application/pdf');
  assert.ok(!('storage_path' in d.attachments[0]), 'storage path never leaves the server');
  const file = (token, id, att) => fetch(`${BASE}/api/v2/finance/expenses/${id}/attachments/${att}/file`, { headers: { Authorization: 'Bearer ' + token } });
  const dl = await file(t, ok.data.id, d.attachments[0].id);
  assert.equal(dl.status, 200); assert.equal(dl.headers.get('content-type').startsWith('application/pdf'), true); assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await dl.text()).startsWith('%PDF-'), true);
  assert.equal((await file(w.tokens.gudoomiye, ok.data.id, d.attachments[0].id)).status, 200, 'district manager reads receipts of his district');
  for (const role of ['cashier', 'collector']) assert.equal((await file(w.tokens[role], ok.data.id, d.attachments[0].id)).status, 403);
  assert.equal((await fetch(`${BASE}/api/v2/finance/expenses/${ok.data.id}/attachments/${d.attachments[0].id}/file`)).status, 401);
  assert.equal((await file(t, ok.data.id, 999999)).status, 404);
  assert.equal((await file(t, 999999, d.attachments[0].id)).status, 404);
  // an attachment id of another expense cannot be reached through this expense
  const other = await expense(w, t, {});
  assert.equal((await file(t, other.data.id, d.attachments[0].id)).status, 404);
  // extra receipt
  const extra = await multipart(`/finance/expenses/${ok.data.id}/attachments`, t, {}, { data: PNG, name: 'more.png', type: 'image/png' });
  assert.equal(extra.status, 201, JSON.stringify(extra.body));
  assert.equal((await multipart(`/finance/expenses/${ok.data.id}/attachments`, t, {}, null)).status, 400);
  assert.equal((await multipart(`/finance/expenses/${ok.data.id}/attachments`, w.tokens.gudoomiye, {}, { data: PNG, name: 'm.png', type: 'image/png' })).status, 403);
  assert.equal((await audit('finance.expense_attachment_added', ok.data.id)).length, 1);
  await api('POST', `/finance/expenses/${ok.data.id}/void`, { token: w.tokens.admin, body: { reason: 'voiding to test attachments' } });
  assert.equal((await multipart(`/finance/expenses/${ok.data.id}/attachments`, t, {}, { data: PNG, name: 'm.png', type: 'image/png' })).body.error.code, 'ALREADY_VOIDED');
});

// ---------------------------------------------------------------- list, filters, pagination, zone scope

test('expense list: pagination, filters, search (wildcards are literal), strict query validation', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const t = w.tokens.head;
  const key = uniq();
  const d1 = await daysAgo(3); const d2 = await daysAgo(2);
  const cat = (await api('POST', '/finance/categories', { token: w.tokens.admin, body: { name_en: 'List cat ' + key, name_so: 'List cat so ' + key } })).data;
  const mk = (over) => expense(w, t, { category_id: cat.id, ...over });
  const e1 = await mk({ payee: `Alpha ${key}`, expense_date: d1, amount: '5.00' });
  const e2 = await mk({ payee: `Beta ${key}`, expense_date: d2, amount: '60.00' });
  const e3 = await mk({ payee: `Gamma 100%${key}`, expense_date: d2, amount: '7', currency: 'SLSH' });
  assert.deepEqual([e1.status, e2.status, e3.status], [201, 201, 201]);
  const list = (q) => api('GET', `/finance/expenses?${q}`, { token: t });
  const all = await list(`category_id=${cat.id}&limit=2`);
  assert.equal(all.body.meta.total, 3); assert.equal(all.body.meta.total_pages, 2); assert.equal(all.data.length, 2);
  assert.equal((await list(`category_id=${cat.id}&limit=2&page=2`)).data.length, 1);
  assert.equal((await list(`category_id=${cat.id}&page=3`)).data.length, 0);
  assert.equal((await list(`category_id=${cat.id}&status=pending_second`)).body.meta.total, 1);
  assert.equal((await list(`category_id=${cat.id}&currency=SLSH`)).body.meta.total, 1);
  assert.equal((await list(`category_id=${cat.id}&date_from=${d2}`)).body.meta.total, 2);
  assert.equal((await list(`category_id=${cat.id}&date_to=${d1}`)).body.meta.total, 1);
  assert.equal((await list(`category_id=${cat.id}&q=beta`)).body.meta.total, 1);
  assert.equal((await list(`category_id=${cat.id}&q=100%25`)).body.meta.total, 1, '% matches a literal percent only');
  assert.equal((await list(`category_id=${cat.id}&q=%25`)).body.meta.total, 1);
  assert.equal((await list(`category_id=${cat.id}&q=_`)).body.meta.total, 0, '_ is not a wildcard');
  assert.equal((await list(`q=${e2.data.ref_number}`)).body.meta.total, 1, 'search by number');
  assert.equal(all.data[0].category_name_en, 'List cat ' + key);
  const row = (await api('GET', `/finance/expenses?category_id=${cat.id}`, { token: w.tokens.admin })).data.find((r) => r.id === e2.data.id);
  assert.deepEqual([row.can_second_confirm, row.can_void], [true, true], 'admin may confirm another recorder\'s pending item and void it');
  for (const bad of ['page=0', 'page=abc', 'limit=0', 'limit=101', 'limit=-1', 'status=zzz', 'currency=EUR', 'date_from=2026-02-30', 'date_from=2026-02-02&date_to=2026-01-01', 'category_id=x', 'zone_id=1;drop', `q=${'x'.repeat(101)}`]) {
    assert.equal((await list(bad)).status, 400, bad);
  }
  assert.equal((await api('GET', '/finance/expenses/abc', { token: t })).status, 400);
  assert.equal((await api('GET', '/finance/expenses/99999999', { token: t })).status, 404);
  const det = (await api('GET', `/finance/expenses/${e1.data.id}`, { token: t })).data;
  assert.ok(det.timeline.some((x) => x.action === 'finance.expense_recorded') && Array.isArray(det.ledger_entries) && det.ledger_entries.length === 1);
});

test('zone scoping is fail-closed: gudoomiye sees only his district; one without a zone sees nothing; never writes', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const key = uniq();
  const inA = await expense(w, w.tokens.head, { payee: `InA ${key}`, zone_id: w.zoneA.id });
  const inB = await expense(w, w.tokens.head, { payee: `InB ${key}`, zone_id: w.zoneB.id });
  const none = await expense(w, w.tokens.head, { payee: `NoZone ${key}` });
  const g = w.tokens.gudoomiye;
  const seen = (await api('GET', `/finance/expenses?q=${key}`, { token: g })).data.map((r) => r.id);
  assert.deepEqual(seen, [inA.data.id]);
  assert.equal((await api('GET', `/finance/expenses/${inB.data.id}`, { token: g })).status, 404);
  assert.equal((await api('GET', `/finance/expenses/${none.data.id}`, { token: g })).status, 404);
  assert.equal((await api('GET', `/finance/expenses/${inA.data.id}`, { token: g })).status, 200);
  assert.equal((await api('GET', `/finance/expenses?q=${key}&zone_id=${w.zoneB.id}`, { token: g })).body.meta.total, 1, 'a zone filter cannot widen the scope');
  const led = (await api('GET', '/finance/ledger?limit=100', { token: g })).data;
  assert.ok(led.every((e) => e.zone_id === w.zoneA.id), 'ledger rows of his district only');
  assert.ok(led.some((e) => e.source_id === inA.data.id));
  const lz = await mkUser('nozone', 'gudoomiye', null);
  assert.equal((await api('GET', `/finance/expenses?q=${key}`, { token: lz.token })).body.meta.total, 0);
  assert.equal((await api('GET', '/finance/ledger', { token: lz.token })).body.meta.total, 0);
  assert.equal((await api('GET', `/finance/expenses/${inA.data.id}`, { token: lz.token })).status, 404);
  const sum = (await api('GET', '/finance/ledger/summary', { token: lz.token })).data;
  assert.equal(sum.currencies.USD.closing, 0);
  const rep = (await api('GET', '/finance/reports/finance', { token: lz.token })).data;
  assert.equal(rep.summary.currencies.USD.expenses, 0);
  assert.equal(rep.by_district, null, 'the per-district breakdown is the owner view');
  // attachments obey the same scope
  const att = (await api('GET', `/finance/expenses/${inB.data.id}`, { token: w.tokens.head })).data.attachments[0].id;
  assert.equal((await fetch(`${BASE}/api/v2/finance/expenses/${inB.data.id}/attachments/${att}/file`, { headers: { Authorization: 'Bearer ' + g } })).status, 404);
});

// ---------------------------------------------------------------- ledger math, summary, reports

test('ledger running balance, summary (opening / income / expenses / closing) and USD conversion note', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const d1 = await daysAgo(6); const d2 = await daysAgo(5);
  const adm = w.tokens.admin;
  const s0 = (await api('GET', `/finance/ledger/summary?from=${d1}&to=${d2}`, { token: adm })).data;
  await expense(w, w.tokens.head, { amount: '10.00', expense_date: d1 });
  await expense(w, w.tokens.head, { amount: '5.00', expense_date: d2 });
  await expense(w, w.tokens.head, { amount: '2000', currency: 'SLSH', expense_date: d2 });
  assert.equal((await api('POST', '/finance/other-income', { token: w.tokens.head, body: { amount: 3, currency: 'USD', payer: 'Buyer', reason: 'Scrap sale proceeds', income_date: d2 } })).status, 201);
  assert.equal((await api('POST', '/finance/adjustments', { token: adm, body: { currency: 'USD', amount: -1, reason: 'Rounding correction note', entry_date: d2 } })).status, 201);
  const s = (await api('GET', `/finance/ledger/summary?from=${d2}&to=${d2}`, { token: adm })).data;
  const usd = s.currencies.USD;
  assert.equal(usd.expenses, 5); assert.equal(usd.income_other, 3); assert.equal(usd.adjustments, -1); assert.equal(usd.net, -3);
  assert.equal(usd.closing, Number((usd.opening + usd.net).toFixed(2)), 'closing = opening + net');
  assert.equal(s.currencies.SLSH.expenses, 2000);
  assert.ok(s.rate_note && s.rate_note.rate > 0 && /1 USD = /.test(s.rate_note.note));
  assert.equal(typeof s.converted_usd.closing, 'number');
  const whole = (await api('GET', `/finance/ledger/summary?from=${d1}&to=${d2}`, { token: adm })).data;
  assert.equal(Number((whole.currencies.USD.closing - s0.currencies.USD.closing).toFixed(2)), -13, 'whole-range delta');
  // running balance per currency on the ledger page: consecutive USD rows differ by their amounts
  const led = (await api('GET', `/finance/ledger?currency=USD&date_from=${d1}&date_to=${d2}&limit=100`, { token: adm })).data;
  const asc = [...led].reverse();
  for (let i = 1; i < asc.length; i++) assert.equal(Number((asc[i].balance_after - asc[i - 1].balance_after).toFixed(2)), asc[i].amount);
  assert.equal((await api('GET', `/finance/ledger?kind=expense&date_from=${d1}&date_to=${d2}&limit=100`, { token: adm })).data.every((e) => e.kind === 'expense'), true);
  assert.equal((await api('GET', '/finance/ledger?kind=nope', { token: adm })).status, 400);
  assert.equal((await api('GET', '/finance/ledger/summary?from=2026-01-05&to=2026-01-01', { token: adm })).status, 400);
  assert.equal((await api('GET', '/finance/ledger/summary?from=2020-01-01&to=2026-01-01', { token: adm })).status, 400, 'range cap');
});

test('owner report: day / week / month grouping, categories, per-district for admin only, running closing balance', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const key = uniq();
  const cat = (await api('POST', '/finance/categories', { token: w.tokens.admin, body: { name_en: 'Rep cat ' + key, name_so: 'Rep so ' + key } })).data;
  const from = await daysAgo(80); const to = ct.addDays(from, 9);
  const mid = ct.addDays(from, 4);
  // older than 7 days: forced through the second confirmation, then they hit the ledger on their business date
  for (const [amount, cur, date, zone] of [['8.00', 'USD', from, w.zoneA.id], ['4.00', 'USD', mid, w.zoneB.id], ['1000', 'SLSH', mid, undefined]]) {
    const e = await expense(w, w.tokens.head, { category_id: cat.id, amount, currency: cur, expense_date: date, zone_id: zone });
    assert.equal(e.data.status, 'pending_second');
    assert.equal((await confirmWith(w, e.data.id, amount, cur)).status, 200);
  }
  const get = (group, token = w.tokens.admin, extra = '') => api('GET', `/finance/reports/finance?from=${from}&to=${to}&group=${group}${extra}`, { token });
  const day = (await get('day')).data;
  assert.equal(day.periods.length, 10);
  const pf = day.periods[0]; const pm = day.periods[4];
  assert.equal(pf.currencies.USD.expenses, 8); assert.equal(pm.currencies.USD.expenses, 4); assert.equal(pm.currencies.SLSH.expenses, 1000);
  assert.equal(day.periods[9].currencies.USD.closing, Number((day.summary.currencies.USD.opening - 12).toFixed(2)) + day.periods.reduce((s, p) => s + p.currencies.USD.income, 0), 'closing carries forward');
  assert.equal(day.expenses_by_category.find((c) => c.category_id === cat.id && c.currency === 'USD').amount, 12);
  assert.equal(pm.expenses_by_category.length, 2);
  const week = (await get('week')).data;
  assert.ok(week.periods.length >= 2 && week.periods.length <= 3);
  assert.equal(week.periods.reduce((s, p) => s + p.currencies.USD.expenses, 0), 12);
  assert.equal(week.periods[0].period_start, from, 'first bucket is clipped to the range start');
  const month = (await get('month')).data;
  assert.ok(month.periods.length >= 1 && month.periods.length <= 2);
  assert.equal(month.periods.reduce((s, p) => s + p.currencies.USD.expenses, 0), 12);
  // per-district only for the owner
  const adm = day.by_district;
  assert.ok(Array.isArray(adm));
  assert.equal(adm.find((d) => d.zone_id === w.zoneA.id).currencies.USD.expenses >= 8, true);
  assert.equal((await get('day', w.tokens.head)).data.by_district, null);
  const g = (await get('day', w.tokens.gudoomiye)).data;
  assert.equal(g.by_district, null); assert.equal(g.summary.currencies.USD.expenses, 8, 'gudoomiye: his district only');
  for (const bad of ['group=hour', 'from=nope', `to=${to}&from=${await daysAgo(1)}`]) assert.equal((await api('GET', `/finance/reports/finance?${bad}`, { token: w.tokens.admin })).status, 400, bad);
  assert.equal(day.awaiting_second_confirmation.count >= 0, true);
  // existing reports are untouched by phase 4
  for (const p of ['/reports/financial-summary?period=this_month', '/reports/cashout-summary?period=this_month', '/reports/revenue?period=this_month']) assert.equal((await api('GET', p, { token: w.tokens.admin })).status, 200, p);
  assert.equal((await api('GET', '/cashouts?limit=1', { token: w.tokens.admin })).status, 200);
});

test('CSV export is formula-injection safe and numbers stay numbers; Word document; both audited', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  // unit
  assert.equal(R.csvCell('=1+1'), `"'=1+1"`); assert.equal(R.csvCell('+cmd'), `"'+cmd"`); assert.equal(R.csvCell('-2+3'), `"'-2+3"`); assert.equal(R.csvCell('@SUM(A1)'), `"'@SUM(A1)"`);
  assert.equal(R.csvCell('\tx'), `"'\tx"`); assert.equal(R.csvCell('\rx'), `"'\rx"`); assert.equal(R.csvCell('plain'), '"plain"'); assert.equal(R.csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(R.csvCell(-12.5), '"-12.5"', 'a negative NUMBER is not prefixed'); assert.equal(R.csvCell(null), '""');
  // end to end: a category named like a formula
  const evil = await api('POST', '/finance/categories', { token: w.tokens.admin, body: { name_en: `=HYPERLINK("http://evil.example","x") ${uniq()}`, name_so: 'xx evil' } });
  assert.equal(evil.status, 201);
  const from = await daysAgo(60); const to = ct.addDays(from, 2);
  const ev = await expense(w, w.tokens.head, { category_id: evil.data.id, amount: '3.00', expense_date: from });
  assert.equal((await confirmWith(w, ev.data.id, '3.00')).status, 200);
  const res = await fetch(`${BASE}/api/v2/finance/reports/finance/export.csv?from=${from}&to=${to}&group=day`, { headers: { Authorization: 'Bearer ' + w.tokens.admin } });
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /^text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="finance-/);
  const csv = await res.text();
  assert.ok(csv.replace(/^\uFEFF/, '').startsWith('"Section"'), 'header row first (fetch strips the BOM)');
  assert.ok(csv.includes(`"'=HYPERLINK(`), 'formula neutralised');
  assert.ok(!csv.split('\r\n').some((l) => /(^|,)"=/.test(l)), 'no cell starts with =');
  assert.ok(csv.split('\r\n').length >= 7);
  const doc = await fetch(`${BASE}/api/v2/finance/reports/finance/document.docx?from=${from}&to=${to}&group=week`, { headers: { Authorization: 'Bearer ' + w.tokens.head } });
  assert.equal(doc.status, 200); assert.match(doc.headers.get('content-type'), /wordprocessingml/);
  assert.equal(Buffer.from(await doc.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  for (const role of ['cashier', 'collector']) {
    assert.equal((await fetch(`${BASE}/api/v2/finance/reports/finance/export.csv`, { headers: { Authorization: 'Bearer ' + w.tokens[role] } })).status, 403);
    assert.equal((await fetch(`${BASE}/api/v2/finance/reports/finance/document.docx`, { headers: { Authorization: 'Bearer ' + w.tokens[role] } })).status, 403);
  }
  assert.equal((await fetch(`${BASE}/api/v2/finance/reports/finance/export.csv?group=bad`, { headers: { Authorization: 'Bearer ' + w.tokens.admin } })).status, 400);
  const rows = (await db.query(`SELECT after_data FROM v2_audit_log WHERE action = 'report.export' AND after_data->>'category' = 'finance' ORDER BY id DESC LIMIT 2`)).rows;
  assert.deepEqual(rows.map((r) => r.after_data.format).sort(), ['csv', 'docx']);
});

test('overview: balances, this-month figures, awaiting counts and a 30-day trend', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  await expense(w, w.tokens.head, { amount: '999.00' });
  const o = (await api('GET', '/finance/overview', { token: w.tokens.head })).data;
  assert.equal(o.trend.length, 30);
  assert.ok(o.awaiting_second.expenses.count >= 1 && o.awaiting_second.expenses.amount_usd >= 999);
  assert.equal(typeof o.balances.USD, 'number'); assert.equal(o.dual_threshold_usd, 50);
  assert.ok(o.month.USD && typeof o.month.USD.expenses === 'number');
  assert.equal(o.trend[29].USD.closing, o.balances.USD, 'last trend point is today\'s balance');
  assert.equal((await api('GET', '/finance/overview', { token: w.tokens.gudoomiye })).status, 200);
});

// ---------------------------------------------------------------- integrity, monitor, taxonomy

test('integrity: a healthy ledger passes; tampering with sources / entries / threshold is reported', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const a = await approvedLevel2(w, { usd: 6 });
  const rec = await mkHead('ir'); const oth = await mkHead('io');
  const e = await expense(w, rec.token, { amount: '70.00' });
  assert.equal((await c2(oth.token, e.data.id, { amount: '70.00', currency: 'USD' })).status, 200);
  const small = await expense(w, rec.token, { amount: '4.00' });
  await api('POST', `/finance/expenses/${small.data.id}/void`, { token: w.tokens.admin, body: { reason: 'integrity test void' } });
  const fin = async () => (await integrity.runIntegrityChecks()).violations.filter((v) => /^finance_/.test(v.check));
  assert.deepEqual((await fin()).filter((v) => [a.id, e.data.id, small.data.id].includes(v.id)), [], 'no violations for healthy rows');
  // a confirmed expense whose entry is missing, a stray orphan entry, an above-threshold record that skipped the second confirmation
  const cid = await category(w);
  const ins = async (status, amount, extra = '') => (await db.query(
    `INSERT INTO finance_expenses (ref_number, category_id, amount, currency, amount_usd, payee, reason, expense_date, requires_second, threshold_usd, status, recorded_by, second_confirmer_id ${extra ? ', ' + extra.cols : ''})
     VALUES ('EXPX-' || nextval('finance_expense_seq'), $1, $2, 'USD', $2, 'Tamper', 'tamper reason', CURRENT_DATE, $3, 50, $4, $5, $6 ${extra ? ', ' + extra.vals : ''}) RETURNING id`,
    [cid, amount, status === 'pending_second', status, rec.id, status === 'confirmed' ? oth.id : null])).rows[0].id;
  const missing = await ins('confirmed', 80);
  const skipped = await ins('recorded', 90);
  const hidden = (await db.query(
    `INSERT INTO finance_expenses (ref_number, category_id, amount, currency, amount_usd, payee, reason, expense_date, requires_second, threshold_usd, status, recorded_by)
     VALUES ('EXPX-' || nextval('finance_expense_seq'), $1, 75, 'USD', 75, 'Tamper', 'tamper reason', CURRENT_DATE, FALSE, 50, 'recorded', $2) RETURNING id`, [cid, rec.id])).rows[0].id;
  const vs = await fin();
  const has = (check, id) => vs.some((v) => v.check === check && v.id === id);
  assert.ok(has('finance_movement', missing), 'confirmed without a ledger entry');
  assert.ok(has('finance_movement', skipped), 'above threshold recorded as final');
  assert.ok(has('finance_movement', hidden), 'above the threshold without requiring a second confirmation');
  assert.ok(vs.some((v) => v.check === 'finance_balance'), 'balance no longer equals its sources');
  await db.query('DELETE FROM finance_expenses WHERE id = ANY($1)', [[missing, skipped, hidden]]);
  // duplicate source entries are impossible (UNIQUE)
  await assert.rejects(() => db.query(`INSERT INTO finance_ledger_entries (entry_date, kind, currency, amount, source_type, source_id) VALUES (CURRENT_DATE, 'expense', 'USD', -70, 'expense', $1)`, [e.data.id]), /uq_finance_ledger_source|duplicate/);
  // an entry whose source vanished
  await db.query(`INSERT INTO finance_ledger_entries (entry_date, kind, currency, amount, source_type, source_id) VALUES (CURRENT_DATE, 'adjustment', 'USD', 1, 'adjustment', 987654)`);
  const orph = await fin();
  assert.ok(orph.some((v) => v.check === 'finance_orphan_entry'));
  assert.ok(orph.some((v) => v.check === 'finance_balance'));
  await db.query('ALTER TABLE finance_ledger_entries DISABLE TRIGGER trg_finance_ledger_append_only');
  try { await db.query(`DELETE FROM finance_ledger_entries WHERE source_id = 987654 AND source_type = 'adjustment'`); } finally { await db.query('ALTER TABLE finance_ledger_entries ENABLE TRIGGER trg_finance_ledger_append_only'); }
  assert.deepEqual((await fin()), [], 'clean again after cleanup');
});

test('DB constraints: a self-confirmation without an override, and a void without a reason, cannot be stored', async () => {
  const w = await setupWorld();
  const cid = await category(w);
  const base = (cols, vals) => db.query(
    `INSERT INTO finance_expenses (ref_number, category_id, amount, currency, amount_usd, payee, reason, expense_date, requires_second, threshold_usd, status, recorded_by ${cols})
     VALUES ('EXPC-' || nextval('finance_expense_seq'), $1, 5, 'USD', 5, 'p', 'r reason', CURRENT_DATE, FALSE, 50, ${vals.status} , 7 ${vals.rest})`, [cid]);
  await assert.rejects(() => base(', second_confirmer_id', { status: `'confirmed'`, rest: ', 7' }), /distinct_confirmer/);
  await assert.rejects(() => base('', { status: `'voided'`, rest: '' }), /voided_has_reason/);
  await assert.rejects(() => base('', { status: `'confirmed'`, rest: '' }), /confirmed_has_confirmer/);
  await assert.rejects(() => db.query(`INSERT INTO finance_ledger_entries (entry_date, kind, currency, amount, source_type, source_id) VALUES (CURRENT_DATE, 'expense', 'EUR', 1, 'expense', 1)`), /check/);
  await assert.rejects(() => db.query(`INSERT INTO finance_ledger_entries (entry_date, kind, currency, amount, source_type, source_id) VALUES (CURRENT_DATE, 'expense', 'USD', 0, 'expense', 1)`), /check/);
});

test('monitor: an expense awaiting the second confirmation for over 24 h alerts once per day, never the recorder', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setThreshold(w, 50);
  const rec = await mkHead('mr'); const oth = await mkHead('mo');
  const fresh = await expense(w, rec.token, { amount: '300.00' });
  const old = await expense(w, rec.token, { amount: '301.00' });
  const inc = await api('POST', '/finance/other-income', { token: rec.token, body: { amount: 400, currency: 'USD', payer: 'Buyer', reason: 'Large one off sale', income_date: await today() } });
  await db.query(`UPDATE finance_expenses SET created_at = NOW() - interval '30 hours' WHERE id = $1`, [old.data.id]);
  await db.query(`UPDATE finance_other_income SET created_at = NOW() - interval '30 hours' WHERE id = $1`, [inc.data.id]);
  const r1 = await monitor.checkOnce();
  assert.ok(r1.sent >= 2);
  const n = await notes('finance.expense_second_overdue', old.data.id);
  assert.ok(n.some((x) => x.recipient_id === oth.id) && !n.some((x) => x.recipient_id === rec.id));
  assert.match(n[0].title, / \/ /);
  assert.equal((await notes('finance.expense_second_overdue', fresh.data.id)).length, 0, 'not overdue yet');
  assert.ok((await notes('finance.other_income_second_overdue', inc.data.id)).length >= 1);
  const count = (await notes('finance.expense_second_overdue', old.data.id)).length;
  const r2 = await monitor.checkOnce();
  assert.equal((await notes('finance.expense_second_overdue', old.data.id)).length, count, 'deduped within the day');
  assert.equal(r2.sent, 0);
  // confirmed items stop alerting
  await c2(oth.token, old.data.id, { amount: '301.00', currency: 'USD' });
  assert.equal((await monitor.listOverdue('finance_expenses')).some((x) => x.id === old.data.id), false);
  assert.equal(process.env.FINANCE_MONITOR === 'off' || monitor.startMonitor() === null, true, 'switched off in tests');
});

test('audit taxonomy knows every phase-4 action; money validation helpers', async () => {
  for (const a of ['finance.income_posted', 'finance.ledger_backfill', 'finance.expense_recorded', 'finance.expense_second_confirmed', 'finance.expense_override_confirmed', 'finance.expense_voided',
    'finance.expense_attachment_added', 'finance.other_income_recorded', 'finance.other_income_second_confirmed', 'finance.other_income_voided', 'finance.adjustment_posted', 'finance.threshold_changed',
    'finance.category_created', 'finance.category_updated']) {
    assert.notEqual(classify(a).category, 'Uncategorized', a);
  }
  assert.equal(classify('finance.adjustment_posted').severity, 'CRITICAL');
  const M = require('../lib/financeMovements');
  assert.deepEqual(M.parseAmount('12.5', 'USD'), { value: 12.5 });
  assert.deepEqual(M.parseAmount(7, 'SLSH'), { value: 7 });
  for (const [v, c] of [['1.234', 'USD'], ['-1', 'USD'], ['0', 'USD'], [NaN, 'USD'], [Infinity, 'USD'], ['1.5', 'SLSH'], [{}, 'USD'], [null, 'USD'], ['1,000', 'USD'], [' ', 'USD']]) assert.ok(M.parseAmount(v, c).error, `${v} ${c}`);
});

// ================================================================ review round (phase 4 fixes)

const adminIds = async () => (await db.query(`SELECT id FROM v2_users WHERE role = 'admin' AND is_active = TRUE`)).rows.map((r) => r.id);

test('anti-splitting: a recorder\'s items of the day add up (equal passes, above is forced, voided and confirmed items do not count)', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const mk = (r, amount, over = {}) => expense(w, r.token, { amount, payee: `Split ${uniq()}`, ...over });
  // 24 + 26 = exactly 50: both single-recorder
  const a = await mkHead('sa');
  const a1 = await mk(a, '24.00'); const a2 = await mk(a, '26.00');
  assert.deepEqual([a1.data.status, a2.data.status], ['recorded', 'recorded']);
  // one cent over: forced, with the reason stored
  const a3 = await mk(a, '0.01');
  assert.equal(a3.data.status, 'pending_second'); assert.equal(a3.data.forced_reason, 'cumulative_day'); assert.equal(a3.data.requires_second, true);
  assert.equal((await entriesOf('expense', a3.data.id)).length, 0);
  // 30 then 21 split in two
  const b = await mkHead('sb');
  assert.equal((await mk(b, '30.00')).data.status, 'recorded');
  const b2 = await mk(b, '21.00');
  assert.deepEqual([b2.data.status, b2.data.forced_reason], ['pending_second', 'cumulative_day']);
  // a voided item stops counting
  const c = await mkHead('sc');
  const c1 = await mk(c, '40.00');
  assert.equal((await api('POST', `/finance/expenses/${c1.data.id}/void`, { token: w.tokens.admin, body: { reason: 'void to free the daily room' } })).status, 200);
  assert.equal((await mk(c, '40.00', { payee: 'Other Payee ' + uniq() })).data.status, 'recorded');
  // a second-confirmed item stops counting
  const d = await mkHead('sd');
  const d1 = await mk(d, '100.00');
  assert.equal((await confirmWith(w, d1.data.id, '100.00')).status, 200);
  assert.equal((await mk(d, '45.00')).data.status, 'recorded');
  // other income follows the same rule
  const e = await mkHead('se');
  const today0 = await today();
  const mkInc = (amount, payer) => api('POST', '/finance/other-income', { token: e.token, body: { amount, currency: 'USD', payer, reason: 'Small recurring sale', income_date: today0 } });
  assert.equal((await mkInc(30, 'Buyer One')).data.status, 'recorded');
  const i2 = await mkInc(21, 'Buyer Two');
  assert.deepEqual([i2.data.status, i2.data.forced_reason], ['pending_second', 'cumulative_day']);
  // audit keeps the reason
  assert.equal((await audit('finance.expense_recorded', a3.data.id))[0].after_data.forced_reason, 'cumulative_day');
});

test('anti-splitting: same recorder + same payee within 24 h adds up even across the day boundary', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const ok = (await db.query(
    `SELECT (NOW() - ((date_trunc('day', NOW() AT TIME ZONE $1) AT TIME ZONE $1) - interval '5 minutes')) < interval '23 hours' AS ok`, [await getTimezone()])).rows[0].ok;
  if (!ok) return; // too close to the end of the company day to place a "yesterday, within 24 h" item
  const r = await mkHead('pp');
  const payee = `Payee ${uniq()}`;
  const first = await expense(w, r.token, { amount: '30.00', payee });
  assert.equal(first.data.status, 'recorded');
  await db.query(`UPDATE finance_expenses SET created_at = (date_trunc('day', NOW() AT TIME ZONE $2) AT TIME ZONE $2) - interval '5 minutes' WHERE id = $1`, [first.data.id, await getTimezone()]);
  const second = await expense(w, r.token, { amount: '25.00', payee: payee.toUpperCase() });
  assert.deepEqual([second.data.status, second.data.forced_reason], ['pending_second', 'cumulative_payee']);
  const other = await expense(w, r.token, { amount: '20.00', payee: `Different ${uniq()}` });
  assert.equal(other.data.status, 'recorded', 'a different payee only meets the daily total');
});

test('admin tier: above it only an admin confirms, all admins are told, no self-confirm override, tiers are validated', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const rec = await mkHead('at'); const oth = await mkHead('ato');
  const admins = await adminIds();
  const atTier = await expense(w, rec.token, { amount: '500.00' });
  assert.deepEqual([atTier.data.status, atTier.data.requires_admin], ['pending_second', false], 'exactly the admin tier is still a head-level confirmation');
  const over = await expense(w, rec.token, { amount: '500.01' });
  assert.deepEqual([over.data.status, over.data.requires_admin], ['pending_second', true]);
  const n = await notes('finance.expense_admin_required', over.data.id);
  for (const id of admins) assert.ok(n.some((x) => x.recipient_id === id), 'every admin is notified');
  assert.ok(!n.some((x) => x.recipient_id === oth.id || x.recipient_id === rec.id), 'heads are not');
  assert.match(n[0].title, / \/ /);
  assert.equal((await notes('finance.expense_awaiting_second', over.data.id)).length, 0);
  // a head cannot give this confirmation, an admin can
  const body = { amount: '500.01', currency: 'USD' };
  assert.equal((await c2(oth.token, over.data.id, body)).body.error.code, 'ADMIN_REQUIRED');
  const detail = (await api('GET', `/finance/expenses/${over.data.id}`, { token: oth.token })).data;
  assert.equal(detail.can_second_confirm, false);
  assert.equal((await api('GET', `/finance/expenses/${over.data.id}`, { token: w.tokens.admin })).data.can_second_confirm, true);
  const ok = await c2(w.tokens.admin, over.data.id, body);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  // an admin recorder cannot override-confirm above the tier; another admin must
  const adm = await mkUser('atadm', 'admin');
  const mine = await expense(w, adm.token, { amount: '700.00' });
  assert.equal(mine.data.requires_admin, true);
  assert.equal((await c2(adm.token, mine.data.id, { amount: '700.00', currency: 'USD', override_reason: 'I will confirm my own record' })).body.error.code, 'ADMIN_OVERRIDE_REFUSED');
  assert.equal((await api('GET', `/finance/expenses/${mine.data.id}`, { token: adm.token })).data.can_override_confirm, false);
  assert.equal((await c2(w.tokens.admin, mine.data.id, { amount: '700.00', currency: 'USD' })).status, 200);
  // below the admin tier an admin recorder keeps the documented override
  const mid = await expense(w, adm.token, { amount: '200.00' });
  assert.equal((await c2(adm.token, mid.data.id, { amount: '200.00', currency: 'USD', override_reason: 'No other officer is available today' })).status, 200);
  // settings
  const put = (token, body) => api('PUT', '/finance/settings', { token, body });
  assert.equal((await put(w.tokens.head, { admin_threshold_usd: 900 })).status, 403);
  assert.equal((await put(w.tokens.admin, { admin_threshold_usd: 40 })).status, 400, 'admin tier below the first tier');
  assert.equal((await put(w.tokens.admin, { dual_threshold_usd: 600 })).status, 400, 'first tier above the admin tier');
  assert.equal((await put(w.tokens.admin, { admin_threshold_usd: -1 })).status, 400);
  assert.equal((await put(w.tokens.admin, { admin_threshold_usd: '900' })).status, 400);
  assert.equal((await put(w.tokens.admin, {})).status, 400);
  assert.equal((await put(w.tokens.admin, { admin_threshold_usd: 900 })).status, 200);
  assert.equal((await api('GET', '/finance/meta', { token: w.tokens.head })).data.admin_threshold_usd, 900);
  const big = await expense(w, rec.token, { amount: '800.00' });
  assert.equal(big.data.requires_admin, false, 'the tier is editable');
  const a = (await db.query(`SELECT after_data FROM v2_audit_log WHERE action = 'finance.threshold_changed' ORDER BY id DESC LIMIT 1`)).rows[0].after_data;
  assert.deepEqual([a.dual_threshold_usd, a.admin_threshold_usd], [50, 900]);
  await setTiers(w, 50, 500);
  // integrity accepts the legitimate flow
  const bad = (await integrity.runIntegrityChecks()).violations.filter((v) => /^finance_/.test(v.check) && [over.data.id, mine.data.id, mid.data.id].includes(v.id));
  assert.deepEqual(bad, []);
});

test('back-dating: older than 7 days is forced to a second confirmation, the cap is 90 days, closed-period flags and footnote', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const t = w.tokens.head;
  const seven = await expense(w, t, { amount: '3.00', expense_date: await daysAgo(7) });
  assert.equal(seven.data.status, 'recorded'); assert.equal(seven.data.backdated, false);
  const eight = await expense(w, t, { amount: '3.00', expense_date: await daysAgo(8) });
  assert.deepEqual([eight.data.status, eight.data.forced_reason, eight.data.backdated], ['pending_second', 'backdated', true]);
  assert.equal((await entriesOf('expense', eight.data.id)).length, 0);
  assert.equal((await expense(w, t, { amount: '3.00', expense_date: await daysAgo(90) })).data.status, 'pending_second');
  assert.equal((await expense(w, t, { amount: '3.00', expense_date: await daysAgo(91) })).status, 400);
  assert.equal((await api('POST', '/finance/adjustments', { token: w.tokens.admin, body: { currency: 'USD', amount: 1, reason: 'a long enough reason', entry_date: await daysAgo(91) } })).status, 400);
  // other income too
  const inc = await api('POST', '/finance/other-income', { token: t, body: { amount: 3, currency: 'USD', payer: 'Old payer', reason: 'Late paperwork income', income_date: await daysAgo(30) } });
  assert.deepEqual([inc.data.status, inc.data.forced_reason], ['pending_second', 'backdated']);
  // confirm: the ledger keeps the BUSINESS date; the row is flagged as posted late
  const bizDate = await daysAgo(40);
  const old = await expense(w, t, { amount: '4.00', expense_date: bizDate });
  assert.equal((await confirmWith(w, old.data.id, '4.00')).status, 200);
  const en = (await entriesOf('expense', old.data.id))[0];
  assert.equal(String(en.entry_date).slice(0, 10), bizDate);
  const row = (await api('GET', `/finance/ledger?date_from=${bizDate}&date_to=${bizDate}&kind=expense&limit=100`, { token: w.tokens.admin })).data.find((r) => r.source_id === old.data.id);
  assert.equal(row.posted_late, true);
  const today0 = await today();
  const fresh = await expense(w, t, { amount: '2.00' });
  const todayRow = (await api('GET', `/finance/ledger?date_from=${today0}&date_to=${today0}&kind=expense&limit=100`, { token: w.tokens.admin })).data.find((r) => r.source_id === fresh.data.id);
  assert.equal(todayRow.posted_late, false);
  // closed period footnote: the period ended before the entry was posted
  const rep = (await api('GET', `/finance/reports/finance?from=${ct.addDays(bizDate, -1)}&to=${ct.addDays(bizDate, 1)}&group=day`, { token: w.tokens.admin })).data;
  assert.ok(rep.backdated_posted_after_period >= 1);
  const csv = await (await fetch(`${BASE}/api/v2/finance/reports/finance/export.csv?from=${ct.addDays(bizDate, -1)}&to=${ct.addDays(bizDate, 1)}`, { headers: { Authorization: 'Bearer ' + w.tokens.admin } })).text();
  assert.match(csv, /back-dated entries posted after period end/);
  assert.match(csv, /not posted automatically/);
  const cur = (await api('GET', `/finance/reports/finance?from=${today0}&to=${today0}`, { token: w.tokens.admin })).data;
  assert.equal(cur.backdated_posted_after_period, 0, 'an open period has no late postings');
  assert.match(cur.generated_at_local, /^\d{2} \w{3} \d{4}, \d{2}:\d{2}$/);
  assert.ok(cur.timezone);
  // integrity: a back-dated item recorded as final is reported
  const cid = await category(w);
  const sneaky = (await db.query(
    `INSERT INTO finance_expenses (ref_number, category_id, amount, currency, amount_usd, payee, reason, expense_date, requires_second, threshold_usd, status, recorded_by, created_at)
     VALUES ('EXPB-' || nextval('finance_expense_seq'), $1, 5, 'USD', 5, 'Tamper', 'tamper reason', CURRENT_DATE - 20, FALSE, 50, 'recorded', $2, NOW()) RETURNING id`, [cid, (await adminIds())[0]])).rows[0].id;
  await db.query(`INSERT INTO finance_ledger_entries (entry_date, kind, currency, amount, source_type, source_id) VALUES (CURRENT_DATE - 20, 'expense', 'USD', -5, 'expense', $1)`, [sneaky]);
  const vs = (await integrity.runIntegrityChecks()).violations.filter((v) => v.check === 'finance_movement' && v.id === sneaky);
  assert.ok(vs.length === 1 && /back-dated/.test(vs[0].message), JSON.stringify(vs));
  await db.query('ALTER TABLE finance_ledger_entries DISABLE TRIGGER trg_finance_ledger_append_only');
  try { await db.query(`DELETE FROM finance_ledger_entries WHERE source_type = 'expense' AND source_id = $1`, [sneaky]); } finally { await db.query('ALTER TABLE finance_ledger_entries ENABLE TRIGGER trg_finance_ledger_append_only'); }
  await db.query('DELETE FROM finance_expenses WHERE id = $1', [sneaky]);
});

test('duplicate guard and Idempotency-Key: double submits are refused or replayed, a new key states a second item', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const r = await mkHead('dup');
  const f = { amount: '12.34', payee: 'Dup Payee' };
  const K1 = `key-${uniq()}-aaaa`; const K2 = `key-${uniq()}-bbbb`;
  const first = await expense(w, r.token, f, undefined, { 'Idempotency-Key': K1 });
  assert.equal(first.status, 201);
  const replay = await expense(w, r.token, f, undefined, { 'Idempotency-Key': K1 });
  assert.equal(replay.status, 200); assert.equal(replay.body.replay, true); assert.equal(replay.data.id, first.data.id);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM finance_expenses WHERE recorded_by = $1`, [r.id])).rows[0].n, 1);
  assert.equal((await expense(w, r.token, f)).body.error.code, 'DUPLICATE_RECENT', 'same data without a key');
  // a DIFFERENT key states a deliberate second identical item
  const second = await expense(w, r.token, f, undefined, { 'Idempotency-Key': K2 });
  assert.equal(second.status, 201); assert.notEqual(second.data.id, first.data.id);
  assert.equal((await expense(w, r.token, f, undefined, { 'Idempotency-Key': 'short' })).status, 400, 'malformed key');
  // after the window the same data is accepted again
  await db.query(`UPDATE finance_expenses SET created_at = NOW() - interval '3 minutes' WHERE recorded_by = $1`, [r.id]);
  assert.equal((await expense(w, r.token, f)).status, 201);
  // other income: same guard
  const body = { amount: 7, currency: 'USD', payer: 'Dup Payer', reason: 'Sale of old boxes', income_date: await today() };
  assert.equal((await api('POST', '/finance/other-income', { token: r.token, body })).status, 201);
  assert.equal((await api('POST', '/finance/other-income', { token: r.token, body })).body.error.code, 'DUPLICATE_RECENT');
  // a replayed multipart upload leaves no stray file behind (the route removes it)
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM finance_expense_attachments a JOIN finance_expenses e ON e.id = a.expense_id WHERE e.id = $1`, [first.data.id])).rows[0].n, 1);
});

test('negative-balance warning is non-blocking and flagged in the response', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const huge = await expense(w, w.tokens.head, { amount: '9000000.00', payee: 'Huge Payee' });
  assert.equal(huge.status, 201, 'the warning does not block');
  assert.equal(huge.body.warnings[0].code, 'NEGATIVE_BALANCE'); assert.ok(huge.body.warnings[0].balance_after < 0);
  const cover = await api('POST', '/finance/adjustments', { token: w.tokens.admin, body: { currency: 'USD', amount: 5000000, reason: 'Opening cash counted in the safe' } });
  assert.equal(cover.status, 201);
  const small = await expense(w, w.tokens.head, { amount: '3.33', payee: 'Small Payee' });
  assert.deepEqual(small.body.warnings, []);
  // the confirm response warns as well when the confirmation would overdraw
  const big = await expense(w, w.tokens.head, { amount: '9000000.00', payee: 'Huge Payee Two' });
  const ok = await confirmWith(w, big.data.id, '9000000.00', 'USD', true);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.warnings[0].code, 'NEGATIVE_BALANCE');
  // put the books back
  await api('POST', '/finance/adjustments', { token: w.tokens.admin, body: { currency: 'USD', amount: 9000000, reason: 'Undo the test overdraft above' } });
  await api('POST', `/finance/expenses/${huge.data.id}/void`, { token: w.tokens.admin, body: { reason: 'cleanup of the overdraft test' } });
});

test('adjustments above the admin tier notify every other admin (audited CRITICAL, flagged)', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const other = await mkUser('adjadm2', 'admin');
  const big = await api('POST', '/finance/adjustments', { token: w.tokens.admin, body: { currency: 'USD', amount: 600, reason: 'Counted extra cash in the safe' } });
  assert.equal(big.status, 201);
  const n = await notes('finance.adjustment_posted', big.data.id);
  assert.ok(n.some((x) => x.recipient_id === other.id));
  assert.match(n[0].title, /admin tier/);
  assert.equal((await audit('finance.adjustment_posted', big.data.id))[0].after_data.above_admin_tier, true);
  const small = await api('POST', '/finance/adjustments', { token: w.tokens.admin, body: { currency: 'USD', amount: -5, reason: 'Small rounding correction' } });
  assert.equal((await audit('finance.adjustment_posted', small.data.id))[0].after_data.above_admin_tier, false);
  assert.equal(classify('finance.adjustment_posted').severity, 'CRITICAL');
});

test('receipts: at most 10 per expense, downloads are audited and served sandboxed', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const r = await mkHead('att');
  const e = await expense(w, r.token, { amount: '5.00' });
  assert.equal(e.status, 201);
  for (let i = 1; i < 10; i++) assert.equal((await multipart(`/finance/expenses/${e.data.id}/attachments`, r.token, {}, { data: PNG, name: `r${i}.png`, type: 'image/png' })).status, 201, `receipt ${i + 1}`);
  const over = await multipart(`/finance/expenses/${e.data.id}/attachments`, r.token, {}, { data: PNG, name: 'eleven.png', type: 'image/png' });
  assert.equal(over.status, 409); assert.equal(over.body.error.code, 'TOO_MANY_ATTACHMENTS');
  const d = (await api('GET', `/finance/expenses/${e.data.id}`, { token: r.token })).data;
  assert.equal(d.attachments.length, 10);
  const res = await fetch(`${BASE}/api/v2/finance/expenses/${e.data.id}/attachments/${d.attachments[0].id}/file`, { headers: { Authorization: 'Bearer ' + w.tokens.admin } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'");
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  await res.arrayBuffer();
  const a = await audit('finance.expense_receipt_downloaded', e.data.id);
  assert.equal(a.length, 1); assert.equal(a[0].after_data.attachment_id, d.attachments[0].id);
  assert.notEqual(classify('finance.expense_receipt_downloaded').category, 'Uncategorized');
});

test('CSV guard also covers newline, full-width and minus-sign starters; harmless text is untouched', async () => {
  for (const v of ['\nx', '\tx', '\rx', '＝1+1', '＋1', '－1', '＠a', '\u22121', '  =1', '\u200b=1', '=1', '+1', '-1', '@a']) assert.equal(R.csvCell(v).startsWith('"\''), true, JSON.stringify(v));
  for (const v of ['plain', 'a=b', ' hello', 'x-1', 'email@x.com', '3 - 2']) assert.equal(R.csvCell(v), `"${v}"`, JSON.stringify(v));
  assert.equal(R.csvCell(-4.5), '"-4.5"');
  assert.match(R.formatLocal(new Date('2026-12-14T21:30:00Z'), 'Africa/Mogadishu'), /^15 Dec 2026, 00:30$/);
});

test('monitor: split-payment pattern alerts admins once a week per subject; LIKE prune keeps look-alike kinds', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const r = await mkHead('sp');
  for (let i = 0; i < 5; i++) assert.equal((await expense(w, r.token, { amount: `4${i + 1}.00`, payee: `Chunk ${uniq()}` })).status, 201);
  const payee = `Shared Payee ${uniq()}`;
  for (let i = 0; i < 5; i++) assert.equal((await expense(w, (await mkHead('spp')).token, { amount: `4${i}.50`, payee })).status, 201);
  const admins = await adminIds();
  const tn = await today();
  const first = await monitor.checkSplitPatterns(tn);
  assert.ok(first.found.some((f) => f.kind === 'finance_split_rec_exp' && f.ref === r.id && f.n >= 5), 'by recorder');
  assert.ok(first.found.some((f) => f.kind === 'finance_split_pay_exp' && f.n >= 5), 'by payee');
  assert.ok(first.sent >= 2);
  const n = await notes('finance.split_pattern', r.id);
  for (const id of admins) assert.ok(n.some((x) => x.recipient_id === id));
  assert.match(n[0].title, / \/ /);
  const second = await monitor.checkSplitPatterns(tn);
  assert.equal(second.sent, 0, 'deduped within the week');
  // fewer than 5 items, or items outside 80%-100%, do not alert
  const q = await mkHead('sq');
  for (let i = 0; i < 4; i++) await expense(w, q.token, { amount: `4${i + 1}.00`, payee: `Few ${uniq()}` });
  for (let i = 0; i < 5; i++) await expense(w, q.token, { amount: `3${i}.00`, payee: `Low ${uniq()}` });
  assert.ok(!(await monitor.checkSplitPatterns(tn)).found.some((f) => f.kind === 'finance_split_rec_exp' && f.ref === q.id));
  // LIKE: '_' is not a wildcard in the prune
  await db.query(`DELETE FROM cashout_alerts_sent WHERE ref_id IN (999991, 999992)`);
  await db.query(`INSERT INTO cashout_alerts_sent (kind, ref_id, for_date) VALUES ('financeXzz', 999991, CURRENT_DATE - 100), ('finance_zz', 999992, CURRENT_DATE - 100)`);
  await monitor.checkOnce();
  const left = (await db.query(`SELECT kind FROM cashout_alerts_sent WHERE ref_id IN (999991, 999992)`)).rows.map((x) => x.kind);
  assert.deepEqual(left, ['financeXzz']);
  await db.query(`DELETE FROM cashout_alerts_sent WHERE ref_id = 999991`);
});

test('monitor: an overdue item above the admin tier nags admins only', async () => {
  const w = await setupWorld();
  await ensureRate(w); await setTiers(w, 50, 500);
  const rec = await mkHead('ov'); const oth = await mkHead('ovo');
  const admins0 = await adminIds();
  const e = await expense(w, rec.token, { amount: '900.00' });
  await db.query(`UPDATE finance_expenses SET created_at = NOW() - interval '30 hours' WHERE id = $1`, [e.data.id]);
  await monitor.checkOnce();
  const n = await notes('finance.expense_second_overdue', e.data.id);
  assert.ok(n.length >= 1 && !n.some((x) => x.recipient_id === oth.id || x.recipient_id === rec.id));
  assert.ok(n.some((x) => x.recipient_id === (admins0[0] || 0)));
});

test('legacy cashouts: only a COUNTED breakdown carries per-currency amounts; integrity uses the same rule', async () => {
  const w = await setupWorld();
  await ensureRate(w);
  const counted = { mode: 'counted', totals: { USD: { actual: 4 }, SLSH: { actual: 15000 } } };
  assert.deepEqual(L.cashoutIncomeLines({ breakdown: counted, actual_amount: '99' }), { USD: 4, SLSH: 15000, legacy: false });
  const expectedOnly = { mode: 'expected_only', totals: { USD: { actual: 99 }, SLSH: { actual: 5 } } };
  assert.deepEqual(L.cashoutIncomeLines({ breakdown: expectedOnly, actual_amount: '7' }), { USD: 7, SLSH: 0, legacy: true });
  assert.deepEqual(L.cashoutIncomeLines({ breakdown: {}, actual_amount: '7' }), { USD: 7, SLSH: 0, legacy: true });
  // the SQL in the integrity check follows the same rule: flip a real cashout to expected_only
  const a = await approvedLevel2(w, { usd: 8, slsh: 30000 });
  const flag = async () => (await integrity.runIntegrityChecks()).violations.filter((v) => v.check === 'finance_cashout_income' && v.id === a.id);
  assert.deepEqual(await flag(), []);
  await db.query(`ALTER TABLE cashouts DISABLE TRIGGER USER`);
  try {
    await db.query(`UPDATE cashouts SET breakdown = jsonb_set(breakdown, '{mode}', '"expected_only"') WHERE id = $1`, [a.id]);
    assert.ok((await flag()).length >= 1, 'a non-counted breakdown is legacy: the SLSH ledger entry no longer matches');
  } finally {
    await db.query(`UPDATE cashouts SET breakdown = jsonb_set(breakdown, '{mode}', '"counted"') WHERE id = $1`, [a.id]);
    await db.query(`ALTER TABLE cashouts ENABLE TRIGGER USER`);
  }
  assert.deepEqual(await flag(), []);
  // legacy entries are labelled in the ledger memo
  const memo = (await entriesOf('cashout', a.id))[0].memo;
  assert.ok(!/legacy/.test(memo));
});

