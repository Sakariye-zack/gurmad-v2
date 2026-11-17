// Dashboard Trends — GET /dashboard/charts. RBAC, days validation,
// zero-filling and company-timezone day boundaries, fail-closed zone scope,
// and series correctness against one fixture in its own district:
//   money by method per day == the money-received definition == the
//   Transactions summary for the same period; visits; debts aging == the
//   Debts summary; top collectors; district totals; top owing Sub Zones;
//   fleet cost per month.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor } = require('./helpers');
const ct = require('../lib/companyTime');
const charts = require('../lib/dashboardCharts');

const close = (a, b, eps = 0.011) => Math.abs(Number(a) - Number(b)) <= eps;
let seq = 0;
const uniq = () => `${Date.now().toString().slice(-6)}${++seq}`;
const get = (token, q = '') => api('GET', `/dashboard/charts${q}`, { token });

test('charts unit: days parsing, window, fleet months', () => {
  assert.equal(charts.parseDays(undefined), 30);
  assert.equal(charts.parseDays(''), 30);
  assert.equal(charts.parseDays('7'), 7);
  assert.equal(charts.parseDays('90'), 90);
  for (const bad of ['0', '14', '365', '-7', '7.5', 'abc', '1e2', '9999']) assert.equal(charts.parseDays(bad), null, bad);

  // 21:30 UTC on the 16th is already 00:30 on the 17th in Mogadishu (UTC+3).
  const w = charts.resolveWindow(7, 'Africa/Mogadishu', new Date('2026-11-16T21:30:00Z'));
  assert.equal(w.to, '2026-11-17');
  assert.equal(w.from, '2026-11-11');
  assert.equal(w.dates.length, 7);
  assert.equal(w.start.toISOString(), '2026-11-10T21:00:00.000Z');
  assert.equal(w.end.toISOString(), '2026-11-17T21:00:00.000Z');
  // UTC+14: the company day starts 14 h before UTC midnight.
  const k = charts.resolveWindow(30, 'Pacific/Kiritimati', new Date('2026-11-16T09:59:00Z'));
  assert.equal(k.to, '2026-11-16');
  assert.equal(k.dates[0], '2026-10-18');
  assert.equal(k.start.toISOString(), '2026-10-17T10:00:00.000Z');
  assert.deepEqual(charts.fleetMonths('2026-02-10'), ['2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02']);
});

test('charts: RBAC and days validation', async () => {
  const w = await setupWorld();
  for (const k of ['collector', 'cashier', 'head']) assert.equal((await get(w.tokens[k])).status, 403, k);
  assert.equal((await api('GET', '/dashboard/charts')).status, 401);
  for (const q of ['?days=abc', '?days=14', '?days=365', '?days=0', '?days=7.5']) {
    const r = await get(w.tokens.gudoomiye, q);
    assert.equal(r.status, 400, q);
    assert.equal(r.body.error.code, 'VALIDATION');
  }
  const d = await get(w.tokens.gudoomiye);
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.data.days, 30, 'default 30 days');
  const a = await get(w.tokens.accountant, '?days=7');
  assert.equal(a.status, 200);
  assert.equal(a.data.days, 7);
  assert.equal(a.data.zone_id, w.zoneA.id, 'zone accountant is scoped to the own district');
  assert.equal(a.data.fleet_by_month, null, 'fleet only for the roles that see fleet on the dashboard');
});

test('charts: zero-filled consecutive company days ending today', async () => {
  const w = await setupWorld();
  for (const days of [7, 30, 90]) {
    const d = (await get(w.tokens.gudoomiye, `?days=${days}`)).data;
    const today = ct.localDate(new Date(), d.timezone);
    assert.equal(d.to, today);
    assert.equal(d.money_by_day.length, days);
    assert.equal(d.visits_by_day.length, days);
    assert.equal(d.money_by_day[0].date, d.from);
    assert.equal(d.money_by_day[days - 1].date, today);
    for (let i = 1; i < days; i++) {
      assert.equal(d.money_by_day[i].date, ct.addDays(d.money_by_day[i - 1].date, 1));
      assert.equal(d.visits_by_day[i].date, d.money_by_day[i].date);
    }
    for (const x of d.money_by_day) for (const m of ['cash', 'zaad', 'edahab']) assert.equal(typeof x.usd_eq[m], 'number');
    assert.equal(d.fleet_by_month.length, 6);
    assert.equal(d.fleet_by_month[5].month, today.slice(0, 7));
  }
});

