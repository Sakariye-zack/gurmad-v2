// Risk fix 5 — zone scoping fails CLOSED everywhere (lib/zoneScope.js).
// A zone-scoped role (gudoomiye, zone_accountant, and cashier where a file
// scopes cashiers) whose zone is missing or does not resolve sees no rows
// and is refused on single-record reads and writes. Scoped users WITH a
// zone and company-wide roles behave exactly as before.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor, confirmDual } = require('./helpers');
const zs = require('../lib/zoneScope');

const iso = (ms) => new Date(ms).toISOString();

let fx;
async function fixture() {
  if (fx) return fx;
  const w = await setupWorld();
  // A zone-A cashier with one cash payment, cashed out by Head of Cashiers.
  const cashierId = await insertUser('t_zs_cashier', 'cashier', w.zoneA.name);
  const cashier = await tokenFor('t_zs_cashier');
  const start = iso(Date.now() - 60 * 1000);
  const inv = await createInvoice(cashier, w.custA, 9);
  const pay = await api('POST', '/payments', { token: cashier, body: { invoice_id: inv.id, amount: 4, currency: 'USD', method: 'cash' } });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  const co = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: cashierId, period_start: start, period_end: iso(Date.now() + 30000), cash_count: { USD: { mode: 'manual', total: 4, remark: 'counted' } } } });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const debt = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: w.custA.id, amount: 3, description: 'zs fixture' } });
  assert.equal(debt.status, 201, JSON.stringify(debt.body));

  await insertUser('t_zs_gud_nozone', 'gudoomiye', null);
  await insertUser('t_zs_acc_badzone', 'zone_accountant', 'Zone That Does Not Exist');
  await insertUser('t_zs_cashier_nozone', 'cashier', null);
  const zoneless = {
    gudoomiye: await tokenFor('t_zs_gud_nozone'),
    accountant: await tokenFor('t_zs_acc_badzone'),
  };
  fx = { w, inv, pay: pay.data, co: co.data, debt: debt.data, zoneless, cashierNoZone: await tokenFor('t_zs_cashier_nozone') };
  return fx;
}

const listLen = (r) => (Array.isArray(r.data) ? r.data.length : (r.data && Array.isArray(r.data.rows) ? r.data.rows.length : NaN));

test('zoneScope unit: all / zone / none', async () => {
  const w = await setupWorld();
  assert.deepEqual(await zs.resolveZoneScope({ role: 'admin', zone: null }), { mode: 'all', zoneId: null });
  assert.deepEqual(await zs.resolveZoneScope({ role: 'head_of_cashiers', zone: null }), { mode: 'all', zoneId: null }, 'company-wide role stays company-wide');
  assert.deepEqual(await zs.resolveZoneScope({ role: 'gudoomiye', zone: w.zoneA.name }), { mode: 'zone', zoneId: w.zoneA.id });
  assert.equal((await zs.resolveZoneScope({ role: 'gudoomiye', zone: null })).mode, 'none');
  assert.equal((await zs.resolveZoneScope({ role: 'zone_accountant', zone: '   ' })).mode, 'none');
  assert.equal((await zs.resolveZoneScope({ role: 'zone_accountant', zone: 'No Such Zone' })).mode, 'none');
  assert.equal((await zs.resolveZoneScope({ role: 'cashier', zone: null })).mode, 'all', 'cashier is not scoped by default');
  assert.equal((await zs.resolveZoneScope({ role: 'cashier', zone: null }, { scopedRoles: ['cashier'] })).mode, 'none');
  assert.equal(await zs.resolveScopedZoneId({ role: 'gudoomiye', zone: null }), zs.NO_ZONE);
  assert.equal(await zs.resolveScopedZoneId({ role: 'admin' }), null);
});

test('zoneless gudoomiye / zone accountant: invoices — empty list, 404 on detail', async () => {
  const f = await fixture();
  for (const [who, tok] of Object.entries(f.zoneless)) {
    const list = await api('GET', '/invoices?page_size=200', { token: tok });
    assert.equal(list.status, 200, who);
    assert.equal(listLen(list), 0, who);
    assert.equal((await api('GET', `/invoices/${f.inv.id}`, { token: tok })).status, 404, who); // P2-3: out of scope = 404
  }
  // invoice create (gudoomiye may create invoices in its zone today) is refused
  const cr = await api('POST', '/invoices', { token: f.zoneless.gudoomiye, body: { customer_id: f.w.custA.id, invoice_total: 5 } });
  assert.ok([403].includes(cr.status), `create refused, got ${cr.status}`);
});

test('zoneless gudoomiye / zone accountant: customers — empty list and summary, 403 on detail', async () => {
  const f = await fixture();
  for (const [who, tok] of Object.entries(f.zoneless)) {
    const list = await api('GET', '/customers?page_size=100', { token: tok });
    assert.equal(list.status, 200, who);
    assert.equal(listLen(list), 0, who);
    assert.equal((await api('GET', `/customers/${f.w.custA.id}`, { token: tok })).status, 403, who);
    const search = await api('GET', `/search?q=${encodeURIComponent('Test Customer')}`, { token: tok });
    assert.equal(search.data.customers.length, 0, who);
  }
});

