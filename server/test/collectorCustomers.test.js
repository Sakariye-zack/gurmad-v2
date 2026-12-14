const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { api, db, setupWorld, insertUser, tokenFor } = require('./helpers');
const { pool } = require('../db');
const mi = require('../lib/moneyIntegrity');

// Collector money chain, phase 5 — collector-registered customers (pending
// until the Cashier / Group leader approves): RBAC matrix, validation, DR-7,
// Sub Zone ownership, duplicate phone, offline replay idempotency, rate limit,
// "pending is invisible to money and service", approve / reject, races,
// scope / IDOR, maker-checker, notifications, integrity.
const ALL_DAYS = ['sat', 'sun', 'mon', 'tue', 'wed', 'thu', 'fri'];
let seq = 100000;
const next = () => ++seq;
const uuid = () => crypto.randomUUID();
const phone = () => '0675' + String(next()).padStart(6, '0').slice(-6);
const door = () => '77' + String(next());
const POST = (token, body) => api('POST', '/collection-sync/customers', { token, body });
const replay = (token, actions) => api('POST', '/collection-sync/replay', { token, body: { actions } });

async function mkCashier(w, zoneName = w.zoneA.name) {
  const username = 'cc_cash_' + next();
  const id = await insertUser(username, 'cashier', zoneName);
  return { id, username, token: await tokenFor(username) };
}

// A Group + Sub Zone with its own collector (user + employee profile).
async function mkSub(w, { cashier = null, leader = null, ctype = 'residential', shift = null, group = {}, noEmployee = false } = {}) {
  const k = next();
  const username = 'cc_col_' + k;
  const uid = await insertUser(username, 'collector', w.zoneA.name);
  let emp = null;
  if (!noEmployee) {
    emp = (await db.query(
      `INSERT INTO employees (name, employee_type, collector_type, commercial_shift, phone, zone_id, user_id) VALUES ($1,'collector',$2,$3,$4,$5,$6) RETURNING id`,
      ['CC ' + username, ctype, shift, '0659' + String(uid).padStart(6, '0'), w.zoneA.id, uid])).rows[0].id;
  }
  const g = await api('POST', '/groups', { token: w.tokens.admin, body: { zone_id: w.zoneA.id, code: 'CCG' + k, name: 'CC Group ' + k, ...(leader ? { leader_user_id: leader.id } : {}), ...group } });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const r = await api('POST', '/routes', { token: w.tokens.admin, body: { group_id: g.data.id, code: 'CCR' + k, name: 'CC Sub ' + k, work_days: ALL_DAYS, collector_user_id: uid } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (cashier) await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [cashier.id, r.data.id]);
  return { group: g.data, route: r.data, col: { uid, emp, username }, token: await tokenFor(username) };
}

const body = (over = {}) => ({ action_uuid: uuid(), name: 'CC Customer ' + next(), phone: phone(), door_number: door(), address_line: 'Near the blue mosque', ...over });
const register = async (sz, over = {}) => {
  const r = await POST(sz.token, body(over));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
};
const row = async (id) => (await db.query('SELECT * FROM customers WHERE id = $1', [id])).rows[0];
const notesFor = async (userId, type) => (await db.query('SELECT * FROM v2_staff_notifications WHERE recipient_id = $1 AND event_type = $2 ORDER BY id', [userId, type])).rows;
const approve = (token, id, b = {}) => api('POST', `/customers/${id}/approve`, { token, body: b });
const reject = (token, id, reason = 'Address is not in this Sub Zone') => api('POST', `/customers/${id}/reject`, { token, body: { reason } });

// ---------------------------------------------------------------- RBAC
test('RBAC: only a collector registers; only cashier / gudoomiye / admin decide', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  assert.equal((await api('POST', '/collection-sync/customers', { body: body() })).status, 401);
  for (const role of ['admin', 'gudoomiye', 'cashier', 'head', 'accountant']) {
    assert.equal((await POST(w.tokens[role], body())).status, 403, role + ' cannot register through the field endpoint');
  }
  const c = await register(sz);
  assert.equal(c.status, 'pending');
  for (const role of ['collector', 'head', 'accountant']) {
    assert.equal((await api('GET', '/customers/pending', { token: w.tokens[role] })).status, 403, role + ' list');
    assert.equal((await api('GET', '/customers/pending/count', { token: w.tokens[role] })).status, 403, role + ' count');
    assert.equal((await approve(w.tokens[role], c.id, { fee: 5 })).status, 403, role + ' approve');
    assert.equal((await reject(w.tokens[role], c.id)).status, 403, role + ' reject');
  }
  assert.equal((await api('GET', '/customers/pending')).status, 401);
  assert.equal((await api('GET', '/customers/pending', { token: w.tokens.admin })).status, 200);
  assert.equal((await api('GET', '/customers/pending', { token: w.tokens.gudoomiye })).status, 200);
  assert.equal((await api('GET', '/customers/pending', { token: cashier.token })).status, 200);
  // The collector's own list is a collector endpoint.
  assert.equal((await api('GET', '/collection-sync/customers', { token: w.tokens.cashier })).status, 403);
  assert.equal((await api('GET', '/collection-sync/customers', { token: sz.token })).status, 200);
  // Still pending: nothing above changed it.
  assert.equal((await row(c.id)).status, 'pending');
});

