// Shared fixtures for the phase 6 tests (complaints escalation + leader
// audit): a Cashier, a Group + Sub Zone with its own collector and
// customers, invoices and collector payments. Not a test file (the runner
// only picks *.test.js).
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { api, db, insertUser, tokenFor } = require('./helpers');

const ALL_DAYS = ['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'];
let seq = 0;
const uniq = () => `${Date.now().toString().slice(-6)}${++seq}`;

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

async function mkCashier(w, prefix = 'p6_cash', zoneName = w.zoneA.name) {
  const username = `${prefix}_${uniq()}`;
  const id = await insertUser(username, 'cashier', zoneName);
  return { id, username, token: await tokenFor(username) };
}

async function mkUser(role, prefix, zoneName) {
  const username = `${prefix}_${uniq()}`;
  const id = await insertUser(username, role, zoneName);
  return { id, username, token: await tokenFor(username) };
}

// A Group + Sub Zone with its own collector (user + employee), customers,
// today's auto list and (optionally) the cashier holding the Sub Zone.
async function mkSubZone(w, { cashier = null, leader = null, customers = 2 } = {}) {
  const k = uniq();
  const username = 'p6_col_' + k;
  const uid = await insertUser(username, 'collector', w.zoneA.name);
  const emp = (await db.query(
    `INSERT INTO employees (name, employee_type, collector_type, phone, zone_id, user_id) VALUES ($1,'collector','residential',$2,$3,$4) RETURNING id`,
    ['P6 ' + username, '0657' + String(uid).padStart(6, '0'), w.zoneA.id, uid])).rows[0].id;
  const g = await api('POST', '/groups', { token: w.tokens.admin, body: { zone_id: w.zoneA.id, code: 'P6G' + k, name: 'P6 Group ' + k, ...(leader ? { leader_user_id: leader.id } : {}) } });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const r = await api('POST', '/routes', { token: w.tokens.admin, body: { group_id: g.data.id, code: 'P6R' + k, name: 'P6 Sub ' + k, work_days: ALL_DAYS, collector_user_id: uid } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (cashier) await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [cashier.id, r.data.id]);
  const sz = { group: g.data, route: r.data, col: { uid, emp, username }, custs: [] };
  for (let i = 0; i < customers; i++) {
    const kk = uniq();
    const c = await api('POST', '/customers', { token: w.tokens.admin, body: {
      customer_type: 'residential', name: 'P6Cust ' + kk, phone: '0659' + kk.slice(-6).padStart(6, '0'), zone_id: w.zoneA.id, door_number: '9' + kk, fee: 5 } });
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

// The collector records a payment on a fresh invoice of `cust`.
async function collect(w, sz, amount, { method = 'cash', currency = 'USD', cust = sz.custs[0] } = {}) {
  const inv = await invoice(w, cust, currency === 'SLSH' ? Math.max(amount, 1000) : amount + 5, currency);
  const ref = method === 'cash' ? {} : { reference_code: `${method.toUpperCase()}${uniq()}${crypto.randomInt(1e6)}` };
  const r = await api('POST', '/collection-sync/payments', { token: sz.token, body: { action_uuid: crypto.randomUUID(), invoice_id: inv.id, amount, currency, method, ...ref } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.data, id: r.data.payment_id };
}

module.exports = { ALL_DAYS, uniq, today, ensureRate, mkCashier, mkUser, mkSubZone, invoice, collect };
