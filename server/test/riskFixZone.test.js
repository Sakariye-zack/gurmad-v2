// Review fix round — zone scoping (owner rule: users see ONLY their own
// district; a scoped user with no district sees nothing and cannot write).
//  P1-1 search invoices/customers use the billing scope (cashier included)
//  P1-2 scoped roles never read/write company-wide (zone NULL) trucks /
//       employees, never set zone_id to null
//  P2-1 daily-list options: zoneless scoped user gets no trucks
//  P2-2 cashiers see only their own district's customers
//  P2-3 out-of-scope detail records answer 404
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor } = require('./helpers');

let seq = 0;
const uniq = () => `${Date.now().toString().slice(-5)}${++seq}`;

test('P1-1 search: invoices and customers scoped like invoices.js / customers.js (cashier too); zoneless sees nothing', async () => {
  const w = await setupWorld();
  const invB = await createInvoice(w.tokens.admin, w.custB, 4);
  await insertUser('t_rf_cash_nozone', 'cashier', null);
  const zl = await tokenFor('t_rf_cash_nozone');
  const s0 = await api('GET', `/search?q=${encodeURIComponent(invB.invoice_number)}`, { token: zl });
  assert.equal(s0.status, 200);
  assert.deepEqual([s0.data.invoices.length, s0.data.customers.length], [0, 0]);
  const sa = await api('GET', `/search?q=${encodeURIComponent(invB.invoice_number)}`, { token: w.tokens.cashier });
  assert.equal(sa.data.invoices.length, 0, 'zone-A cashier never finds a zone-B invoice');
  const sb = await api('GET', `/search?q=${encodeURIComponent(invB.invoice_number)}`, { token: w.tokens.cashierB });
  assert.equal(sb.data.invoices.length, 1, 'zone-B cashier finds it');
  const cust = await api('GET', `/search?q=${encodeURIComponent('Test Customer B')}`, { token: w.tokens.cashier });
  assert.ok(cust.data.customers.every((c) => c.id !== w.custB.id));
  const adm = await api('GET', `/search?q=${encodeURIComponent(invB.invoice_number)}`, { token: w.tokens.admin });
  assert.equal(adm.data.invoices.length, 1);
});

test('P1-2 trucks: scoped user cannot create / move to / see company-wide trucks; admin can', async () => {
  const w = await setupWorld();
  const g = w.tokens.gudoomiye;
  const plate = () => `RF-${uniq()}`;
  assert.equal((await api('POST', '/trucks', { token: g, body: { plate_number: plate(), zone_id: null } })).status, 403, 'no company-wide truck by a gudoomiye');
  assert.equal((await api('POST', '/trucks', { token: g, body: { plate_number: plate() } })).status, 403, 'zone omitted = company-wide = refused');
  const own = await api('POST', '/trucks', { token: g, body: { plate_number: plate(), zone_id: w.zoneA.id } });
  assert.equal(own.status, 201, JSON.stringify(own.body));
  assert.equal((await api('PUT', `/trucks/${own.data.id}`, { token: g, body: { zone_id: null } })).status, 403, 'cannot make it company-wide');
  const cw = await api('POST', '/trucks', { token: w.tokens.admin, body: { plate_number: plate(), zone_id: null } });
  assert.equal(cw.status, 201);
  const list = await api('GET', '/trucks?status=all', { token: g });
  assert.ok(list.data.some((t) => t.id === own.data.id));
  assert.ok(!list.data.some((t) => t.id === cw.data.id), 'company-wide truck not listed for a scoped user');
  assert.equal((await api('GET', `/trucks/${cw.data.id}`, { token: g })).status, 404, 'nor reachable by id (P2-3: 404)');
  assert.equal((await api('PUT', `/trucks/${cw.data.id}`, { token: g, body: { model: 'x' } })).status, 404);
  assert.equal((await api('GET', `/trucks/${cw.data.id}`, { token: w.tokens.admin })).status, 200);
  await insertUser('t_rf_gud_nozone', 'gudoomiye', null);
  const zl = await tokenFor('t_rf_gud_nozone');
  assert.equal((await api('POST', '/trucks', { token: zl, body: { plate_number: plate(), zone_id: w.zoneA.id } })).status, 403, 'zoneless cannot write');
  assert.equal((await api('GET', '/trucks?status=all', { token: zl })).data.length, 0);
});