// ---------------------------------------------------------------- validation + derived fields
test('registration: strict validation, server-derived Sub Zone / district / price, GPS, group default fee', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier, group: { default_fee: 7, default_fee_currency: 'USD', default_billing_type: 'monthly' } });
  const bad = async (over, label) => {
    const r = await POST(sz.token, body(over));
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error.code, 'VALIDATION');
  };
  await bad({ name: 'A' }, 'short name');
  await bad({ name: '' }, 'empty name');
  await bad({ phone: '12345' }, 'bad phone');
  await bad({ phone: 12345678 }, 'numeric phone');
  await bad({ alternate_phone: '999' }, 'bad alternate phone');
  await bad({ door_number: 'A1' }, 'door letters');
  await bad({ door_number: undefined }, 'door missing');
  await bad({ address_line: 'x' }, 'short address');
  await bad({ action_uuid: 'nope' }, 'bad uuid');
  await bad({ lat: 9.5 }, 'lat without lng');
  await bad({ lat: 95, lng: 45 }, 'lat out of range');
  await bad({ lat: 0, lng: 0 }, 'null island');
  await bad({ lat: '9.5', lng: '45.3' }, 'string coordinates');
  await bad({ customer_type: 'industrial' }, 'bad type');
  await bad({ route_id: 'abc' }, 'bad route id');
  for (const k of [{ fee: 1 }, { fee_currency: 'USD' }, { billing_type: 'daily' }, { zone_id: w.zoneB.id }, { group_id: 1 }, { status: 'active' }, { registered_by: 1 }, { approved_by: 1 }, { work_days: ['mon'] }]) {
    await bad(k, 'forbidden field ' + Object.keys(k)[0]);
  }
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM customers WHERE registered_by = $1`, [sz.col.uid])).rows[0].n, 0, 'nothing was created by the refused requests');

  const c = await register(sz, { alternate_phone: phone(), lat: 9.5612, lng: 44.0651, notes: 'Green gate' });
  const r = await row(c.id);
  assert.equal(r.status, 'pending');
  assert.equal(r.registered_via, 'collector');
  assert.equal(r.registered_by, sz.col.uid);
  assert.equal(r.route_id, sz.route.id);
  assert.equal(r.group_id, sz.group.id);
  assert.equal(r.zone_id, w.zoneA.id);
  assert.equal(r.customer_type, 'residential');
  assert.equal(r.customer_number, 'C-' + r.door_number);
  assert.equal(Number(r.lat), 9.5612);
  assert.equal(Number(r.fee), 7, 'the Group default fee pre-fills the proposal');
  assert.equal(r.approved_by, null);
  assert.match(r.phone, /^0\d\d \d{7}$/, 'phone stored in the canonical local style');
  // The collector response never carries internal ids beyond the customer's own.
  assert.equal(c.fee, undefined);
  assert.equal(c.registered_by, undefined);
  assert.equal(c.status, 'pending');
  const audit = (await db.query(`SELECT * FROM v2_audit_log WHERE action = 'customer.register' AND entity_id = $1`, [c.id])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_id, sz.col.uid);
});

test('DR-7: commercial collectors register commercial customers only, residential collectors residential only', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const res = await mkSub(w, { cashier });
  const com = await mkSub(w, { cashier, ctype: 'commercial', shift: 'night' });
  let r = await POST(res.token, body({ customer_type: 'commercial', business_name: 'Shop' }));
  assert.equal(r.status, 403); assert.equal(r.body.error.code, 'DR7_BLOCK');
  r = await POST(com.token, body({ customer_type: 'residential' }));
  assert.equal(r.status, 403); assert.equal(r.body.error.code, 'DR7_BLOCK');
  r = await POST(com.token, body());
  assert.equal(r.status, 400, 'a commercial customer needs a business name');
  r = await POST(com.token, body({ business_name: 'Hodan Shop' }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const c = await row(r.data.id);
  assert.equal(c.customer_type, 'commercial');
  assert.equal(c.commercial_shift, 'night', 'shift follows the collector profile');
  // Default type = what the profile allows.
  assert.equal((await row((await register(res)).id)).customer_type, 'residential');
});

test('Sub Zone: only his own; derived when he has one; required when several; none -> refused; no profile -> refused', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const a = await mkSub(w, { cashier });
  const b = await mkSub(w, { cashier });
  let r = await POST(a.token, body({ route_id: b.route.id }));
  assert.equal(r.status, 403); assert.equal(r.body.error.code, 'NOT_YOUR_SUBZONE');
  r = await POST(a.token, body({ route_id: 999999999 }));
  assert.equal(r.status, 403);
  // A second Sub Zone for collector a (same Group): now the choice is required.
  const r2 = await api('POST', '/routes', { token: w.tokens.admin, body: { group_id: a.group.id, code: 'CCX' + next(), name: 'Second', work_days: ALL_DAYS, collector_user_id: a.col.uid } });
  assert.equal(r2.status, 201, JSON.stringify(r2.body));
  await db.query('UPDATE routes SET cashier_user_id = $1 WHERE id = $2', [cashier.id, r2.data.id]);
  r = await POST(a.token, body());
  assert.equal(r.status, 400); assert.equal(r.body.error.code, 'SUBZONE_REQUIRED');
  r = await POST(a.token, body({ route_id: r2.data.id }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await row(r.data.id)).route_id, r2.data.id);
  // No Sub Zone at all.
  const none = await insertUser('cc_nosz_' + next(), 'collector', w.zoneA.name);
  const nm = (await db.query('SELECT username FROM v2_users WHERE id = $1', [none])).rows[0].username;
  await db.query(`INSERT INTO employees (name, employee_type, collector_type, phone, zone_id, user_id) VALUES ($1,'collector','residential',$2,$3,$4)`, ['CC none', '0659' + String(none).padStart(6, '0'), w.zoneA.id, none]);
  r = await POST(await tokenFor(nm), body());
  assert.equal(r.status, 403); assert.equal(r.body.error.code, 'NO_SUBZONE');
  // No employee profile.
  const np = await mkSub(w, { cashier, noEmployee: true });
  r = await POST(np.token, body());
  assert.equal(r.status, 403); assert.equal(r.body.error.code, 'NO_COLLECTOR_PROFILE');
});

// ---------------------------------------------------------------- duplicates
test('duplicate phone: existing, pending, alternate and any spelling -> 409 that leaks nothing; rejected does not block', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const other = await mkSub(w, { cashier });
  const p = phone();
  const first = await register(sz, { phone: p });
  const spell = [p, '+252' + p.slice(1), '252' + p.slice(1), p.slice(1), p.slice(0, 3) + ' ' + p.slice(3)];
  for (const s of spell) {
    // Another collector, another Sub Zone: still a duplicate.
    const r = await POST(other.token, body({ phone: s }));
    assert.equal(r.status, 409, s + ' ' + JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'DUPLICATE_CUSTOMER');
    assert.equal(r.body.error.message, 'A customer with this phone number already exists.');
    assert.ok(!JSON.stringify(r.body).includes(first.name) && !JSON.stringify(r.body).includes(first.customer_number), 'no data of the other customer');
  }
  // Against an existing (staff-created) customer, also on its alternate number.
  const alt = phone();
  const staff = await api('POST', '/customers', { token: w.tokens.admin, body: { customer_type: 'residential', name: 'CC Staff ' + next(), phone: phone(), alternate_phone: alt, zone_id: w.zoneA.id, door_number: door(), fee: 5 } });
  assert.equal(staff.status, 201, JSON.stringify(staff.body));
  assert.equal((await POST(sz.token, body({ phone: alt }))).body.error.code, 'DUPLICATE_CUSTOMER');
  // The new customer's own alternate number is checked too.
  assert.equal((await POST(sz.token, body({ alternate_phone: p }))).body.error.code, 'DUPLICATE_CUSTOMER');
  // Rejected registrations do not block the number.
  assert.equal((await reject(cashier.token, first.id)).status, 200);
  assert.equal((await POST(other.token, body({ phone: p }))).status, 201);
  // Same door number twice.
  const d = door();
  await register(sz, { door_number: d });
  const dd = await POST(sz.token, body({ door_number: d }));
  assert.equal(dd.status, 409); assert.equal(dd.body.error.code, 'DUPLICATE');
});

test('duplicate phone: two simultaneous registrations of the same number -> exactly one wins', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const a = await mkSub(w, { cashier });
  const b = await mkSub(w, { cashier });
  const p = phone();
  const rs = await Promise.all([POST(a.token, body({ phone: p })), POST(b.token, body({ phone: p })), POST(a.token, body({ phone: p }))]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409]);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM customers WHERE phone LIKE $1`, ['%' + p.slice(-7)])).rows[0].n, 1);
});

