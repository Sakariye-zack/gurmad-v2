const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const bcrypt = require('bcrypt');
const { Pool } = require('pg');

const BASE = process.env.TEST_BASE;
if (!BASE) throw new Error('Run the suite with `npm test` (TEST_BASE is set by test/run.js).');
if (!/^gurmad_v2_test\w*$/.test(process.env.DB_NAME || '')) throw new Error('Tests must run against gurmad_v2_test only.');

const PASSWORD = 'TestPass123!';
// Risk fix 9: the fixture pool runs in the same session timezone (UTC) and
// with the same Date (de)serialization as the server's pool (requiring
// ../db applies those pg-wide settings), so rows a test inserts directly
// compare exactly like rows the server writes, whatever the host timezone.
const { SESSION_TIMEZONE } = require('../db');
const db = new Pool({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD, options: `-c timezone=${SESSION_TIMEZONE}` });

async function api(method, url, { token, body, headers } = {}) {
  const res = await fetch(BASE + '/api/v2' + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* no body */ }
  return { status: res.status, body: json, data: json && json.data };
}

// Insert a user straight into the DB (the very first admin cannot be created via the API).
async function insertUser(username, role, zoneName = null) {
  const hash = await bcrypt.hash(PASSWORD, 4);
  const roleRow = await db.query('SELECT id FROM roles WHERE key = $1', [role]);
  const r = await db.query(
    `INSERT INTO v2_users (username, password_hash, full_name, role, role_id, zone, is_active, auth_source)
     VALUES ($1,$2,$3,$4,$5,$6,TRUE,'v2') ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash RETURNING id`,
    [username, hash, username, role, roleRow.rows[0].id, zoneName]
  );
  return r.rows[0].id;
}

