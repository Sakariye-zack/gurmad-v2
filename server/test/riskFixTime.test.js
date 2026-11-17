// Review fix round — time: custom report ranges use the same company-day
// bounds as the presets (P2-5); remaining "today" uses are company-local
// (P2-6: fleet maintenance / fuel default date, inventory 30 days, debts).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, setupWorld, createInvoice } = require('./helpers');
const { resolvePeriod } = require('../lib/reportsCalculations');
const { getTimezone, localParts } = require('../lib/autoBilling');
const ct = require('../lib/companyTime');

test('P2-5 unit: custom calendar range == the equivalent preset; end day inclusive; bad input refused', () => {
  const tz = 'Africa/Mogadishu';
  const now = new Date('2026-11-18T20:30:00Z'); // 23:30 local on the 18th
  const month = resolvePeriod('this_month', null, null, tz, now);
  const custom = resolvePeriod('custom', '2026-11-01', '2026-11-18', tz, now);
  assert.deepEqual([custom.start.toISOString(), custom.end.toISOString()], [month.start.toISOString(), month.end.toISOString()]);
  const today = resolvePeriod('today', null, null, tz, now);
  const one = resolvePeriod('custom', '2026-11-18', '2026-11-18', tz, now);
  assert.deepEqual([one.start.toISOString(), one.end.toISOString()], [today.start.toISOString(), today.end.toISOString()], 'a one-day range is valid and equals today');
  assert.equal(resolvePeriod('custom', '2026-11-19', '2026-11-18', tz, now), null);
  assert.equal(resolvePeriod('custom', '2026-02-30', '2026-03-01', tz, now), null);
});

test('P2-5 API: revenue for this_month equals the custom range first-of-month .. today', async () => {
  const w = await setupWorld();
  const inv = await createInvoice(w.tokens.cashier, w.custA, 9);
  assert.equal((await api('POST', '/payments', { token: w.tokens.cashier, body: { invoice_id: inv.id, amount: 3, currency: 'USD', method: 'cash' } })).status, 201);
  const lp = localParts(new Date(), await getTimezone());
  const a = await api('GET', '/reports/revenue?period=this_month', { token: w.tokens.admin });
  const b = await api('GET', `/reports/revenue?period=custom&start=${lp.period}-01&end=${lp.date}`, { token: w.tokens.admin });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(b.data.collected, a.data.collected);
  assert.equal(b.data.paymentCount, a.data.paymentCount);
});

test('P2-6 fleet: a fuel record without a date gets the company-local today; upcoming-service filter works', async () => {
  const w = await setupWorld();
  const t = await api('POST', '/trucks', { token: w.tokens.admin, body: { plate_number: `TZ-${Date.now().toString().slice(-6)}`, zone_id: w.zoneA.id } });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const f = await api('POST', '/fleet/fuel', { token: w.tokens.admin, body: { truck_id: t.data.id, liters: 10, cost: 12 } });
  assert.equal(f.status, 201, JSON.stringify(f.body));
  assert.equal(String(f.data.record_date).slice(0, 10), ct.localDate(new Date(), await getTimezone()));
  const m = await api('GET', '/fleet/maintenance?upcoming_service=true', { token: w.tokens.admin });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const { calculateInventorySummary } = require('../lib/inventoryCalculations');
  const s = await calculateInventorySummary({});
  assert.equal(typeof s.movement_count_30d, 'number', 'last-30-company-days query runs');
});