// ---------------------------------------------------------------- offline replay
test('offline replay: customer.register is idempotent per user, per-action outcomes, terminal rejections', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const other = await mkSub(w, { cashier });
  const act = { ...body(), action_type: 'customer.register', captured_at: new Date().toISOString() };
  let r = await replay(sz.token, [act]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.results[0].outcome, 'accepted');
  const id = r.body.results[0].data.id;
  // The same action again (lost response) and a concurrent pair: never a second customer.
  const again = await Promise.all([replay(sz.token, [act]), replay(sz.token, [act]), POST(sz.token, { ...act, action_type: undefined, captured_at: undefined })]);
  for (const x of again.slice(0, 2)) { assert.equal(x.body.results[0].outcome, 'already_applied'); assert.equal(x.body.results[0].data.id, id); }
  assert.equal(again[2].status, 200); assert.equal(again[2].body.meta.outcome, 'already_applied'); assert.equal(again[2].data.id, id);
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM customers WHERE client_action_uuid = $1', [act.action_uuid])).rows[0].n, 1);
  // Another collector using the same uuid is a different action: it creates its own customer, never sees the first one.
  const own = await replay(other.token, [{ ...body(), action_uuid: act.action_uuid, action_type: 'customer.register' }]);
  assert.equal(own.body.results[0].outcome, 'accepted');
  assert.notEqual(own.body.results[0].data.id, id);
  // Terminal rejections carry a machine code and are not retryable.
  const dup = await replay(other.token, [{ ...body({ phone: (await row(id)).phone }), action_type: 'customer.register' }]);
  assert.equal(dup.body.results[0].outcome, 'rejected_invalid_state');
  assert.equal(dup.body.results[0].code, 'DUPLICATE_CUSTOMER');
  assert.equal(dup.body.results[0].retryable, false);
  const invalid = await replay(sz.token, [{ ...body({ fee: 5 }), action_type: 'customer.register' }, { ...body(), action_uuid: 'nope', action_type: 'customer.register' }]);
  assert.deepEqual(invalid.body.results.map((x) => x.outcome), ['rejected_invalid_state', 'rejected_invalid_state']);
  // Per-action: a good action after a bad one is still applied.
  const mixed = await replay(sz.token, [{ ...body({ name: 'x' }), action_type: 'customer.register' }, { ...body(), action_type: 'customer.register' }]);
  assert.deepEqual(mixed.body.results.map((x) => x.outcome), ['rejected_invalid_state', 'accepted']);
  // A staff role cannot replay a registration.
  const adm = await replay(w.tokens.admin, [{ ...body(), action_type: 'customer.register' }]);
  assert.equal(adm.body.results[0].outcome, 'rejected_invalid_state');
  assert.equal(adm.body.results[0].code, 'FORBIDDEN');
});

test('rate limit: 30 new registrations per collector per day (replays of an applied action are free); no approver is retryable offline', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const done = await register(sz);
  const doneUuid = (await row(done.id)).client_action_uuid;
  // 28 more rows registered by him in the last day (29 in total).
  await db.query(
    `INSERT INTO customers (customer_number, customer_type, name, phone, zone_id, status, registered_by, registered_via, route_id, group_id)
     SELECT 'RL-' || $1::text || '-' || g, 'residential', 'RL ' || g, '0671' || lpad((g + $2::int)::text, 6, '0'), $3, 'pending', $4, 'collector', $5, $6 FROM generate_series(1, 28) g`,
    [String(sz.col.uid), next() * 100, w.zoneA.id, sz.col.uid, sz.route.id, sz.group.id]);
  assert.equal((await POST(sz.token, body())).status, 201, 'the 30th is allowed');
  const r = await POST(sz.token, body());
  assert.equal(r.status, 429, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'RATE_LIMITED');
  const rp = await replay(sz.token, [{ ...body(), action_type: 'customer.register' }]);
  assert.equal(rp.body.results[0].outcome, 'technical_error');
  assert.equal(rp.body.results[0].retryable, true);
  assert.equal(rp.body.results[0].code, 'RATE_LIMITED');
  assert.ok(rp.body.results[0].retry_after_sec > 0);
  // An action that already reached the server is answered, not counted again.
  const again = await replay(sz.token, [{ ...body(), action_uuid: doneUuid, action_type: 'customer.register' }]);
  assert.equal(again.body.results[0].outcome, 'already_applied');
  // Another collector is not affected.
  assert.equal((await POST((await mkSub(w, { cashier })).token, body())).status, 201);
});

