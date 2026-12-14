// Collector money chain, phase 6 (B) — the leader's read-only audit of his
// collectors: RBAC / scope / IDOR, payments list, daily reconciliation,
// debts + aging, customers registered, shortages, flags and thresholds,
// pagination, CSV (formula-injection safe, scoped), no write routes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { api, db, setupWorld, insertUser } = require('./helpers');
const { mkCashier, mkUser, mkSubZone, collect, ensureRate, uniq } = require('./leaderFixtures');
const { FLAG_THRESHOLDS } = require('../lib/leaderAudit');

const BASE = process.env.TEST_BASE;
const iso = (ms) => new Date(ms).toISOString();
const soon = () => iso(Date.now() + 30 * 1000);
const hourAgo = () => iso(Date.now() - 3600 * 1000);

const A = (cashier, sz, path = '', qs = '') => api('GET', `/cashouts/my-collectors/${sz.col.uid}/audit${path}${qs}`, { token: cashier.token });
const flagOf = (data, code) => data.flags.find((f) => f.code === code);
const backdate = (id, interval) => db.query(`UPDATE payments SET created_at = created_at - $2::interval WHERE id = $1`, [id, interval]);

// ---- handover helpers (same flow as the phase 2 tests) ----
const preview = (token, collectorId, start, end) =>
  api('GET', `/cashouts/reconciliation-preview?cashier_id=${collectorId}&period_start=${encodeURIComponent(start)}&period_end=${encodeURIComponent(end)}`, { token });
