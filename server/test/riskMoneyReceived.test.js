// Risk fix 6 — ONE definition of "money received" (lib/moneyReceived.js).
// One fixture dataset in its own district — cash, manual ZAAD, eDahab, SLSH
// cash, debt-marked, reversed, a standalone-debt payment and a customer
// portal ZAAD payment — and the same figure everywhere:
//   Transactions summary == Reports collected == Dashboard collected
//   == cashout cash + electronic buckets + portal ZAAD (never in a cashout).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor, freeMagicPhone, PASSWORD } = require('./helpers');
const mr = require('../lib/moneyReceived');

const close = (a, b, eps = 0.0001) => Math.abs(Number(a) - Number(b)) <= eps;
const iso = (ms) => new Date(ms).toISOString();
const rnd = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

test('moneyReceived unit: classification and buckets', () => {
  assert.equal(mr.classifyPayment({ status: 'recorded', method: 'cash' }), 'received');
  assert.equal(mr.classifyPayment({ status: 'recorded', method: 'slsh' }), 'received');
  assert.equal(mr.classifyPayment({ status: 'reversed', method: 'zaad' }), 'reversed');
  assert.equal(mr.classifyPayment({ status: 'recorded', method: 'debt' }), 'debt_marked');
  assert.equal(mr.classifyPayment({ status: 'reversed', method: 'debt', converted_by_payment_id: 9 }), 'debt_marked', 'a converted debt-marked row stays in its own period');
  assert.equal(mr.classifyPayment({ status: 'recorded', method: 'debt', leftover_of_payment_id: 9 }), 'ignored', 'leftover re-record never double counts');
  assert.equal(mr.classifyPayment({ status: 'reversed', method: 'debt' }), 'reversed');
  assert.deepEqual(['cash', 'slsh', 'zaad', 'edahab', 'debt'].map(mr.bucketForMethod), ['cash', 'cash', 'zaad', 'edahab', null]);
  const f = mr.foldPaymentRows([
    { status: 'recorded', method: 'cash', currency: 'USD', portal: false, conv: false, lo: false, n: 2, amount: '10', usd: '10' },
    { status: 'recorded', method: 'zaad', currency: 'USD', portal: true, conv: false, lo: false, n: 1, amount: '4', usd: '4' },
    { status: 'recorded', method: 'cash', currency: 'SLSH', portal: false, conv: false, lo: false, n: 1, amount: '20000', usd: '2' },
    { status: 'recorded', method: 'debt', currency: 'USD', portal: false, conv: false, lo: false, n: 1, amount: '3', usd: '3' },
    { status: 'reversed', method: 'cash', currency: 'USD', portal: false, conv: false, lo: false, n: 1, amount: '5', usd: '5' },
  ]);
  assert.deepEqual([f.count, f.total_usd, f.by_currency.USD, f.by_currency.SLSH, f.debt_usd, f.reversed_usd], [4, 16, 14, 20000, 3, 5]);
  assert.deepEqual(f.by_bucket.USD, { cash: 10, zaad: 4, edahab: 0 });
  assert.deepEqual(f.by_channel, { staff: 12, portal: 4 });
});