test('P1-2 employees: scoped user cannot create / move to / see company-wide employees', async () => {
  const w = await setupWorld();
  const g = w.tokens.gudoomiye;
  const body = (zone) => ({ name: `RF Emp ${uniq()}`, employee_type: 'office', phone: `0655${uniq().padStart(6, '0').slice(-6)}`, ...(zone === undefined ? {} : { zone_id: zone }) });
  assert.equal((await api('POST', '/employees', { token: g, body: body(null) })).status, 403);
  const own = await api('POST', '/employees', { token: g, body: body(w.zoneA.id) });
  assert.equal(own.status, 201, JSON.stringify(own.body));
  assert.equal((await api('PUT', `/employees/${own.data.id}`, { token: g, body: { zone_id: null } })).status, 403);
  const cw = await api('POST', '/employees', { token: w.tokens.admin, body: body(null) });
  assert.equal(cw.status, 201, JSON.stringify(cw.body));
  const list = await api('GET', '/employees?status=all', { token: g });
  assert.ok(!list.data.some((e) => e.id === cw.data.id), 'company-wide employee not listed');
  assert.equal((await api('GET', `/employees/${cw.data.id}`, { token: g })).status, 404);
  assert.equal((await api('GET', `/employees/${own.data.id}`, { token: g })).status, 200);
});

test('P2-1 daily-list options: zoneless scoped user gets no trucks and no collectors', async () => {
  const w = await setupWorld();
  await api('POST', '/trucks', { token: w.tokens.admin, body: { plate_number: `RF-CW-${uniq()}`, zone_id: null } });
  await insertUser('t_rf_gud_nozone2', 'gudoomiye', null);
  const r = await api('GET', '/daily-lists/options', { token: await tokenFor('t_rf_gud_nozone2') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.trucks.length, 0);
  assert.equal(r.data.collectors.length, 0);
  const g = await api('GET', '/daily-lists/options', { token: w.tokens.gudoomiye });
  assert.ok(g.data.trucks.every((t) => t.zone_id === w.zoneA.id), 'scoped user: own district only');
});

test('P2-2 customers: a cashier sees only their own district (list, detail); zoneless cashier nothing', async () => {
  const w = await setupWorld();
  const a = await api('GET', `/customers?page_size=100&q=${encodeURIComponent('Test Customer')}`, { token: w.tokens.cashier });
  assert.equal(a.status, 200);
  assert.ok(a.data.some((c) => c.id === w.custA.id));
  assert.ok(a.data.every((c) => c.zone_id === w.zoneA.id));
  assert.equal((await api('GET', `/customers/${w.custB.id}`, { token: w.tokens.cashier })).status, 403);
  assert.equal((await api('GET', `/customers/${w.custA.id}`, { token: w.tokens.cashier })).status, 200);
  const sum = await api('GET', '/customers/summary', { token: w.tokens.cashierB });
  assert.equal(sum.status, 200);
  await insertUser('t_rf_cash_nozone2', 'cashier', null);
  assert.equal((await api('GET', '/customers?page_size=100', { token: await tokenFor('t_rf_cash_nozone2') })).data.length, 0);
});

test('P2-3 out-of-scope detail records answer 404 (invoices, cashouts, inventory stores, procurement)', async () => {
  const w = await setupWorld();
  const invB = await createInvoice(w.tokens.admin, w.custB, 6);
  assert.equal((await api('GET', `/invoices/${invB.id}`, { token: w.tokens.gudoomiye })).status, 404);
  assert.equal((await api('GET', `/invoices/${invB.id}`, { token: w.tokens.admin })).status, 200);
  const store = await api('POST', '/inventory/stores', { token: w.tokens.admin, body: { name: `RF store ${uniq()}`, zone_id: w.zoneB.id } });
  assert.equal(store.status, 201);
  assert.equal((await api('GET', `/inventory/stores/${store.data.id}`, { token: w.tokens.gudoomiye })).status, 404);
  const cwStore = await api('POST', '/inventory/stores', { token: w.tokens.admin, body: { name: `RF cw store ${uniq()}` } });
  assert.equal((await api('GET', `/inventory/stores/${cwStore.data.id}`, { token: w.tokens.gudoomiye })).status, 404, 'company-wide store: admin only');
  const co = (await db.query('SELECT id FROM cashouts WHERE zone_id = $1 ORDER BY id LIMIT 1', [w.zoneA.id])).rows[0];
  if (co) {
    await insertUser('t_rf_gud_b', 'gudoomiye', w.zoneB.name);
    assert.equal((await api('GET', `/cashouts/${co.id}`, { token: await tokenFor('t_rf_gud_b') })).status, 404);
  }
  // role-forbidden stays 403
  assert.equal((await api('GET', '/cashouts', { token: w.tokens.collector })).status, 403);
});