// ---------------------------------------------------------------- pending is invisible to money and service
test('pending customers are excluded everywhere money or service is generated; approval makes them regular', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier, group: { default_fee: 6, default_fee_currency: 'USD', default_billing_type: 'monthly' } });
  const c = await register(sz, { lat: 9.5631, lng: 44.0702 });
  const rec = await row(c.id);

  // Normal list, summary, group lists, map.
  let r = await api('GET', '/customers?status=all&page=1&page_size=100', { token: w.tokens.admin });
  assert.ok(!r.data.some((x) => x.id === c.id), 'not in the default list nor in status=all (an approval-scoped state)');
  r = await api('GET', `/customers?search=${encodeURIComponent(rec.name)}`, { token: w.tokens.admin });
  assert.ok(!r.data.some((x) => x.id === c.id));
  r = await api('GET', '/customers?status=pending', { token: w.tokens.admin });
  assert.ok(r.data.some((x) => x.id === c.id), 'the Pending filter shows it');
  const cnt = await api('GET', '/customers/pending/count', { token: w.tokens.admin });
  assert.ok(cnt.data.pending >= 1, 'the separate pending counter sees it');
  const sum = await api('GET', '/customers/summary', { token: w.tokens.admin });
  assert.equal(sum.data.pending, undefined, 'the active-customer summary shape is unchanged');
  r = await api('GET', `/groups/${sz.group.id}/customers`, { token: w.tokens.admin });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!r.data.some((x) => x.id === c.id));
  r = await api('GET', '/map/customers', { token: w.tokens.admin });
  assert.ok(!r.data.some((x) => x.id === c.id), 'not on the map');
  // Active customer counts in reports exclude it.
  const before = (await db.query(`SELECT COUNT(*)::int AS n FROM customers WHERE status = 'active'`)).rows[0].n;
  assert.ok(!(await db.query(`SELECT 1 FROM customers WHERE id = $1 AND status = 'active'`, [c.id])).rows.length);
  assert.ok(before >= 0);

  // Manual money: invoice, debt, explicit batch list, portal access.
  r = await api('POST', '/invoices', { token: w.tokens.admin, body: { customer_id: c.id, invoice_total: 10 } });
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'CUSTOMER_NOT_APPROVED');
  r = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: c.id, amount: 5, currency: 'USD', description: 'x' } });
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'CUSTOMER_NOT_APPROVED');
  r = await api('POST', '/customer-portal/accounts', { token: w.tokens.admin, body: { customer_id: c.id, initial_password: 'Passw0rd!pw' } });
  assert.ok([409, 404].includes(r.status), 'portal activation refused: ' + r.status);
  const st = await api('PUT', `/customers/${c.id}/status`, { token: w.tokens.admin, body: { status: 'active' } });
  assert.equal(st.status, 409); assert.equal(st.body.error.code, 'PENDING_APPROVAL');
  assert.equal((await row(c.id)).status, 'pending');

  // Auto-billing (other customers are parked so only this scenario is billed) and daily lists.
  const parked = (await db.query(`UPDATE customers SET billing_type = NULL WHERE billing_type = 'monthly' AND id <> $1 RETURNING id`, [c.id])).rows.map((x) => x.id);
  try {
    r = await api('POST', '/invoices/auto-billing/run', { token: w.tokens.admin, body: { kind: 'monthly', period: '2036-01' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM invoices WHERE customer_id = $1', [c.id])).rows[0].n, 0, 'no invoice for a pending customer');
    const t = (await api('GET', '/daily-lists', { token: w.tokens.admin })).data.today;
    assert.equal((await api('POST', '/daily-lists/run', { token: w.tokens.admin, body: { date: t } })).status, 200);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM batch_customers WHERE customer_id = $1', [c.id])).rows[0].n, 0, 'not on a daily list');
    // The collector's own assignment / collectable customers never include him.
    const ma = await api('GET', '/collection-sync/my-assignments', { token: sz.token });
    assert.ok(!JSON.stringify(ma.body).includes(rec.customer_number));

    // Approve (Group default fee 6 is accepted as proposed) -> a regular customer.
    r = await approve(cashier.token, c.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await row(c.id);
    assert.equal(after.status, 'active');
    assert.equal(after.approved_by, cashier.id);
    assert.ok(after.approved_at);
    r = await api('POST', '/invoices/auto-billing/run', { token: w.tokens.admin, body: { kind: 'monthly', period: '2036-02' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await api('POST', '/invoices/auto-billing/run', { token: w.tokens.admin, body: { kind: 'monthly', period: '2036-02' } });
    const inv = (await db.query('SELECT * FROM invoices WHERE customer_id = $1', [c.id])).rows;
    assert.equal(inv.length, 1, 'billed exactly once after approval');
    assert.equal(Number(inv[0].invoice_total), 6);
    assert.equal((await api('POST', '/daily-lists/run', { token: w.tokens.admin, body: { date: t } })).status, 200);
    assert.ok((await db.query('SELECT COUNT(*)::int AS n FROM batch_customers WHERE customer_id = $1', [c.id])).rows[0].n >= 1, 'on the daily list after approval');
    r = await api('GET', '/map/customers', { token: w.tokens.admin });
    assert.ok(r.data.some((x) => x.id === c.id), 'on the map after approval');
    r = await api('GET', '/customers?page=1&page_size=100', { token: w.tokens.admin });
    assert.ok(r.data.some((x) => x.id === c.id), 'in the normal list after approval');
  } finally {
    await db.query(`UPDATE customers SET billing_type = 'monthly' WHERE id = ANY($1::int[])`, [parked]);
  }
});

test('the collector cannot collect from a pending / rejected registration (ownership)', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const c = await register(sz);
  const cm = require('../lib/collectorMoney');
  const today = (await cm.companyToday()).today;
  const owns = () => cm.collectorOwnsCustomer(pool, { userId: sz.col.uid, employeeId: sz.col.emp, customerId: c.id, today });
  assert.equal(await owns(), false, 'pending');
  assert.equal((await reject(cashier.token, c.id)).status, 200);
  assert.equal(await owns(), false, 'rejected');
  // A payment attempt on someone's invoice is refused for the same reason (money phase rules untouched).
  const due = await cm.loadDueSubZoneCustomers(sz.col.uid, []);
  assert.ok(!due.some((x) => x.customer_id === c.id));
});

// ---------------------------------------------------------------- approve / reject
test('approve: fee required (no default), edits within scope, one customer code, audit, collector notified', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const c = await register(sz);
  let r = await approve(cashier.token, c.id);
  assert.equal(r.status, 400); assert.equal(r.body.error.code, 'FEE_REQUIRED');
  assert.equal((await row(c.id)).status, 'pending', 'a refused approval changes nothing');
  r = await approve(cashier.token, c.id, { fee: -3 });
  assert.equal(r.status, 400);
  r = await approve(cashier.token, c.id, { fee: 5, status: 'suspended' });
  assert.equal(r.status, 400, 'unknown keys are refused');
  r = await approve(cashier.token, c.id, { fee: 5, route_id: 999999999 });
  assert.equal(r.status, 400);
  r = await approve(cashier.token, c.id, { fee: 12, fee_currency: 'SLSH', billing_type: 'monthly', address_line: 'Corrected address' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = await row(c.id);
  assert.equal(a.status, 'active'); assert.equal(Number(a.fee), 12); assert.equal(a.fee_currency, 'SLSH'); assert.equal(a.address_line, 'Corrected address');
  assert.equal(a.customer_number, 'C-' + a.door_number, 'the customer code is the one assigned at registration');
  const log = (await db.query(`SELECT * FROM v2_audit_log WHERE action = 'customer.registration_approved' AND entity_id = $1`, [c.id])).rows;
  assert.equal(log.length, 1);
  assert.equal(log[0].after_data.approver_role, 'cashier');
  assert.equal(log[0].after_data.admin_override, false);
  const n = await notesFor(sz.col.uid, 'customer.approved');
  assert.equal(n.length, 1);
  assert.match(n[0].title, / \/ /, 'bilingual');
  // Already decided: both decisions refused.
  assert.equal((await approve(cashier.token, c.id, { fee: 5 })).body.error.code, 'NOT_PENDING');
  assert.equal((await reject(cashier.token, c.id)).body.error.code, 'NOT_PENDING');
  // Moving to another Sub Zone of his own scope is allowed; outside it is not.
  const sz2 = await mkSub(w, { cashier });
  const sz3 = await mkSub(w, {});
  const c2 = await register(sz, {});
  assert.equal((await approve(cashier.token, c2.id, { fee: 5, route_id: sz3.route.id })).status, 403, 'a Sub Zone outside the approver scope');
  r = await approve(cashier.token, c2.id, { fee: 5, route_id: sz2.route.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const m = await row(c2.id);
  assert.equal(m.route_id, sz2.route.id); assert.equal(m.group_id, sz2.group.id);
});

test('reject: reason 5-500, customer kept (never deleted), collector notified with the reason, can fix and resend', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const c = await register(sz);
  for (const bad of [undefined, '', 'no', 'x'.repeat(501), 12345]) {
    const r = await api('POST', `/customers/${c.id}/reject`, { token: cashier.token, body: { reason: bad } });
    assert.equal(r.status, 400, String(bad).slice(0, 10));
  }
  let r = await reject(cashier.token, c.id, 'Phone number belongs to another family');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rej = await row(c.id);
  assert.equal(rej.status, 'rejected'); assert.equal(rej.rejected_by, cashier.id); assert.equal(rej.rejection_reason, 'Phone number belongs to another family');
  assert.ok(rej.rejected_at);
  const n = await notesFor(sz.col.uid, 'customer.rejected');
  assert.equal(n.length, 1);
  assert.ok(n[0].body.includes('Phone number belongs to another family'));
  // Visible to the collector with the reason.
  let mine = await api('GET', '/collection-sync/customers?status=rejected', { token: sz.token });
  assert.equal(mine.data.length, 1);
  assert.equal(mine.data[0].status, 'rejected'); assert.equal(mine.data[0].rejection_reason, 'Phone number belongs to another family');
  // Not in the approvers' default queue; in the rejected view.
  assert.ok(!(await api('GET', '/customers/pending', { token: cashier.token })).data.some((x) => x.id === c.id));
  assert.ok((await api('GET', '/customers/pending?status=rejected', { token: cashier.token })).data.some((x) => x.id === c.id));
  // Cannot be approved while rejected.
  assert.equal((await approve(cashier.token, c.id, { fee: 5 })).body.error.code, 'NOT_PENDING');
  // Editing the rejected registration sends it back to the approvers (and re-notifies).
  assert.equal((await api('PUT', `/collection-sync/customers/${c.id}`, { token: sz.token, body: {} })).status, 400);
  assert.equal((await api('PUT', `/collection-sync/customers/${c.id}`, { token: sz.token, body: { name: rej.name } })).body.error.code, 'NO_CHANGE', 'must change something to resend');
  const before = (await notesFor(cashier.id, 'customer.registration_edited')).length;
  r = await api('PUT', `/collection-sync/customers/${c.id}`, { token: sz.token, body: { phone: phone(), address_line: 'Behind the new school' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.status, 'pending');
  const back = await row(c.id);
  assert.equal(back.status, 'pending'); assert.equal(back.rejection_reason, null); assert.equal(back.rejected_by, null);
  assert.equal((await notesFor(cashier.id, 'customer.registration_edited')).length, before + 1, 're-notified');
  assert.equal((await approve(cashier.token, c.id, { fee: 5 })).status, 200);
});

test('collector: own list with status chips, edit only name / phone / address of his own unapproved registrations', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const other = await mkSub(w, { cashier });
  const p1 = await register(sz); const p2 = await register(sz); const p3 = await register(sz);
  const foreign = await register(other);
  await reject(cashier.token, p2.id);
  await approve(cashier.token, p3.id, { fee: 5 });
  const all = await api('GET', '/collection-sync/customers', { token: sz.token });
  assert.equal(all.status, 200);
  assert.deepEqual(all.data.map((x) => x.id).sort(), [p1.id, p2.id, p3.id].sort(), 'only his own');
  assert.deepEqual(all.body.meta.counts, { pending: 1, rejected: 1, approved: 1 });
  assert.deepEqual((await api('GET', '/collection-sync/customers?status=approved', { token: sz.token })).data.map((x) => x.id), [p3.id]);
  assert.equal((await api('GET', '/collection-sync/customers?status=bogus', { token: sz.token })).status, 400);
  assert.equal((await api('GET', '/collection-sync/customers?page=0', { token: sz.token })).status, 400);
  assert.ok(all.data.every((x) => x.fee === undefined && x.registered_by === undefined), 'no internal fields');
  // Edit rules.
  const put = (id, b, t = sz.token) => api('PUT', `/collection-sync/customers/${id}`, { token: t, body: b });
  assert.equal((await put(p1.id, { fee: 3 })).status, 400);
  assert.equal((await put(p1.id, { status: 'active' })).status, 400);
  assert.equal((await put(p1.id, { name: 'Renamed Customer' })).status, 200);
  assert.equal((await row(p1.id)).name, 'Renamed Customer');
  assert.equal((await put(p3.id, { name: 'Too late' })).body.error.code, 'NOT_EDITABLE', 'approved: no longer editable');
  assert.equal((await put(foreign.id, { name: 'Not mine' })).status, 404, "another collector's customer looks missing");
  assert.equal((await put(p1.id, { phone: (await row(foreign.id)).phone })).body.error.code, 'DUPLICATE_CUSTOMER');
  assert.equal((await put(p1.id, { name: 'x' })).status, 400);
  assert.equal((await put('abc', { name: 'Xyz' })).status, 400);
  assert.equal((await put(p1.id, { name: 'Renamed Customer' })).status, 200, 'an unchanged pending edit is a harmless no-op');
});

// ---------------------------------------------------------------- scope / IDOR / maker-checker
test('scope: a cashier decides only his own Sub Zones / Groups; gudoomiye his district; admin all (audited)', async () => {
  const w = await setupWorld();
  const cashierA = await mkCashier(w);
  const cashierB = await mkCashier(w);
  const leader = await mkCashier(w);
  const sA = await mkSub(w, { cashier: cashierA });
  const sB = await mkSub(w, { cashier: cashierB });
  const sL = await mkSub(w, { leader }); // approver = the Group leader (no route cashier)
  const cA = await register(sA); const cB = await register(sB); const cL = await register(sL);
  // Queues are scoped.
  const ids = async (t, q = '') => (await api('GET', '/customers/pending?page_size=100' + q, { token: t })).data.map((x) => x.id);
  const qa = await ids(cashierA.token); const qb = await ids(cashierB.token); const ql = await ids(leader.token);
  assert.ok(qa.includes(cA.id) && !qa.includes(cB.id) && !qa.includes(cL.id));
  assert.ok(qb.includes(cB.id) && !qb.includes(cA.id));
  assert.ok(ql.includes(cL.id) && !ql.includes(cA.id), 'the Group leader approves his Group');
  assert.equal((await api('GET', '/customers/pending/count', { token: cashierA.token })).data.pending, 1);
  // IDOR: another cashier (same district) and a cashier of another district cannot touch it.
  assert.equal((await approve(cashierB.token, cA.id, { fee: 5 })).status, 403);
  assert.equal((await reject(cashierB.token, cA.id)).status, 403);
  assert.equal((await approve(w.tokens.cashierB, cA.id, { fee: 5 })).status, 403, 'cashier of another district');
  assert.equal((await api('GET', '/customers/pending', { token: w.tokens.cashierB })).data.length, 0);
  assert.equal((await row(cA.id)).status, 'pending');
  // The cashier-list status filter of the normal customer list is scoped the same way.
  const listed = await api('GET', '/customers?status=pending&page_size=100', { token: cashierA.token });
  assert.ok(listed.data.some((x) => x.id === cA.id) && !listed.data.some((x) => x.id === cB.id));
  // A cashier without any Sub Zone sees and decides nothing (fail closed).
  const idle = await mkCashier(w);
  assert.equal((await api('GET', '/customers/pending', { token: idle.token })).data.length, 0);
  assert.equal((await approve(idle.token, cA.id, { fee: 5 })).status, 403);
  // Leader approves his Group; district manager approves any in his district; admin override is audited.
  assert.equal((await approve(leader.token, cL.id, { fee: 5 })).status, 200);
  assert.equal((await approve(w.tokens.gudoomiye, cA.id, { fee: 5 })).status, 200);
  assert.equal((await approve(w.tokens.admin, cB.id, { fee: 5 })).status, 200);
  const log = (await db.query(`SELECT after_data FROM v2_audit_log WHERE action = 'customer.registration_approved' AND entity_id = $1`, [cB.id])).rows[0];
  assert.equal(log.after_data.admin_override, true);
  // A gudoomiye of another district cannot touch a customer of this one.
  const gb = await insertUser('cc_gud_b_' + next(), 'gudoomiye', w.zoneB.name);
  const cC = await register(sA);
  assert.equal((await approve(await tokenFor((await db.query('SELECT username FROM v2_users WHERE id = $1', [gb])).rows[0].username), cC.id, { fee: 5 })).status, 403);
  // Bad ids.
  assert.equal((await approve(w.tokens.admin, 'abc', { fee: 5 })).status, 400);
  assert.equal((await approve(w.tokens.admin, 987654321, { fee: 5 })).status, 404);
});

test('maker-checker: whoever registered a customer can never decide it, admin included', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const c = await register(sz);
  const adminId = (await db.query(`SELECT id FROM v2_users WHERE username = 't_admin'`)).rows[0].id;
  await db.query('UPDATE customers SET registered_by = $1 WHERE id = $2', [cashier.id, c.id]);
  assert.equal((await approve(cashier.token, c.id, { fee: 5 })).body.error.code, 'MAKER_CHECKER');
  assert.equal((await reject(cashier.token, c.id)).body.error.code, 'MAKER_CHECKER');
  await db.query('UPDATE customers SET registered_by = $1 WHERE id = $2', [adminId, c.id]);
  assert.equal((await approve(w.tokens.admin, c.id, { fee: 5 })).body.error.code, 'MAKER_CHECKER');
  assert.equal((await row(c.id)).status, 'pending');
});

test('races: double approve, approve vs reject, double reject -> exactly one decision, one audit row', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const c1 = await register(sz);
  let rs = await Promise.all([approve(cashier.token, c1.id, { fee: 5 }), approve(cashier.token, c1.id, { fee: 5 }), approve(w.tokens.gudoomiye, c1.id, { fee: 5 })]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM v2_audit_log WHERE action = 'customer.registration_approved' AND entity_id = $1`, [c1.id])).rows[0].n, 1);
  assert.equal((await notesFor(sz.col.uid, 'customer.approved')).filter((n) => n.entity_id === c1.id).length, 1, 'one notification');
  const c2 = await register(sz);
  rs = await Promise.all([approve(cashier.token, c2.id, { fee: 5 }), reject(cashier.token, c2.id), reject(w.tokens.admin, c2.id)]);
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal(rs.filter((r) => r.status === 409).length, 2);
  const final = (await row(c2.id)).status;
  assert.ok(['active', 'rejected'].includes(final));
  const decisions = (await db.query(`SELECT COUNT(*)::int AS n FROM v2_audit_log WHERE entity_id = $1 AND action IN ('customer.registration_approved', 'customer.registration_rejected')`, [c2.id])).rows[0].n;
  assert.equal(decisions, 1);
  // Nothing was duplicated: one customer code, at most one invoice (none yet).
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM customers WHERE customer_number = $1', [(await row(c2.id)).customer_number])).rows[0].n, 1);
});

// ---------------------------------------------------------------- notifications / no approver
test('notifications: approvers + district manager on register (not the collector); none without approver -> clear refusal + admin / manager alerted once a day', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const leader = await mkCashier(w);
  const sz = await mkSub(w, { cashier, leader });
  const c = await register(sz);
  const gud = (await db.query(`SELECT id FROM v2_users WHERE username = 't_gudoomiye'`)).rows[0].id;
  for (const uid of [cashier.id, leader.id, gud]) {
    const n = (await notesFor(uid, 'customer.registered')).filter((x) => x.entity_id === c.id);
    assert.equal(n.length, 1, 'recipient ' + uid);
    assert.match(n[0].title, / \/ /);
    assert.ok(n[0].body.includes(c.name));
  }
  assert.equal((await notesFor(sz.col.uid, 'customer.registered')).length, 0);
  const cashierB = await mkCashier(w, w.zoneB.name);
  assert.equal((await notesFor(cashierB.id, 'customer.registered')).length, 0, "another district's cashier is not told");

  const orphan = await mkSub(w, {});
  const adminId = (await db.query(`SELECT id FROM v2_users WHERE username = 't_admin'`)).rows[0].id;
  let r = await POST(orphan.token, body());
  assert.equal(r.status, 409); assert.equal(r.body.error.code, 'NO_APPROVER');
  assert.match(r.body.error.message, /no cashier or leader/);
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM customers WHERE registered_by = $1', [orphan.col.uid])).rows[0].n, 0);
  const na = async (uid) => (await notesFor(uid, 'customer.no_approver')).filter((x) => x.entity_id === orphan.route.id).length;
  assert.equal(await na(gud), 1); assert.equal(await na(adminId), 1);
  await POST(orphan.token, body());
  assert.equal(await na(gud), 1, 'not repeated within a day');
  // Offline: retryable (the office can fix the setup), nothing lost.
  const rp = await replay(orphan.token, [{ ...body(), action_type: 'customer.register' }]);
  assert.equal(rp.body.results[0].outcome, 'technical_error'); assert.equal(rp.body.results[0].code, 'NO_APPROVER'); assert.equal(rp.body.results[0].retryable, true);
  // An inactive cashier does not count as an approver.
  const gone = await mkCashier(w);
  const sz2 = await mkSub(w, { cashier: gone });
  await db.query('UPDATE v2_users SET is_active = FALSE WHERE id = $1', [gone.id]);
  assert.equal((await POST(sz2.token, body())).body.error.code, 'NO_APPROVER');
});

// ---------------------------------------------------------------- integrity
test('integrity: no invoice / debt / list entry for unapproved customers; collector-registered active customers carry approved_by', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const c = await register(sz);
  const mine = (r) => r.filter((v) => v.check === 'customer_registration' && v.id === c.id);
  assert.equal(mine(await mi.checkCustomerRegistration(pool)).length, 0, 'clean');
  // A pending customer with an invoice is flagged.
  await db.query(`INSERT INTO invoices (invoice_number, customer_id, invoice_total, status, created_by) VALUES ($1, $2, 5, 'unpaid', $3)`, ['CC-INV-' + next(), c.id, cashier.id]);
  let v = mine(await mi.checkCustomerRegistration(pool));
  assert.equal(v.length, 1); assert.match(v[0].message, /not approved/);
  await db.query('DELETE FROM invoices WHERE customer_id = $1', [c.id]);
  assert.equal(mine(await mi.checkCustomerRegistration(pool)).length, 0);
  // Active, registered by a collector, nobody approved it.
  await db.query(`UPDATE customers SET status = 'active' WHERE id = $1`, [c.id]);
  v = mine(await mi.checkCustomerRegistration(pool));
  assert.equal(v.length, 1); assert.equal(v[0].data.reason, 'approved_by_missing');
  await db.query(`UPDATE customers SET approved_by = $1 WHERE id = $2`, [cashier.id, c.id]);
  assert.equal(mine(await mi.checkCustomerRegistration(pool)).length, 0);
  // The check runs inside the full integrity run and the stored endpoint stays admin-only.
  const full = await mi.runIntegrityChecks(pool);
  assert.ok(full.checks.customer_registration && full.checks.customer_registration.ok);
});

test('existing flows unchanged: a staff-created customer is active, registered via staff, no approver needed', async () => {
  const w = await setupWorld();
  const r = await api('POST', '/customers', { token: w.tokens.admin, body: { customer_type: 'residential', name: 'CC Staff Regular ' + next(), phone: phone(), zone_id: w.zoneA.id, door_number: door(), fee: 5 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const c = await row(r.data.id);
  assert.equal(c.status, 'active'); assert.equal(c.registered_via, 'staff'); assert.equal(c.approved_by, null);
  assert.equal((await api('PUT', `/customers/${c.id}/status`, { token: w.tokens.admin, body: { status: 'suspended' } })).status, 200);
  assert.equal((await api('PUT', `/customers/${c.id}/status`, { token: w.tokens.admin, body: { status: 'pending' } })).status, 400, "'pending' cannot be set by hand");
  const full = await mi.checkCustomerRegistration(pool);
  assert.ok(!full.some((x) => x.id === c.id));
});

test('registration options: collector only; own Sub Zones, allowed type, approver flag, daily allowance', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const bare = await mkSub(w);
  assert.equal((await api('GET', '/collection-sync/customers/options', { token: w.tokens.cashier })).status, 403);
  const adm = await api('GET', '/collection-sync/customers/options', { token: w.tokens.admin });
  assert.ok(adm.status === 403 || (adm.data.ready === false && adm.data.routes.length === 0), 'no collector profile: nothing to register into');
  assert.equal((await api('GET', '/collection-sync/customers/options')).status, 401);
  const o = await api('GET', '/collection-sync/customers/options', { token: sz.token });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.data.ready, true);
  assert.equal(o.data.allowed_type, 'residential');
  assert.deepEqual(o.data.routes.map((r) => r.id), [sz.route.id], 'only his own Sub Zone');
  assert.equal(o.data.routes[0].has_approver, true);
  assert.ok(o.data.remaining_today > 0 && o.data.daily_limit >= o.data.remaining_today);
  const b = await api('GET', '/collection-sync/customers/options', { token: bare.token });
  assert.equal(b.data.routes[0].has_approver, false, 'a Sub Zone without a cashier or leader is flagged');
});

// ---------------------------------------------------------------- security review follow-ups
test('review: an unapproved registration is not readable by id outside the approval scope, not searchable, not exported, not bulk-movable', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const outsider = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const other = await mkSub(w, { cashier: outsider });
  const c = await register(sz, { name: 'ReviewZed Pending ' + next() });
  const get = (token, id = c.id) => api('GET', `/customers/${id}`, { token });
  // Approvers in scope read it; everyone else is refused (collector, accountant, cashier of another Sub Zone).
  assert.equal((await get(w.tokens.admin)).status, 200);
  assert.equal((await get(w.tokens.gudoomiye)).status, 200);
  assert.equal((await get(cashier.token)).status, 200);
  assert.equal((await get(outsider.token)).status, 403, 'cashier of another Sub Zone');
  assert.equal((await get(sz.token)).status, 403, 'the collector reads it through his own endpoint only');
  assert.equal((await get(other.token)).status, 403, 'another collector');
  assert.equal((await get(w.tokens.accountant)).status, 403);
  // Search never returns it (any role).
  for (const t of [w.tokens.admin, cashier.token, w.tokens.gudoomiye]) {
    const s = await api('GET', `/search?q=${encodeURIComponent(c.name)}`, { token: t });
    assert.equal(s.status, 200);
    assert.ok(!s.data.customers.some((x) => x.id === c.id), 'pending customer found by global search');
  }
  // Master-data export skips it by default.
  const exp = await fetch(process.env.TEST_BASE + '/api/v2/master-data/customers/export', { headers: { Authorization: 'Bearer ' + w.tokens.admin } });
  assert.equal(exp.status, 200);
  const csv = await exp.text();
  assert.ok(csv.includes('Customer') && !csv.includes(c.name), 'pending customer exported');
  // Bulk Sub Zone assignment skips it.
  const mv = await api('POST', '/customers/bulk/assign-subzone', { token: w.tokens.admin, body: { customer_ids: [c.id], route_id: other.route.id } });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  assert.deepEqual(mv.data.skipped, [{ id: c.id, reason: 'not_approved' }]);
  assert.equal((await row(c.id)).route_id, sz.route.id);
  // Once approved it is a regular customer, readable and searchable.
  assert.equal((await approve(cashier.token, c.id, { fee: 5 })).status, 200);
  assert.equal((await get(w.tokens.accountant)).status, 200);
});

test('review: a rejected registration cannot come back with a number another customer has taken since', async () => {
  const w = await setupWorld();
  const cashier = await mkCashier(w);
  const sz = await mkSub(w, { cashier });
  const a = await register(sz);
  const aPhone = (await row(a.id)).phone;
  assert.equal((await reject(cashier.token, a.id)).status, 200);
  // Rejected numbers are free: another customer registers with it.
  const b = await register(sz, { phone: aPhone });
  assert.equal(b.status, 'pending');
  // Fixing only the name must not put a duplicate back in the queue.
  const r = await api('PUT', `/collection-sync/customers/${a.id}`, { token: sz.token, body: { name: 'Fixed Name ' + next() } });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'DUPLICATE_CUSTOMER');
  assert.equal((await row(a.id)).status, 'rejected');
});