test('charts: scoped user without a district fails closed (empty, zero-filled)', async () => {
  await setupWorld();
  const tag = uniq();
  await insertUser(`t_ch_gud_nz_${tag}`, 'gudoomiye', `No Such District ${tag}`);
  await insertUser(`t_ch_acc_nz_${tag}`, 'zone_accountant', null);
  for (const u of [`t_ch_gud_nz_${tag}`, `t_ch_acc_nz_${tag}`]) {
    const r = await get(await tokenFor(u), '?days=7');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.data;
    assert.equal(d.zone_id, null);
    assert.equal(d.money_by_day.length, 7);
    assert.ok(d.money_by_day.every((x) => x.total_usd_eq === 0 && x.count === 0));
    assert.ok(d.visits_by_day.every((x) => x.serviced === 0 && x.missed === 0));
    assert.equal(d.payments_by_method.total_usd_eq, 0);
    assert.deepEqual([d.top_collectors, d.districts, d.top_subzones], [[], [], []]);
    for (const cur of ['USD', 'SLSH']) for (const b of charts.AGE_BUCKETS) assert.equal(d.debts_aging[cur][b].amount, 0);
  }
});

test('charts: series match the shared definitions for one district fixture', async () => {
  const w = await setupWorld();
  let rate = (await db.query('SELECT rate FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1')).rows[0];
  if (!rate) { assert.equal((await api('POST', '/exchange-rates', { token: w.tokens.admin, body: { rate: 10000 } })).status, 201); rate = { rate: 10000 }; }
  rate = Number(rate.rate);

  // ---- an isolated district with its own staff, Sub Zones and customers
  const tag = uniq();
  const zone = (await api('POST', '/zones', { token: w.tokens.admin, body: { name: `CH District ${tag}`, zone_code: `CH${tag}` } })).data;
  assert.ok(zone && zone.id);
  await insertUser(`t_ch_gud_${tag}`, 'gudoomiye', zone.name);
  const gud = await tokenFor(`t_ch_gud_${tag}`);
  await insertUser(`t_ch_cash_${tag}`, 'cashier', zone.name);
  const cashier = await tokenFor(`t_ch_cash_${tag}`);
  const tz = (await get(gud, '?days=7')).data.timezone; // fixtures are inserted below; this scope is cached only for days=7
  const today = ct.localDate(new Date(), tz);
  const yesterday = ct.addDays(today, -1);
  const midnight = ct.zonedMidnight(today, tz);

  const group = (await db.query(`INSERT INTO groups (zone_id, code, name) VALUES ($1,$2,'CH Group') RETURNING id`, [zone.id, `G${tag}`])).rows[0].id;
  const r1 = (await db.query(`INSERT INTO routes (group_id, code, name) VALUES ($1,'R1','CH Sub One') RETURNING id`, [group])).rows[0].id;
  const r2 = (await db.query(`INSERT INTO routes (group_id, code, name) VALUES ($1,'R2','CH Sub Two') RETURNING id`, [group])).rows[0].id;
  const mkCust = async (routeId) => {
    const n = uniq();
    const r = await api('POST', '/customers', { token: w.tokens.admin, body: { customer_type: 'residential', name: `CH Cust ${n}`, phone: '0657' + n.slice(-6).padStart(6, '0'), zone_id: zone.id, door_number: '8' + n, fee: 5 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    if (routeId) await db.query('UPDATE customers SET group_id = $1, route_id = $2 WHERE id = $3', [group, routeId, r.data.id]);
    return r.data;
  };
  const c1 = await mkCust(r1);
  const c2 = await mkCust(r2);
  const c3 = await mkCust(null);

  // ---- payments (each invoice paid in full, so no stray balances)
  const pay = async (cust, total, amount, currency, method) => {
    const inv = await createInvoice(cashier, cust, total);
    const ref = method === 'zaad' || method === 'edahab' ? { reference_code: `${method.toUpperCase()}${uniq()}` } : {};
    const r = await api('POST', '/payments', { token: cashier, body: { invoice_id: inv.id, amount, currency, method, ...ref } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.data;
  };
  const at = async (paymentId, instant) => db.query(`UPDATE payments SET created_at = ($1::timestamptz AT TIME ZONE 'UTC') WHERE id = $2`, [instant.toISOString(), paymentId]);
  const slshAmt = Math.round(2 * rate);
  await pay(c1, 10, 10, 'USD', 'cash');
  const zaad = await pay(c1, 4, 4, 'USD', 'zaad');
  const edahab = await pay(c1, 3, 3, 'USD', 'edahab');
  const slsh = await pay(c1, 2, slshAmt, 'SLSH', 'cash');
  await pay(c1, 2, 2, 'USD', 'debt'); // debt-marked: never money received
  const rev = await pay(c1, 5, 5, 'USD', 'cash'); // reversed: never money received; leaves 5 owed on R1
  assert.equal((await api('PUT', `/payments/${rev.id}/reverse`, { token: w.tokens.admin, body: { reason: 'charts fixture reversal' } })).status, 200);
  const sd = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: c3.id, amount: 6, description: 'CH standalone collected' } });
  assert.equal(sd.status, 201, JSON.stringify(sd.body));
  assert.equal((await api('POST', `/debts/${sd.data.id}/collect`, { token: cashier, body: { amount: 6, currency: 'USD', method: 'cash' } })).status, 201);
  // Company-timezone day boundaries: one second before local midnight is
  // yesterday, local midnight itself is today.
  await at(zaad.id, new Date(midnight.getTime() - 1000));
  await at(edahab.id, midnight);
  const slshUsd = Number((await db.query('SELECT amount_usd FROM payments WHERE id = $1', [slsh.id])).rows[0].amount_usd);

  // ---- open balances for the Sub Zone chart
  await createInvoice(w.tokens.admin, c2, 50); // R2 owes 50
  await createInvoice(w.tokens.admin, c3, 100); // no Sub Zone: not in the Sub Zone chart

  // ---- debts register for the aging chart
  const mkDebt = async (amount, currency, ageDays) => {
    const r = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: c3.id, amount, currency, description: `CH aging ${ageDays}` } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    if (ageDays) await db.query(`UPDATE debts SET created_at = created_at - ($1 || ' days')::interval WHERE id = $2`, [String(ageDays), r.data.id]);
  };
  await mkDebt(20, 'USD', 0);
  await mkDebt(7, 'USD', 45);
  await mkDebt(9, 'USD', 75);
  await mkDebt(30000, 'SLSH', 100);

  // ---- visits + collectors
  const mkCollector = async () => {
    const username = 'ch_col_' + uniq();
    const uid = await insertUser(username, 'collector', zone.name);
    return (await db.query(
      `INSERT INTO employees (name, employee_type, collector_type, phone, zone_id, user_id) VALUES ($1,'collector','residential',$2,$3,$4) RETURNING id`,
      ['CH ' + username, '0659' + String(uid).padStart(6, '0'), zone.id, uid])).rows[0].id;
  };
  const mkList = async (emp, visits) => {
    const cyc = (await db.query(`INSERT INTO collection_cycles (zone_id, cycle_type, start_date, end_date) VALUES ($1,'custom',$2::date - 5,$2::date + 5) RETURNING id`, [zone.id, today])).rows[0].id;
    const batch = (await db.query(
      `INSERT INTO batches (batch_code, zone_id, cycle_id, batch_number, start_date, end_date, status, auto_generated) VALUES ($1,$2,$3,1,$4::date,$4::date,'assigned',TRUE) RETURNING id`,
      ['CHB' + uniq(), zone.id, cyc, today])).rows[0].id;
    const task = (await db.query(`INSERT INTO tasks (batch_id, status) VALUES ($1,'pending') RETURNING id`, [batch])).rows[0].id;
    await db.query(`INSERT INTO task_resources (task_id, resource_type, resource_id) VALUES ($1,'collector',$2)`, [task, emp]);
    for (const [status, instant] of visits) {
      const c = await mkCust(null);
      await db.query(`INSERT INTO batch_customers (batch_id, customer_id, status, status_at) VALUES ($1,$2,$3,($4::timestamptz AT TIME ZONE 'UTC'))`,
        [batch, c.id, status, instant ? instant.toISOString() : null]);
    }
  };
  const nowish = new Date(Math.max(midnight.getTime() + 1000, Date.now() - 1000));
  const yNoon = new Date(ct.zonedMidnight(yesterday, tz).getTime() + 12 * 3600 * 1000);
  const emp1 = await mkCollector();
  const emp2 = await mkCollector();
  await mkList(emp1, [['serviced', nowish], ['serviced', midnight], ['missed', nowish], ['serviced', new Date(midnight.getTime() - 1000)], ['pending', null]]);
  await mkList(emp2, [['serviced', nowish], ['missed', yNoon]]);

  // ---- fleet
  const gudId = (await db.query('SELECT id FROM v2_users WHERE username = $1', [`t_ch_gud_${tag}`])).rows[0].id;
  const truck = (await db.query(`INSERT INTO trucks (plate_number, zone_id, status) VALUES ($1,$2,'active') RETURNING id`, [`CH-${tag}`, zone.id])).rows[0].id;
  const retired = (await db.query(`INSERT INTO trucks (plate_number, zone_id, status) VALUES ($1,$2,'retired') RETURNING id`, [`CHR-${tag}`, zone.id])).rows[0].id;
  const months = charts.fleetMonths(today);
  await db.query(`INSERT INTO truck_fuel_records (truck_id, liters, cost, currency, record_date, created_by) VALUES ($1,10,40,'USD',$2::date,$3)`, [truck, today, gudId]);
  await db.query(`INSERT INTO truck_fuel_records (truck_id, liters, cost, currency, record_date, created_by) VALUES ($1,5,$2,'SLSH',$3::date,$4)`, [truck, 10 * rate, today, gudId]);
  await db.query(`INSERT INTO truck_fuel_records (truck_id, liters, cost, currency, record_date, created_by) VALUES ($1,5,99,'USD',$2::date,$3)`, [retired, today, gudId]);
  await db.query(`INSERT INTO truck_maintenance_records (truck_id, description, cost, currency, status, completed_at, created_by) VALUES ($1,'CH service',25,'USD','completed',$2::date + 1,$3)`, [truck, `${months[3]}-01`, gudId]);
  await db.query(`INSERT INTO truck_maintenance_records (truck_id, description, cost, currency, status, created_by) VALUES ($1,'CH scheduled',70,'USD','scheduled',$2)`, [truck, gudId]);

  // ===================== assertions (gudoomiye of the district) =====================
  const r = await get(gud, '?days=30');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.data;
  assert.equal(d.zone_id, zone.id);
  const day = (k) => d.money_by_day.find((x) => x.date === k);

  // 1. money received per day by method
  const expectedUsd = 10 + 4 + 3 + slshUsd + 6;
  const sumDays = d.money_by_day.reduce((s, x) => s + x.total_usd_eq, 0);
  assert.ok(close(sumDays, expectedUsd), `money by day ${sumDays} vs ${expectedUsd}`);
  assert.ok(close(day(yesterday).usd_eq.zaad, 4), 'one second before local midnight is yesterday');
  assert.equal(day(today).usd_eq.zaad, 0);
  assert.ok(close(day(today).usd_eq.edahab, 3), 'local midnight is today');
  assert.ok(close(day(today).usd_eq.cash, 10 + slshUsd + 6), 'cash incl. SLSH cash and the standalone-debt payment');
  assert.ok(close(day(today).slsh.cash, slshAmt));
  assert.ok(close(day(today).usd.cash, 16));

  // == the Transactions summary for the same period (same district scope)
  const tx = (await api('GET', `/payments/transactions/summary?date_from=${d.from}&date_to=${d.to}`, { token: gud })).data.filtered;
  assert.ok(close(tx.total_usd, d.payments_by_method.total_usd_eq), `tx ${tx.total_usd} vs charts ${d.payments_by_method.total_usd_eq}`);
  assert.equal(tx.count, d.payments_by_method.count);
  assert.equal(d.payments_by_method.count, 5);
  // 3. payments by method == Transactions buckets
  const m = d.payments_by_method;
  assert.ok(close(m.cash.usd_eq, (tx.by_method.cash || 0) + (tx.by_method.slsh || 0)));
  assert.ok(close(m.zaad.usd_eq, tx.by_method.zaad || 0));
  assert.ok(close(m.edahab.usd_eq, tx.by_method.edahab || 0));
  for (const b of ['cash', 'zaad', 'edahab']) {
    assert.ok(close(m[b].usd, tx.by_bucket.USD[b]), `USD ${b}`);
    assert.ok(close(m[b].slsh, tx.by_bucket.SLSH[b]), `SLSH ${b}`);
  }

  // 2. visits per day (status_at company day)
  const v = (k) => d.visits_by_day.find((x) => x.date === k);
  assert.deepEqual([v(today).serviced, v(today).missed], [3, 1]);
  assert.equal(v(today).completion_rate, 75);
  assert.deepEqual([v(yesterday).serviced, v(yesterday).missed], [1, 1]);
  assert.deepEqual(d.visits_totals, { serviced: 4, missed: 2, completion_rate: 66.7 });

  // 4. debts aging == the Debts page's own summary (register only)
  const ds = (await api('GET', '/debts/summary', { token: gud })).data;
  for (const cur of ['USD', 'SLSH']) {
    const a = d.debts_aging[cur];
    const total = charts.AGE_BUCKETS.reduce((s, b) => s + a[b].amount, 0);
    assert.ok(close(total, ds.outstanding[cur]), `${cur} aging ${total} vs debts summary ${ds.outstanding[cur]}`);
    assert.ok(close(a['61_90'].amount + a['90_plus'].amount, ds.over_60[cur]), `${cur} over 60`);
    assert.ok(close(a['90_plus'].amount, ds.over_90[cur]), `${cur} over 90`);
  }
  assert.ok(close(d.debts_aging.USD['31_60'].amount, 7));
  assert.ok(close(d.debts_aging.USD['61_90'].amount, 9));
  assert.ok(close(d.debts_aging.SLSH['90_plus'].amount, 30000));
  // 0-30 USD: the 20 standalone + auto debts of the debt-marked (2) and the reversed (5) invoices
  assert.ok(close(d.debts_aging.USD['0_30'].amount, 27), `0-30 USD ${d.debts_aging.USD['0_30'].amount}`);

  // 5. top collectors (Reports collector performance, merged per collector)
  assert.equal(d.top_collectors.length, 2);
  assert.deepEqual(d.top_collectors.map((c) => [c.employee_id, c.serviced, c.assigned, c.completion_rate]), [[emp1, 3, 5, 60], [emp2, 1, 2, 50]]);

  // 6. districts: the gudoomiye sees only the own district
  assert.equal(d.districts.length, 1);
  assert.equal(d.districts[0].zone_id, zone.id);
  assert.ok(close(d.districts[0].received_usd_eq, expectedUsd));
  assert.equal(d.districts[0].serviced, 4);
  assert.equal(d.districts[0].missed, 2);

  // 7. top owing Sub Zones (open invoice balances, USD-eq)
  assert.deepEqual(d.top_subzones.map((s) => [s.route_id, s.usd_eq, s.invoices]), [[r2, 50, 1], [r1, 5, 1]]);
  assert.equal(d.top_subzones[0].name, 'CH Sub Two');

  // 8. fleet cost per month (Fleet overview month rule)
  const f = (k) => d.fleet_by_month.find((x) => x.month === k);
  assert.ok(close(f(months[5]).fuel_usd, 50), `fuel ${f(months[5]).fuel_usd}`);
  assert.ok(close(f(months[3]).maintenance_usd, 25));
  assert.ok(close(d.fleet_by_month.reduce((s, x) => s + x.maintenance_usd, 0), 25), 'scheduled maintenance not counted');

  // ===================== company-wide (admin) =====================
  const ad = (await get(w.tokens.admin, '?days=90')).data;
  assert.equal(ad.zone_id, null);
  const az = ad.districts.find((x) => x.zone_id === zone.id);
  assert.ok(az, 'admin sees every district');
  assert.ok(ad.districts.length >= 3);
  assert.ok(close(az.received_usd_eq, expectedUsd));
  assert.equal(az.serviced, 4);
  const atx = (await api('GET', `/payments/transactions/summary?date_from=${ad.from}&date_to=${ad.to}`, { token: w.tokens.admin })).data.filtered;
  assert.ok(close(atx.total_usd, ad.payments_by_method.total_usd_eq, 0.05), `admin tx ${atx.total_usd} vs charts ${ad.payments_by_method.total_usd_eq}`);
  assert.ok(close(ad.money_by_day.reduce((s, x) => s + x.total_usd_eq, 0), ad.payments_by_method.total_usd_eq, 0.05));
  assert.ok(close(ad.districts.reduce((s, x) => s + x.received_usd_eq, 0), ad.payments_by_method.total_usd_eq, 0.05), 'district money adds up to the total');
  assert.equal(ad.districts.reduce((s, x) => s + x.serviced, 0), ad.visits_totals.serviced, 'district serviced adds up to the total');

  // Other district's scope never sees this fixture.
  const other = (await get(w.tokens.gudoomiye, '?days=90')).data;
  assert.ok(other.districts.every((x) => x.zone_id === w.zoneA.id));
  assert.ok(!other.top_collectors.some((c) => c.employee_id === emp1));
  assert.ok(!other.top_subzones.some((s) => s.route_id === r1 || s.route_id === r2));
});