test('one fixture, one figure: Transactions == Reports == Dashboard == cashout buckets + portal ZAAD', async () => {
  const w = await setupWorld();
  // exchange rate (SLSH payments need one)
  let rate = (await db.query('SELECT rate FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1')).rows[0];
  if (!rate) { assert.equal((await api('POST', '/exchange-rates', { token: w.tokens.admin, body: { rate: 10000 } })).status, 201); rate = { rate: 10000 }; }
  rate = Number(rate.rate);

  // An isolated district with its own gudoomiye, cashier and customers.
  const tag = rnd().slice(-7);
  const zone = (await api('POST', '/zones', { token: w.tokens.admin, body: { name: `MR District ${tag}`, zone_code: `MR${tag}` } })).data;
  assert.ok(zone && zone.id);
  await insertUser(`t_mr_gud_${tag}`, 'gudoomiye', zone.name);
  const gud = await tokenFor(`t_mr_gud_${tag}`);
  const cashierId = await insertUser(`t_mr_cash_${tag}`, 'cashier', zone.name);
  const cashier = await tokenFor(`t_mr_cash_${tag}`);
  const mkCust = async (phone) => {
    const r = await api('POST', '/customers', { token: w.tokens.admin, body: { customer_type: 'residential', name: `MR Cust ${phone}`, phone, zone_id: zone.id, door_number: phone.slice(-5), fee: 5 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.data;
  };
  const cust = await mkCust(`0658${tag}`);
  const start = iso(Date.now() - 60 * 1000);
  const pay = async (amount, currency, method, extra = {}) => {
    const inv = await createInvoice(cashier, cust, currency === 'SLSH' ? 50 : amount + 1);
    const ref = method === 'zaad' || method === 'edahab' ? { reference_code: `${method.toUpperCase()}${rnd()}` } : {};
    const r = await api('POST', '/payments', { token: cashier, body: { invoice_id: inv.id, amount, currency, method, ...ref, ...extra } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.data;
  };
  const slshAmt = Math.round(2 * rate);
  await pay(10, 'USD', 'cash');
  await pay(4, 'USD', 'zaad');
  await pay(3, 'USD', 'edahab');
  await pay(slshAmt, 'SLSH', 'cash');
  await pay(2, 'USD', 'debt');
  const rev = await pay(5, 'USD', 'cash');
  assert.equal((await api('PUT', `/payments/${rev.id}/reverse`, { token: w.tokens.admin, body: { reason: 'fixture reversal' } })).status, 200);
  // standalone debt, collected in cash by the cashier
  const debt = await api('POST', '/debts', { token: w.tokens.admin, body: { customer_id: cust.id, amount: 6, description: 'MR standalone' } });
  assert.equal(debt.status, 201, JSON.stringify(debt.body));
  const col = await api('POST', `/debts/${debt.data.id}/collect`, { token: cashier, body: { amount: 6, currency: 'USD', method: 'cash' } });
  assert.equal(col.status, 201, JSON.stringify(col.body));
  // customer portal ZAAD (stubbed gateway; magic phone 069901xxxx approves)
  const pc = await mkCust(await freeMagicPhone('01'));
  await db.query(`INSERT INTO customer_portal_accounts (customer_id, password_hash, status) VALUES ($1,$2,'active')`, [pc.id, await bcrypt.hash(PASSWORD, 4)]);
  const login = await api('POST', '/customer-portal/auth/login', { body: { phone: pc.phone, password: PASSWORD } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const pinv = await createInvoice(w.tokens.admin, pc, 12);
  const pz = await api('POST', `/customer-portal/invoices/${pinv.id}/pay-zaad`, { token: login.data.token, body: {} });
  assert.equal(pz.status, 201, JSON.stringify(pz.body));

  const slshUsd = (await db.query(`SELECT amount_usd FROM payments WHERE method = 'cash' AND currency = 'SLSH' AND cashier_id = $1`, [cashierId])).rows[0].amount_usd;
  const expectedUsd = 10 + 4 + 3 + Number(slshUsd) + 6 + 12;

  // 1. Transactions summary (gudoomiye of the district)
  const tx = (await api('GET', '/payments/transactions/summary', { token: gud })).data.today;
  assert.ok(close(tx.total_usd, expectedUsd), `transactions ${tx.total_usd} vs ${expectedUsd}`);
  assert.equal(tx.count, 6);
  assert.ok(close(tx.by_currency.USD, 35));
  assert.equal(tx.by_currency.SLSH, slshAmt);
  assert.ok(close(tx.debt_usd, 2), 'debt-marked kept apart');
  assert.ok(close(tx.reversed_usd, 5));
  assert.ok(close(tx.by_channel.portal, 12));

  // 2. Reports revenue
  const rep = (await api('GET', '/reports/revenue?period=today', { token: gud })).data;
  assert.ok(close(rep.collected, expectedUsd), `reports ${rep.collected}`);
  assert.equal(rep.paymentCount, 6);
  assert.ok(close(rep.debtMarked, 2));
  assert.ok(close(rep.collectedByCurrency.USD, 35));
  assert.equal(rep.collectedByCurrency.SLSH, slshAmt);

  // 3. Dashboard collected
  const dash = (await api('GET', '/dashboard/summary?period=today', { token: gud })).data;
  assert.ok(close(dash.executive.revenue.collected, expectedUsd), `dashboard ${dash.executive.revenue.collected}`);

  // 4. payments-summary report: rows flagged as received sum to the same
  const ps = (await api('GET', '/reports/payments-summary?period=today&limit=500', { token: gud })).data;
  const psSum = ps.filter((p) => p.counts_as_received).reduce((s, p) => s + Number(p.amount_usd), 0);
  assert.ok(close(psSum, expectedUsd), `payments-summary ${psSum}`);

  // 5. Cashout of the cashier: cash + electronic buckets (USD equivalents)
  //    + the portal ZAAD (no cashier, never in a cashout) == received.
  const end = iso(Date.now() + 30 * 1000);
  const q = `cashier_id=${cashierId}&period_start=${encodeURIComponent(start)}&period_end=${encodeURIComponent(end)}`;
  const p = (await api('GET', `/cashouts/reconciliation-preview?${q}`, { token: w.tokens.head })).data;
  const b = p.breakdown.currencies;
  let bucketsUsd = 0;
  for (const cur of ['USD', 'SLSH']) for (const m of ['cash', 'zaad', 'edahab']) bucketsUsd += Number(b[cur][m].expected_usd ?? 0);
  if (!bucketsUsd) {
    // breakdown exposes per-currency amounts; convert SLSH via the stored USD value
    bucketsUsd = Number(b.USD.cash.expected) + Number(b.USD.zaad.expected) + Number(b.USD.edahab.expected) + Number(slshUsd);
  }
  assert.ok(close(bucketsUsd + tx.by_channel.portal, expectedUsd), `cashout buckets ${bucketsUsd} + portal ${tx.by_channel.portal}`);
  assert.deepEqual([Number(b.USD.cash.expected), Number(b.USD.zaad.expected), Number(b.USD.edahab.expected), Number(b.SLSH.cash.expected)], [16, 4, 3, slshAmt]);
  assert.ok(close(p.breakdown.debt.USD, 2), 'debt-marked accounting stays separate in the cashout');
});