async function login(username, password = PASSWORD) {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  return r;
}
async function tokenFor(username) {
  const r = await login(username);
  if (r.status !== 200 || !r.data || !r.data.token) throw new Error(`login failed for ${username}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.data.token;
}

// One shared world: two zones, one user per role, a few customers. Idempotent per process.
let world;
async function setupWorld() {
  if (world) return world;
  await insertUser('t_admin', 'admin');
  const admin = await tokenFor('t_admin');
  const mkZone = async (name, code) => {
    const ex = await db.query('SELECT id, name FROM zones WHERE zone_code = $1', [code]);
    if (ex.rows[0]) return ex.rows[0];
    return (await api('POST', '/zones', { token: admin, body: { name, zone_code: code } })).data;
  };
  const zoneA = await mkZone('Test Zone A', 'TZA');
  const zoneB = await mkZone('Test Zone B', 'TZB');
  if (!zoneA || !zoneB) throw new Error('zone creation failed');

  await insertUser('t_gudoomiye', 'gudoomiye', zoneA.name);
  await insertUser('t_accountant', 'zone_accountant', zoneA.name);
  await insertUser('t_head', 'head_of_cashiers', zoneA.name);
  await insertUser('t_cashier', 'cashier', zoneA.name);
  await insertUser('t_cashier_b', 'cashier', zoneB.name);
  await insertUser('t_collector', 'collector', zoneA.name);
  const tokens = { admin };
  for (const [k, u] of Object.entries({ gudoomiye: 't_gudoomiye', accountant: 't_accountant', head: 't_head', cashier: 't_cashier', cashierB: 't_cashier_b', collector: 't_collector' })) tokens[k] = await tokenFor(u);

  const mkCustomer = async (name, zone, phone) => {
    const ex = await db.query('SELECT id, zone_id FROM customers WHERE name = $1', [name]);
    if (ex.rows[0]) return ex.rows[0];
    const r = await api('POST', '/customers', { token: admin, body: { customer_type: 'residential', name, phone, zone_id: zone.id, fee: 10, door_number: phone.slice(-6) } });
    if (r.status !== 201) throw new Error('customer create failed: ' + JSON.stringify(r.body));
    return r.data;
  };
  const custA = await mkCustomer('Test Customer A', zoneA, '0630000001');
  const custB = await mkCustomer('Test Customer B', zoneB, '0630000002');
  const ids = {};
  for (const u of ['t_cashier', 't_cashier_b', 't_head']) ids[u] = (await db.query('SELECT id FROM v2_users WHERE username=$1', [u])).rows[0].id;
  world = { tokens, zoneA, zoneB, custA, custB, ids };
  return world;
}

async function createInvoice(token, customer, total) {
  const r = await api('POST', '/invoices', { token, body: { customer_id: customer.id, invoice_total: total } });
  if (r.status !== 201) throw new Error('invoice create failed: ' + JSON.stringify(r.body));
  return r.data;
}

// A stub-gateway magic phone (0699<kind>xxxx, see stubzaad.js) that no
// customer uses yet. Portal login picks an account BY PHONE, so two test
// files drawing the same 4 random digits made one log in as the other's
// customer (seen as a rare flake). Retries until the number is free.
async function freeMagicPhone(kind = '01') {
  for (let i = 0; i < 50; i++) {
    const p = `0699${kind}${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`;
    const r = await db.query('SELECT 1 FROM customers WHERE phone = $1 OR alternate_phone = $1 OR whatsapp = $1 LIMIT 1', [p]);
    if (!r.rows.length) return p;
  }
  throw new Error('no free magic phone');
}

// Phase 3: a dual-control level-2 cashout needs the subject cashier's
// acknowledgement AND a second finance officer (not its creator / subject).
// Performs both (idempotent: a step already done is skipped) and returns the
// row afterwards. The cashout may complete automatically when it balances.
async function confirmDual(id) {
  const row = async () => (await db.query('SELECT * FROM cashouts WHERE id = $1', [id])).rows[0];
  let co = await row();
  const totals = { USD: Number(co.breakdown.totals.USD.actual), SLSH: Number(co.breakdown.totals.SLSH.actual) };
  if (co.ack_status === 'pending') {
    const u = (await db.query('SELECT username FROM v2_users WHERE id = $1', [co.cashier_id])).rows[0].username;
    const r = await api('POST', `/cashouts/${id}/acknowledge-level2`, { token: await tokenFor(u), body: { totals } });
    if (r.status !== 200) throw new Error('level-2 acknowledge failed: ' + JSON.stringify(r.body));
    co = await row();
  }
  if (!co.second_confirmer_id && co.status === 'pending') {
    const name = Number(co.created_by) === Number(await insertUser('t_head2', 'head_of_cashiers', null)) ? 't_head3' : 't_head2';
    await insertUser(name, 'head_of_cashiers', null);
    const r = await api('POST', `/cashouts/${id}/second-confirm`, { token: await tokenFor(name), body: { totals } });
    if (r.status !== 200) throw new Error('second confirm failed: ' + JSON.stringify(r.body));
    co = await row();
  }
  return co;
}

// Approves a level-2 cashout the way a user now must: both confirmations
// first, then the approver. When both confirmations complete it
// automatically ({ status: 200 } is returned, nothing left to approve).
async function approveL2(token, id, body = {}) {
  const co = await confirmDual(id);
  // `auto: true` marks the silent auto-completion (no approver ran); use
  // approveL2Strict where the test claims the approver path.
  if (co.status === 'approved') return { status: 200, body: { data: co }, data: co, auto: true };
  const r = await api('PUT', `/cashouts/${id}/approve`, { token, body });
  r.auto = false;
  return r;
}

// Like approveL2 but fails loudly when the cashout completed by itself, so a
// test that claims to exercise the approver path really does.
async function approveL2Strict(token, id, body = {}) {
  const r = await approveL2(token, id, body);
  if (r.auto) throw new Error(`cashout ${id} auto-completed — the approver path was not exercised`);
  return r;
}

module.exports = { approveL2Strict, approveL2, confirmDual, api, db, insertUser, login, tokenFor, setupWorld, createInvoice, freeMagicPhone, PASSWORD };