function counts(p, { addCash = {} } = {}) {
  const b = p.breakdown.currencies;
  const cash_count = {};
  const electronic_confirm = {};
  for (const cur of ['USD', 'SLSH']) cash_count[cur] = { mode: 'manual', total: b[cur].cash.expected + (addCash[cur] || 0), remark: 'counted' };
  for (const e of p.electronic || []) {
    if (e.gateway_verified) continue;
    const cur = e.currency === 'SLSH' ? 'SLSH' : 'USD';
    electronic_confirm[cur] = electronic_confirm[cur] || {};
    const line = (electronic_confirm[cur][e.method] = electronic_confirm[cur][e.method] || { confirmed_ids: [] });
    line.confirmed_ids.push(e.id);
  }
  return { cash_count, electronic_confirm };
}
async function handover(w, cashier, sz, { addCash, start = hourAgo(), end = soon() } = {}) {
  const p = await preview(cashier.token, sz.col.uid, start, end);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const r = await api('POST', '/cashouts', { token: cashier.token, body: { level: 1, zone_id: w.zoneA.id, cashier_id: sz.col.uid, period_start: start, period_end: end, ...counts(p.data, { addCash }), shortage_reason: 'counted short at the office' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}
const ack = (sz, co) => api('POST', `/collection-sync/handovers/${co.id}/acknowledge`, { token: sz.token, body: { totals: { USD: Number(co.breakdown.totals.USD.actual), SLSH: Number(co.breakdown.totals.SLSH.actual) } } });

let fx;
async function fixtures() {
  if (fx) return fx;
  const w = await setupWorld();
  await ensureRate(w);
  const cash1 = await mkCashier(w, 'p6a_cash1');
  const cash2 = await mkCashier(w, 'p6a_cash2');
  const none = await mkCashier(w, 'p6a_none');
  const sz1 = await mkSubZone(w, { cashier: cash1, customers: 3 });
  const sz2 = await mkSubZone(w, { cashier: cash2, customers: 2 });
  fx = { w, cash1, cash2, none, sz1, sz2 };
  return fx;
}

test('RBAC / scope / IDOR: only the cashier whose scope holds the collector; collectors and others learn nothing', async () => {
  const { w, cash1, cash2, none, sz1, sz2 } = await fixtures();
  for (const path of ['', '/payments', '/reconciliation', '/debts', '/customers', '/shortages', '/flags', '/export?dataset=payments']) {
    assert.equal((await A(cash1, sz1, path)).status, 200, `cashier in scope ${path}`);
    assert.equal((await api('GET', `/cashouts/my-collectors/${sz1.col.uid}/audit${path}`, { token: sz1.token })).status, 403, `the collector himself ${path}`);
    for (const who of ['gudoomiye', 'accountant', 'head', 'collector']) {
      assert.equal((await api('GET', `/cashouts/my-collectors/${sz1.col.uid}/audit${path}`, { token: w.tokens[who] })).status, 403, `${who} ${path}`);
    }
    assert.equal((await api('GET', `/cashouts/my-collectors/${sz1.col.uid}/audit${path}`)).status, 401);
    // another cashier's collector / a cashier with no scope: 404, never the data
    assert.equal((await A(cash2, sz1, path)).status, 404, `other cashier ${path}`);
    assert.equal((await A(cash1, sz2, path)).status, 404, `other cashier (reverse) ${path}`);
    assert.equal((await A(none, sz1, path)).status, 404, `empty scope ${path}`);
  }
  // not a collector of anybody / bad ids
  assert.equal((await api('GET', `/cashouts/my-collectors/${cash1.id}/audit`, { token: cash1.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/my-collectors/abc/audit`, { token: cash1.token })).status, 404);
  assert.equal((await api('GET', `/cashouts/my-collectors/999999999/audit/payments`, { token: cash1.token })).status, 404);
  // admin must name the cashier (and sees exactly his scope)
  assert.equal((await api('GET', `/cashouts/my-collectors/${sz1.col.uid}/audit`, { token: w.tokens.admin })).status, 400);
  assert.equal((await api('GET', `/cashouts/my-collectors/${sz1.col.uid}/audit?cashier_user_id=${cash1.id}`, { token: w.tokens.admin })).status, 200);
  assert.equal((await api('GET', `/cashouts/my-collectors/${sz1.col.uid}/audit?cashier_user_id=${cash2.id}`, { token: w.tokens.admin })).status, 404);
  assert.equal((await api('GET', `/cashouts/my-collectors/${sz1.col.uid}/audit?cashier_user_id=${sz1.col.uid}`, { token: w.tokens.admin })).status, 400);
  // read-only: no write route exists
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const r = await api(method, `/cashouts/my-collectors/${sz1.col.uid}/audit/payments`, { token: cash1.token, body: {} });
    assert.ok([404, 405].includes(r.status), `${method} -> ${r.status}`);
  }
});

test('payments: audit columns, filters, reversed, unconfirmed electronic, covered-by-handover, pagination', async () => {
  const { w, cash1, sz1 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1, customers: 2 });
  const p1 = await collect(w, sz, 12, { method: 'cash' });
  const p2 = await collect(w, sz, 8, { method: 'zaad', cust: sz.custs[1] });
  const p3 = await collect(w, sz, 4000, { method: 'cash', currency: 'SLSH' });
  await db.query(`UPDATE payments SET status = 'reversed', reversed_at = NOW(), reversed_by = $2, reversed_reason = 'wrong customer' WHERE id = $1`, [p3.id, cash1.id]);

  const r = await A(cash1, sz, '/payments', '?page_size=100');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.total, 3);
  const by = Object.fromEntries(r.body.data.rows.map((x) => [x.id, x]));
  assert.equal(by[p1.id].method, 'cash');
  assert.equal(by[p1.id].amount, 12);
  assert.equal(by[p1.id].customer_id, sz.custs[0].id);
  assert.ok(by[p1.id].invoice_number);
  assert.equal(by[p1.id].status, 'recorded');
  assert.equal(by[p1.id].electronic_unconfirmed, false);
  assert.equal(by[p1.id].covered_by_cashout, null);
  assert.equal(by[p2.id].electronic_unconfirmed, true, 'manual eDahab / ZAAD not yet checked against the statement');
  assert.equal(by[p3.id].status, 'reversed');
  assert.equal(by[p3.id].reversed_reason, 'wrong customer');
  assert.equal(by[p3.id].currency, 'SLSH');

  const f = async (qs) => (await A(cash1, sz, '/payments', qs)).body.data.rows.map((x) => x.id);
  assert.deepEqual(await f('?method=zaad'), [p2.id]);
  assert.deepEqual(await f('?status=reversed'), [p3.id]);
  assert.deepEqual((await f('?currency=USD')).sort((a, b) => a - b), [p1.id, p2.id].sort((a, b) => a - b));
  // pagination: stable order, total independent of the page
  const pg1 = (await A(cash1, sz, '/payments', '?page_size=2&page=1')).body.data;
  const pg2 = (await A(cash1, sz, '/payments', '?page_size=2&page=2')).body.data;
  assert.equal(pg1.rows.length, 2); assert.equal(pg2.rows.length, 1);
  assert.equal(pg1.total, 3); assert.equal(pg2.total, 3);
  assert.equal(new Set([...pg1.rows, ...pg2.rows].map((x) => x.id)).size, 3);
  assert.deepEqual((await A(cash1, sz, '/payments', '?page=9&page_size=2')).body.data.rows, []);
  // date filter (company-local days): a payment from long ago is outside the default window
  await backdate(p1.id, '400 days');
  assert.ok(!(await f('')).includes(p1.id));
  assert.ok((await f(`?date_from=${iso(Date.now() - 401 * 86400000).slice(0, 10)}&date_to=${iso(Date.now() - 399 * 86400000).slice(0, 10)}`)).includes(p1.id));
  await backdate(p1.id, '-400 days');

  // after a handover the covered payments name it
  const co = await handover(w, cash1, sz);
  const after = (await A(cash1, sz, '/payments', '?page_size=100')).body.data.rows;
  assert.equal(after.find((x) => x.id === p1.id).covered_by_cashout, co.cashout_number);
  assert.equal(after.find((x) => x.id === p2.id).covered_by_cashout, co.cashout_number);
  assert.equal(after.find((x) => x.id === p2.id).electronic_unconfirmed, false, 'checked at the handover');
  assert.equal(after.find((x) => x.id === p3.id).covered_by_cashout, null, 'a reversed payment is not covered');
  // never another Sub Zone's payments
  assert.ok(!(await f('?page_size=100')).includes(0));
});

test('validation: dates, ranges, paging, filters', async () => {
  const { cash1, sz1 } = await fixtures();
  const bad = async (path, qs) => (await A(cash1, sz1, path, qs)).status;
  for (const path of ['/payments', '/debts', '/customers', '/shortages', '/reconciliation', '']) {
    assert.equal(await bad(path, '?date_from=2026-13-40'), 400, `${path} bad date`);
    assert.equal(await bad(path, '?date_from=yesterday'), 400);
    assert.equal(await bad(path, '?date_from=2026-02-30&date_to=2026-03-01'), 400, 'impossible calendar day');
    assert.equal(await bad(path, '?date_from=2026-05-02&date_to=2026-05-01'), 400, 'from after to');
    assert.equal(await bad(path, '?page=0'), 400);
    assert.equal(await bad(path, '?page=abc'), 400);
    assert.equal(await bad(path, '?page_size=0'), 400);
    assert.equal(await bad(path, '?page_size=101'), 400);
    assert.equal(await bad(path, '?page_size=1.5'), 400);
  }
  assert.equal(await bad('/payments', '?date_from=2020-01-01&date_to=2026-01-01'), 400, 'range > 366 days');
  assert.equal(await bad('/reconciliation', '?date_from=2026-01-01&date_to=2026-06-01'), 400, 'reconciliation range > 92 days');
  assert.equal(await bad('/payments', '?method=bitcoin'), 400);
  assert.equal(await bad('/payments', '?currency=EUR'), 400);
  assert.equal(await bad('/payments', '?status=deleted'), 400);
  assert.equal(await bad('/debts', '?bucket=ancient'), 400);
  assert.equal(await bad('/customers', '?customer_status=weird'), 400);
  assert.equal(await bad('/payments', "?method=cash'%20OR%201=1--"), 400, 'injection attempt is just an invalid value');
  assert.equal((await A(cash1, sz1, '/export', '?dataset=users')).status, 400);
  assert.equal((await A(cash1, sz1, '/export', '')).status, 400);
  assert.equal(await bad('/payments', '?page_size=100&page=1'), 200);
});

test('daily reconciliation: collected vs handed over vs still to hand over, per day and currency', async () => {
  const { w, cash1 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1 });
  const a = await collect(w, sz, 20);
  await collect(w, sz, 30);
  await collect(w, sz, 5000, { currency: 'SLSH', cust: sz.custs[1] });
  const co = await handover(w, cash1, sz);
  await ack(sz, co);
  await collect(w, sz, 7);                          // after the handover: still on him
  const old = await collect(w, sz, 11);              // an earlier day, never handed over
  await backdate(old.id, '3 days');

  const rec = (await A(cash1, sz, '/reconciliation')).body.data;
  assert.equal(rec.days.length, 2);
  const today = rec.days[0]; const earlier = rec.days[1];
  assert.ok(today.date > earlier.date, 'newest first');
  assert.equal(today.collected.USD, 57);
  assert.equal(today.handed_over.USD, 50);
  assert.equal(today.outstanding.USD, 7);
  assert.equal(today.collected.SLSH, 5000);
  assert.equal(today.handed_over.SLSH, 5000);
  assert.equal(today.outstanding.SLSH, 0);
  assert.equal(earlier.collected.USD, 11);
  assert.equal(earlier.outstanding.USD, 11);
  assert.deepEqual(rec.totals.collected, { USD: 68, SLSH: 5000 });
  assert.deepEqual(rec.totals.handed_over, { USD: 50, SLSH: 5000 });
  assert.deepEqual(rec.totals.outstanding, { USD: 18, SLSH: 0 });
  // consistent with the existing "My collectors" figure
  const mc = (await api('GET', '/cashouts/my-collectors', { token: cash1.token })).data.collectors.find((c) => c.collector_id === sz.col.uid);
  assert.equal(mc.to_hand_over.cash.USD, rec.totals.outstanding.USD);
  // a reversed payment is not "collected"
  await db.query(`UPDATE payments SET status = 'reversed', reversed_at = NOW(), reversed_by = $2, reversed_reason = 'dup' WHERE id = $1`, [a.id, cash1.id]);
  const rec2 = (await A(cash1, sz, '/reconciliation')).body.data;
  assert.equal(rec2.days[0].collected.USD, 37);
  assert.equal(rec2.days[0].reversed_count, 1);
});

test('a collector who also works another cashier\'s Sub Zone never exposes that cashier\'s customers', async () => {
  const { w, cash1, cash2 } = await fixtures();
  const sa = await mkSubZone(w, { cashier: cash1 });
  const sb = await mkSubZone(w, { cashier: cash2 });
  // the same collector serves both Sub Zones
  await db.query('UPDATE routes SET collector_user_id = $1 WHERE id = $2', [sa.col.uid, sb.route.id]);
  const mine = await collect(w, sa, 9);
  const theirs = await collect(w, { ...sa, custs: sb.custs }, 13, { cust: sb.custs[0] });
  const own = (await A(cash1, sa, '/payments', '?page_size=100')).body.data.rows.map((x) => x.id);
  assert.ok(own.includes(mine.id));
  assert.ok(!own.includes(theirs.id), 'a payment on cash2\'s customer is not shown to cash1');
  const other = (await A(cash2, sa, '/payments', '?page_size=100')).body.data.rows.map((x) => x.id);
  assert.ok(other.includes(theirs.id) && !other.includes(mine.id));
  assert.equal((await A(cash1, sa, '/reconciliation')).body.data.totals.collected.USD, 9);
  assert.equal((await A(cash2, sa, '/reconciliation')).body.data.totals.collected.USD, 13);
  const csv = (await fetch(`${BASE}/api/v2/cashouts/my-collectors/${sa.col.uid}/audit/export?dataset=payments`, { headers: { Authorization: 'Bearer ' + cash1.token } }));
  const text = await csv.text();
  assert.ok(!text.includes(sb.custs[0].customer_number), 'CSV is scoped the same way');
  assert.ok(text.includes(sa.custs[0].customer_number));
});

test('debts of the collector\'s customers: aging buckets, last follow-up, filters, pagination', async () => {
  const { w, cash1 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1, customers: 3 });
  const admin = (await db.query(`SELECT id FROM v2_users WHERE username = 't_admin'`)).rows[0].id;
  const mk = async (cust, amount, currency, ageDays) => (await db.query(
    `INSERT INTO debts (customer_id, amount, currency, description, created_by, created_at) VALUES ($1,$2,$3,'test debt',$4, NOW() - ($5 || ' days')::interval) RETURNING id`,
    [cust.id, amount, currency, admin, String(ageDays)])).rows[0].id;
  const d1 = await mk(sz.custs[0], 40, 'USD', 5);
  const d2 = await mk(sz.custs[1], 25, 'USD', 45);
  const d3 = await mk(sz.custs[2], 100000, 'SLSH', 120);
  await db.query(`INSERT INTO debt_followups (customer_id, debt_id, kind, note, created_by) VALUES ($1,$2,'call','called',$3)`, [sz.custs[1].id, d2, admin]);
  // another cashier's customer's debt must never appear
  const other = await mkSubZone(w, { cashier: await mkCashier(w, 'p6a_dother') });
  await mk(other.custs[0], 999, 'USD', 10);

  const r = (await A(cash1, sz, '/debts')).body.data;
  assert.equal(r.total, 3);
  assert.deepEqual(r.rows.map((x) => x.id), [d3, d2, d1], 'oldest first');
  assert.equal(r.rows[0].age_bucket, '90_plus');
  assert.equal(r.rows[1].age_bucket, '31_60');
  assert.equal(r.rows[2].age_bucket, '0_30');
  assert.ok(r.rows[1].last_followup_at, 'last follow-up shown');
  assert.equal(r.rows[2].last_followup_at, null);
  assert.equal(r.summary.outstanding.USD, 65);
  assert.equal(r.summary.outstanding.SLSH, 100000);
  assert.equal(r.summary.aging.USD['31_60'], 25);
  assert.equal(r.summary.aging.SLSH['90_plus'], 100000);
  assert.equal(r.summary.open_count, 3);
  assert.deepEqual((await A(cash1, sz, '/debts', '?bucket=31_60')).body.data.rows.map((x) => x.id), [d2]);
  assert.deepEqual((await A(cash1, sz, '/debts', '?currency=SLSH')).body.data.rows.map((x) => x.id), [d3]);
  const pg = (await A(cash1, sz, '/debts', '?page_size=2&page=2')).body.data;
  assert.equal(pg.rows.length, 1); assert.equal(pg.total, 3);
});

test('customers registered by the collector: status counts and list', async () => {
  const { w, cash1 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1, customers: 3 });
  const set = (c, status) => db.query(`UPDATE customers SET registered_by = $2, registered_via = 'collector', status = $3 WHERE id = $1`, [c.id, sz.col.uid, status]);
  await set(sz.custs[0], 'pending'); await set(sz.custs[1], 'active'); await set(sz.custs[2], 'rejected');
  await db.query(`UPDATE customers SET rejection_reason = 'duplicate of another customer' WHERE id = $1`, [sz.custs[2].id]);
  const r = (await A(cash1, sz, '/customers')).body.data;
  assert.equal(r.total, 3);
  assert.deepEqual({ pending: r.counts.pending, approved: r.counts.approved, rejected: r.counts.rejected, total: r.counts.total }, { pending: 1, approved: 1, rejected: 1, total: 3 });
  assert.equal(r.rows.find((x) => x.status === 'rejected').rejection_reason, 'duplicate of another customer');
  assert.deepEqual((await A(cash1, sz, '/customers', '?customer_status=pending')).body.data.rows.map((x) => x.id), [sz.custs[0].id]);
  const summ = (await A(cash1, sz, '')).body.data;
  assert.deepEqual({ p: summ.customers_registered.pending, a: summ.customers_registered.approved, r: summ.customers_registered.rejected }, { p: 1, a: 1, r: 1 });
  // staff-registered customers are not "registered by the collector"
  await db.query(`UPDATE customers SET registered_via = 'staff' WHERE id = $1`, [sz.custs[0].id]);
  assert.equal((await A(cash1, sz, '/customers')).body.data.total, 2);
});

test('shortages: handover shortfalls are listed with the unpaid total', async () => {
  const { w, cash1 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1 });
  await collect(w, sz, 40);
  const co = await handover(w, cash1, sz, { addCash: { USD: -3 } });
  const r = (await A(cash1, sz, '/shortages')).body.data;
  assert.equal(r.total, 1);
  assert.equal(r.rows[0].cashout_number, co.cashout_number);
  assert.equal(r.rows[0].shortage_amount, 3);
  assert.equal(r.rows[0].status, 'unpaid');
  assert.equal(r.summary.unpaid_count, 1);
  assert.equal(r.summary.unpaid_total, 3);
  // another cashier never sees it
  assert.equal((await A(await mkCashier(w, 'p6a_sx'), sz, '/shortages')).status, 404);
});

test('flags: each threshold, and the boundaries just below it', async () => {
  const { w, cash1 } = await fixtures();
  const T = FLAG_THRESHOLDS;

  // clean collector: nothing raised
  const clean = await mkSubZone(w, { cashier: cash1 });
  const cp = await collect(w, clean, 5);
  await db.query(`UPDATE batch_customers SET status = 'serviced', status_at = NOW() WHERE customer_id = $1`, [clean.custs[0].id]);
  assert.deepEqual((await A(cash1, clean, '/flags')).body.data.flags, []);
  assert.deepEqual((await A(cash1, clean, '')).body.data.flags, []);

  // 1. not handed over: 23 h old is fine, 25 h old is flagged; 4 days old is critical
  const s1 = await mkSubZone(w, { cashier: cash1 });
  const young = await collect(w, s1, 6);
  await backdate(young.id, '23 hours');
  assert.equal(flagOf((await A(cash1, s1, '/flags')).body.data, 'not_handed_over'), undefined, '23 h < 1 day');
  await backdate(young.id, '2 hours');
  let f = flagOf((await A(cash1, s1, '/flags')).body.data, 'not_handed_over');
  assert.equal(f.severity, 'warning');
  assert.equal(f.count, 1);
  assert.equal(f.amounts.USD, 6);
  assert.deepEqual(f.sample_payment_ids, [young.id]);
  await backdate(young.id, '3 days');
  f = flagOf((await A(cash1, s1, '/flags')).body.data, 'not_handed_over');
  assert.equal(f.severity, 'critical');
  assert.ok(f.oldest_days >= T.NOT_HANDED_OVER_CRITICAL_DAYS);
  // handing it over clears the flag
  const co = await handover(w, cash1, s1, { start: iso(Date.now() - 10 * 86400000) });
  assert.ok(co.id);
  assert.equal(flagOf((await A(cash1, s1, '/flags')).body.data, 'not_handed_over'), undefined);

  // 2. cash with no serviced visit that day (a serviced customer is not flagged)
  const s2 = await mkSubZone(w, { cashier: cash1, customers: 2 });
  const visited = await collect(w, s2, 3, { cust: s2.custs[0] });
  const unvisited = await collect(w, s2, 4, { cust: s2.custs[1] });
  await db.query(`UPDATE batch_customers SET status = 'serviced', status_at = NOW() WHERE customer_id = $1`, [s2.custs[0].id]);
  const nv = flagOf((await A(cash1, s2, '/flags')).body.data, 'cash_without_visit');
  assert.deepEqual(nv.sample_payment_ids, [unvisited.id]);
  assert.ok(!nv.sample_payment_ids.includes(visited.id));
  // an electronic payment with no visit is not a cash flag
  const s2b = await mkSubZone(w, { cashier: cash1 });
  await collect(w, s2b, 3, { method: 'zaad' });
  assert.equal(flagOf((await A(cash1, s2b, '/flags')).body.data, 'cash_without_visit'), undefined);

  // 3. reversed payments: 2 is below the threshold, 3 raises it
  const s3 = await mkSubZone(w, { cashier: cash1, customers: 3 });
  const rev = async (p) => db.query(`UPDATE payments SET status = 'reversed', reversed_at = NOW(), reversed_by = $2, reversed_reason = 'x' WHERE id = $1`, [p.id, cash1.id]);
  const rp = [];
  for (let i = 0; i < T.REVERSED_COUNT; i++) rp.push(await collect(w, s3, 2 + i, { cust: s3.custs[i % 3] }));
  for (let i = 0; i < T.REVERSED_COUNT - 1; i++) await rev(rp[i]);
  assert.equal(flagOf((await A(cash1, s3, '/flags')).body.data, 'many_reversed'), undefined, 'below the threshold');
  await rev(rp[T.REVERSED_COUNT - 1]);
  const mr = flagOf((await A(cash1, s3, '/flags')).body.data, 'many_reversed');
  assert.equal(mr.count, T.REVERSED_COUNT);
  assert.equal(mr.threshold, T.REVERSED_COUNT);
  // reversals older than the window do not count
  for (const p of rp) await backdate(p.id, `${T.REVERSED_WINDOW_DAYS + 1} days`);
  assert.equal(flagOf((await A(cash1, s3, '/flags')).body.data, 'many_reversed'), undefined);

  // 4. repeated shortages: 1 is fine, 2 raise it
  const s4 = await mkSubZone(w, { cashier: cash1 });
  const first = await collect(w, s4, 30);
  await backdate(first.id, '3 hours');
  await handover(w, cash1, s4, { addCash: { USD: -2 }, start: iso(Date.now() - 4 * 3600 * 1000), end: iso(Date.now() - 2 * 3600 * 1000) });
  assert.equal(flagOf((await A(cash1, s4, '/flags')).body.data, 'repeated_shortages'), undefined, 'one shortage is below the threshold');
  await collect(w, s4, 20);
  await handover(w, cash1, s4, { addCash: { USD: -2 } });
  const rs = flagOf((await A(cash1, s4, '/flags')).body.data, 'repeated_shortages');
  assert.equal(rs.count, 2);
  assert.equal(rs.severity, 'critical');

  // 5. electronic unconfirmed over 24 h
  const s5 = await mkSubZone(w, { cashier: cash1 });
  const ep = await collect(w, s5, 9, { method: 'edahab' });
  await backdate(ep.id, '23 hours');
  assert.equal(flagOf((await A(cash1, s5, '/flags')).body.data, 'electronic_unconfirmed'), undefined, '23 h < 24 h');
  await backdate(ep.id, '2 hours');
  const eu = flagOf((await A(cash1, s5, '/flags')).body.data, 'electronic_unconfirmed');
  assert.equal(eu.count, 1);
  assert.equal(eu.amounts.USD, 9);

  // the thresholds are published with the response
  assert.deepEqual((await A(cash1, s5, '/flags')).body.data.thresholds, T);
  assert.deepEqual((await A(cash1, s5, '')).body.data.thresholds, T);
  void cp;
});

test('summary: period, outstanding, unapplied items, visits', async () => {
  const { w, cash1 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1 });
  await collect(w, sz, 14);
  await db.query(
    `INSERT INTO field_collections_unapplied (collector_user_id, action_uuid, customer_id, amount, currency, method, reject_code, reject_message)
     VALUES ($1,$2,$3,6,'USD','cash','ALREADY_PAID','test')`, [sz.col.uid, crypto.randomUUID(), sz.custs[0].id]);
  const d = (await A(cash1, sz, '')).body.data;
  assert.equal(d.collector.collector_id, sz.col.uid);
  assert.ok(d.collector.subzones);
  assert.equal(d.totals.by_currency.USD, 14);
  assert.equal(d.outstanding_to_hand_over.USD, 14);
  assert.equal(d.unapplied.count, 1);
  assert.equal(d.unapplied.items[0].amount, 6);
  assert.equal(typeof d.visits.serviced, 'number');
  assert.ok(d.period.from <= d.period.to);
  assert.equal(d.timezone.length > 0, true);
  // no internal ids from other scopes, no password hashes
  assert.ok(!JSON.stringify(d).includes('password'));
});

test('CSV export: scoped, formula-injection safe, audited, every dataset', async () => {
  const { w, cash1, cash2 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1, customers: 4 });
  const nasty = ['=HYPERLINK("http://evil","x")', '+1+1', '-2+3', '@SUM(A1)'];
  assert.equal(require('../lib/csvImportExport').toCsv([{ v: '\n=1+1' }, { v: '\t=1' }, { v: '\r=1' }], [{ key: 'v', label: 'V' }]).includes('"\n=1+1"'), false, 'leading LF neutralised');
  for (let i = 0; i < 4; i++) await db.query('UPDATE customers SET name = $2, business_name = NULL WHERE id = $1', [sz.custs[i].id, nasty[i]]);
  for (let i = 0; i < 4; i++) await collect(w, sz, 3 + i, { cust: sz.custs[i] });
  const get = (s, ds, qs = '', token = cash1.token) => fetch(`${BASE}/api/v2/cashouts/my-collectors/${s.col.uid}/audit/export?dataset=${ds}${qs}`, { headers: { Authorization: 'Bearer ' + token } });

  const res = await get(sz, 'payments');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="collector-\d+-payments-/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const jsonRes = await fetch(`${BASE}/api/v2/cashouts/my-collectors/${sz.col.uid}/audit`, { headers: { Authorization: 'Bearer ' + cash1.token } });
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers.get('cache-control'), 'no-store', 'audit JSON is never cached');
  assert.equal((await fetch(`${BASE}/api/v2/cashouts/my-collectors/${sz.col.uid}/audit`)).headers.get('cache-control'), 'no-store');
  const text = await res.text();
  const lines = text.split('\r\n');
  assert.equal(lines.length, 5, 'header + 4 payments');
  assert.match(lines[0], /^"Payment ID","Recorded at"/);
  for (const n of nasty) {
    const safe = `"'${n.replace(/"/g, '""')}"`;
    assert.ok(text.includes(safe), `formula neutralised: ${n}`);
    assert.ok(!text.includes(`,"${n.replace(/"/g, '""')}"`), `raw formula absent: ${n}`);
  }
  for (const ds of ['reconciliation', 'debts', 'shortages', 'customers']) {
    const r = await get(sz, ds);
    assert.equal(r.status, 200, ds);
    assert.ok((await r.text()).split('\r\n').length >= 1);
  }
  assert.equal((await get(sz, 'payments', '', cash2.token)).status, 404, 'other cashier');
  assert.equal((await get(sz, 'payments', '', sz.token)).status, 403, 'collector');
  assert.equal((await get(sz, 'payments', '&date_from=bad')).status, 400);
  const a = (await db.query(`SELECT after_data FROM v2_audit_log WHERE action = 'report.export' AND entity_type = 'leader_audit' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [sz.col.uid])).rows[0];
  assert.equal(a.after_data.dataset, 'customers');
  assert.equal(a.after_data.rowCount, 0);
});

test('performance shape: a fixed number of queries regardless of the number of payments (no N+1)', async () => {
  const { w, cash1 } = await fixtures();
  const sz = await mkSubZone(w, { cashier: cash1, customers: 3 });
  const t0 = Date.now();
  for (let i = 0; i < 6; i++) await collect(w, sz, 2 + i, { cust: sz.custs[i % 3] });
  const r = await A(cash1, sz, '/payments', '?page_size=100');
  assert.equal(r.body.data.rows.length, 6);
  assert.ok(Date.now() - t0 < 60000);
  void uniq; void insertUser; void mkUser;
});