test('zoneless scoped users: payments / billing and transactions — nothing visible, writes refused', async () => {
  const f = await fixture();
  for (const [who, tok] of Object.entries(f.zoneless)) {
    assert.equal((await api('GET', `/payments?invoice_id=${f.inv.id}`, { token: tok })).status, 403, who);
    const tx = await api('GET', '/payments/transactions?page_size=100', { token: tok });
    assert.equal(tx.status, 200, who);
    assert.equal(tx.body.meta.total, 0, who);
    const sum = await api('GET', '/payments/transactions/summary', { token: tok });
    assert.equal(sum.data.month.count, 0, who);
    assert.equal(sum.data.month.total_usd, 0, who);
  }
  // A cashier is zone-scoped for payments: without a zone they cannot record
  // a payment on any invoice (previously: on every invoice company-wide).
  const rec = await api('POST', '/payments', { token: f.cashierNoZone, body: { invoice_id: f.inv.id, amount: 1, currency: 'USD', method: 'cash' } });
  assert.equal(rec.status, 403, JSON.stringify(rec.body));
  const inv = await api('GET', '/invoices?page_size=50', { token: f.cashierNoZone });
  assert.equal(listLen(inv), 0, 'zoneless cashier sees no invoices');
});

test('zoneless scoped users: cashouts — empty list/summary/uncovered, 404 on detail and attachments', async () => {
  const f = await fixture();
  for (const [who, tok] of Object.entries(f.zoneless)) {
    const list = await api('GET', '/cashouts', { token: tok });
    assert.equal(list.status, 200, who);
    assert.equal(listLen(list), 0, who);
    const s = await api('GET', '/cashouts/summary', { token: tok });
    assert.equal(s.status, 200, who);
    assert.equal(s.data.pending, 0, who);
    assert.equal((await api('GET', '/cashouts/uncovered', { token: tok })).data.length, 0, who);
    assert.equal((await api('GET', `/cashouts/${f.co.id}`, { token: tok })).status, 404, who);
    assert.equal((await api('GET', `/cashouts/${f.co.id}/transactions`, { token: tok })).status, 404, who);
  }
  assert.equal((await api('PUT', `/cashouts/${f.co.id}/approve`, { token: f.zoneless.gudoomiye, body: {} })).status, 403);
});

test('zoneless scoped users: debts — empty list, summary zero, 403/404 on detail', async () => {
  const f = await fixture();
  for (const [who, tok] of Object.entries(f.zoneless)) {
    const list = await api('GET', '/debts?page_size=100', { token: tok });
    assert.equal(list.status, 200, who);
    assert.equal(listLen(list), 0, who);
    const d = await api('GET', `/debts/${f.debt.id}`, { token: tok });
    assert.ok([403, 404].includes(d.status), `${who} got ${d.status}`);
  }
});

test('zoneless scoped users: reports — zero revenue, empty payment / invoice / debt summaries', async () => {
  const f = await fixture();
  for (const [who, tok] of Object.entries(f.zoneless)) {
    const rev = await api('GET', '/reports/revenue?period=this_month', { token: tok });
    assert.equal(rev.status, 200, who);
    assert.equal(rev.data.collected, 0, who);
    assert.equal(rev.data.paymentCount, 0, who);
    for (const path of ['payments-summary', 'invoices-summary', 'debts-summary']) {
      const r = await api('GET', `/reports/${path}?period=this_month`, { token: tok });
      assert.equal(r.status, 200, `${who} ${path}`);
      const rows = Array.isArray(r.data) ? r.data : (r.data.rows || r.data.items || []);
      assert.equal(rows.length, 0, `${who} ${path}`);
    }
    const zp = await api('GET', '/reports/zone-performance?period=this_month', { token: tok });
    assert.equal(zp.data.length, 0, who);
    const dash = await api('GET', '/dashboard/summary?period=this_month', { token: tok });
    assert.equal(dash.status, 200, who);
    assert.equal(dash.data.zonePerformance.length, 0, who);
  }
});

test('scoped users WITH a zone and admin behave as before', async () => {
  const f = await fixture();
  const g = f.w.tokens.gudoomiye;
  const list = await api('GET', '/invoices?page_size=500', { token: g });
  assert.ok(list.data.some((i) => i.id === f.inv.id), 'own-zone invoice visible');
  assert.equal((await api('GET', `/invoices/${f.inv.id}`, { token: g })).status, 200);
  assert.equal((await api('GET', `/customers/${f.w.custB.id}`, { token: g })).status, 403, 'other zone still refused');
  assert.equal((await api('GET', `/cashouts/${f.co.id}`, { token: f.w.tokens.accountant })).status, 200);
  const rev = await api('GET', '/reports/revenue?period=this_month', { token: g });
  assert.ok(rev.data.collected > 0);
  const adminTx = await api('GET', '/payments/transactions?page_size=1', { token: f.w.tokens.admin });
  assert.ok(adminTx.body.meta.total > 0);
  // Company-wide head_of_cashiers keeps seeing every cashout.
  const head = await api('GET', '/cashouts', { token: f.w.tokens.head });
  assert.ok(head.data.some((c) => c.id === f.co.id));
  // sanity: the fixture data really exists in zone A
  assert.equal((await db.query('SELECT zone_id FROM customers WHERE id = $1', [f.w.custA.id])).rows[0].zone_id, f.w.zoneA.id);
});
