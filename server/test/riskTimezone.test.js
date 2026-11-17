// Risk fix 9 — timezone robustness. Every DB session is UTC, JS Dates go in
// and come out as UTC instants, and report periods are company-timezone
// days, so results never depend on the host's (Node or Postgres) timezone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor } = require('./helpers');
const { pool } = require('../db');
const ct = require('../lib/companyTime');
const { resolvePeriod } = require('../lib/reportsCalculations');
const { getTimezone, localParts } = require('../lib/autoBilling');

test('every pool connection runs with SHOW timezone = UTC', async () => {
  const clients = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
  try {
    for (const c of clients) assert.equal((await c.query('SHOW timezone')).rows[0].TimeZone, 'UTC');
  } finally { clients.forEach((c) => c.release()); }
  assert.equal((await pool.query('SHOW timezone')).rows[0].TimeZone, 'UTC');
  assert.equal((await db.query('SHOW timezone')).rows[0].TimeZone, 'UTC', 'fixture pool too');
});

test('naive TIMESTAMP round-trips as the same UTC instant whatever the Node TZ', async () => {
  const at = new Date('2026-11-14T20:45:10.250Z');
  const r = await pool.query('SELECT $1::timestamp AS ts, ($1::timestamp)::text AS txt, CURRENT_TIMESTAMP::timestamp - LOCALTIMESTAMP AS drift', [at]);
  assert.equal(r.rows[0].txt, '2026-11-14 20:45:10.25', 'stored as UTC wall time');
  assert.equal(r.rows[0].ts.toISOString(), at.toISOString(), 'read back as the same instant');
  // A server-written default (CURRENT_TIMESTAMP in a UTC session) is "now".
  const now = (await pool.query('SELECT CURRENT_TIMESTAMP::timestamp AS ts')).rows[0].ts;
  assert.ok(Math.abs(now.getTime() - Date.now()) < 60 * 1000, `DB now ${now.toISOString()} vs ${new Date().toISOString()}`);
});

test('companyTime: zoned midnights and local dates (incl. a DST zone)', () => {
  assert.equal(ct.zonedMidnight('2026-11-14', 'Africa/Mogadishu').toISOString(), '2026-11-13T21:00:00.000Z');
  assert.equal(ct.zonedMidnight('2026-03-08', 'America/New_York').toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(ct.zonedMidnight('2026-03-09', 'America/New_York').toISOString(), '2026-03-09T04:00:00.000Z');
  assert.equal(ct.localDate(new Date('2026-11-14T22:30:00Z'), 'Africa/Mogadishu'), '2026-11-15', 'late evening UTC is tomorrow in Mogadishu');
  assert.equal(ct.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(ct.weekday('2026-11-15'), 0);
});

test('report periods are company-timezone days (late evening and just after midnight)', () => {
  const tz = 'Africa/Mogadishu';
  // 23:30 in Mogadishu on the 14th (20:30 UTC): today is still the 14th.
  let p = resolvePeriod('today', null, null, tz, new Date('2026-11-14T20:30:00Z'));
  assert.equal(p.start.toISOString(), '2026-11-13T21:00:00.000Z');
  assert.equal(p.end.toISOString(), '2026-11-14T21:00:00.000Z');
  // 00:30 in Mogadishu on the 15th (21:30 UTC on the 14th): today is the 15th.
  p = resolvePeriod('today', null, null, tz, new Date('2026-11-14T21:30:00Z'));
  assert.equal(p.start.toISOString(), '2026-11-14T21:00:00.000Z');
  p = resolvePeriod('this_month', null, null, tz, new Date('2026-11-30T21:30:00Z'));
  assert.equal(p.start.toISOString(), '2026-11-30T21:00:00.000Z', 'Dec 1 00:30 local is already December');
  p = resolvePeriod('this_week', null, null, tz, new Date('2026-11-18T09:00:00Z'));
  assert.equal(p.start.toISOString(), '2026-11-14T21:00:00.000Z', 'week starts Sunday 15th local');
  p = resolvePeriod('quarterly', null, null, tz, new Date('2026-11-18T09:00:00Z'));
  assert.equal(p.start.toISOString(), '2026-09-30T21:00:00.000Z');
});

// A payment stamped at company-local 00:05 today is "today"; one stamped at
// 23:55 yesterday is not — in Reports (revenue) and Transactions alike.
test('reports revenue and transactions agree on the company-day boundary', async () => {
  const w = await setupWorld();
  await insertUser('t_tz_cashier', 'cashier', w.zoneA.name);
  const cashier = await tokenFor('t_tz_cashier');
  const tz = await getTimezone();
  const today = localParts(new Date(), tz).date;
  const yesterday = ct.addDays(today, -1);
  const mk = async (amount) => {
    const inv = await createInvoice(cashier, w.custA, amount + 5);
    const p = await api('POST', '/payments', { token: cashier, body: { invoice_id: inv.id, amount, currency: 'USD', method: 'cash' } });
    assert.equal(p.status, 201, JSON.stringify(p.body));
    return p.data.id ?? p.data.payment?.id;
  };
  const inToday = await mk(7);
  const inYesterday = await mk(11);
  const startToday = ct.zonedMidnight(today, tz);
  await db.query('UPDATE payments SET created_at = $1 WHERE id = $2', [new Date(startToday.getTime() + 5 * 60000), inToday]);
  await db.query('UPDATE payments SET created_at = $1 WHERE id = $2', [new Date(startToday.getTime() - 5 * 60000), inYesterday]);

  const rev = await api('GET', '/reports/revenue?period=today', { token: cashier });
  assert.equal(rev.status, 200);
  assert.equal(Number(rev.data.collected), 7, 'only the 00:05 payment is today');
  const sum = await api('GET', '/payments/transactions/summary', { token: cashier });
  assert.equal(sum.data.today.total_usd, 7);
  const y = await api('GET', `/payments/transactions/summary?date_from=${yesterday}&date_to=${yesterday}`, { token: cashier });
  assert.equal(y.data.filtered.total_usd, 11, '23:55 yesterday belongs to yesterday');
});
