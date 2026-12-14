// Collector money chain, phase 6 (A) — complaints escalation.
//   RBAC matrix, Sub Zone scope / IDOR, validation, state machine
//   (escalate / return / resolve / close, double-escalate race), staff
//   notifications (dedupe), customer-portal text, stale-escalation monitor.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { api, db, setupWorld, insertUser, tokenFor, PASSWORD } = require('./helpers');
const { mkCashier, mkUser, mkSubZone, uniq } = require('./leaderFixtures');
const { checkStaleEscalations } = require('../lib/complaintsEscalation');

const NOTE = 'Customer says the collector skipped the house twice this week.';

let fx;
async function fixtures() {
  if (fx) return fx;
  const w = await setupWorld();
  const cash1 = await mkCashier(w, 'p6c_cash1');
  const cash2 = await mkCashier(w, 'p6c_cash2');
  const cashNone = await mkCashier(w, 'p6c_none'); // a cashier with no Sub Zone: empty scope
  const sz1 = await mkSubZone(w, { cashier: cash1 });
  const sz2 = await mkSubZone(w, { cashier: cash2 });
  // The Group leader path: a leader (not the route cashier) of a third group.
  const leader = await mkCashier(w, 'p6c_leader');
  const szL = await mkSubZone(w, { leader });
  const gudB = await mkUser('gudoomiye', 'p6c_gudb', w.zoneB.name);
  const gudA2 = await mkUser('gudoomiye', 'p6c_guda2', w.zoneA.name);
  fx = { w, cash1, cash2, cashNone, sz1, sz2, leader, szL, gudB, gudA2 };
  return fx;
}

async function mkComplaint(cust, title = 'Missed pickup ' + uniq()) {
  const { w } = await fixtures();
  const r = await api('POST', '/complaints', { token: w.tokens.admin, body: { customer_id: cust.id, title, description: 'They did not collect the waste.' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}
const esc = (token, id, note = NOTE) => api('POST', `/complaints/${id}/escalate`, { token, body: { note } });
const notifs = async (complaintId, eventType) => (await db.query(
  `SELECT recipient_id, title, body FROM v2_staff_notifications WHERE entity_type = 'complaint' AND entity_id = $1 AND event_type = $2 ORDER BY recipient_id`, [complaintId, eventType])).rows;

test('migration: escalated is an allowed status, existing rows untouched, timeline is append-only', async () => {
  const { sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  assert.equal(c.status, 'pending');
  await db.query(`UPDATE complaints SET status = 'escalated' WHERE id = $1`, [c.id]);
  await db.query(`UPDATE complaints SET status = 'pending' WHERE id = $1`, [c.id]);
  await assert.rejects(db.query(`UPDATE complaints SET status = 'bogus' WHERE id = $1`, [c.id]));
  const ev = (await db.query('SELECT id FROM complaint_events WHERE complaint_id = $1', [c.id])).rows;
  assert.ok(ev.length >= 1, 'a "created" event exists');
  await assert.rejects(db.query('UPDATE complaint_events SET note = $2 WHERE id = $1', [ev[0].id, 'x']), /append-only/);
  await assert.rejects(db.query('DELETE FROM complaint_events WHERE id = $1', [ev[0].id]), /append-only/);
});

test('RBAC matrix: who may read / act', async () => {
  const { w, cash1, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  const t = w.tokens;
  const list = (token) => api('GET', '/complaints', { token });
  assert.equal((await list(t.admin)).status, 200);
  assert.equal((await list(t.gudoomiye)).status, 200);
  assert.equal((await list(t.accountant)).status, 200);
  assert.equal((await list(t.head)).status, 200);
  assert.equal((await list(cash1.token)).status, 200);
  assert.equal((await list(t.collector)).status, 403);
  assert.equal((await api('GET', '/complaints')).status, 401);
  assert.equal((await api('GET', `/complaints/${c.id}`, { token: t.collector })).status, 403);
  assert.equal((await api('GET', '/complaints/counts', { token: t.collector })).status, 403);

  // escalate: cashier (and admin); nobody else
  for (const who of ['gudoomiye', 'accountant', 'head', 'collector']) assert.equal((await esc(t[who], c.id)).status, 403, `${who} cannot escalate`);
  // return: gudoomiye / admin only
  for (const who of ['accountant', 'head', 'collector']) assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: t[who], body: { note: NOTE } })).status, 403);
  assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: cash1.token, body: { note: NOTE } })).status, 403, 'a cashier cannot return');
  // progress: cashier / admin only
  for (const who of ['gudoomiye', 'accountant', 'head', 'collector']) assert.equal((await api('POST', `/complaints/${c.id}/progress`, { token: t[who], body: { status: 'in_progress' } })).status, 403);
  // notes: cashier / gudoomiye / admin
  for (const who of ['accountant', 'head', 'collector']) assert.equal((await api('POST', `/complaints/${c.id}/notes`, { token: t[who], body: { note: NOTE } })).status, 403);
  // a cashier cannot use the management-only routes
  assert.equal((await api('PUT', `/complaints/${c.id}/status`, { token: cash1.token, body: { status: 'in_progress' } })).status, 403);
  assert.equal((await api('PUT', `/complaints/${c.id}/reply`, { token: cash1.token, body: { reply: 'hello' } })).status, 403);
  assert.equal((await api('PUT', `/complaints/${c.id}/priority`, { token: cash1.token, body: { priority: 'high' } })).status, 403);
  assert.equal((await api('PUT', `/complaints/${c.id}/assign`, { token: cash1.token, body: { employee_id: 1 } })).status, 403);
  assert.equal((await api('POST', '/complaints', { token: cash1.token, body: { customer_id: sz1.custs[0].id, title: 'x', description: 'y' } })).status, 403);
  // still pending: nothing above changed it
  assert.equal((await db.query('SELECT status FROM complaints WHERE id = $1', [c.id])).rows[0].status, 'pending');
});

test('scope / IDOR: a cashier sees and touches only his own Sub Zones; fail closed', async () => {
  const { w, cash1, cash2, cashNone, sz1, sz2, gudB } = await fixtures();
  const mine = await mkComplaint(sz1.custs[0]);
  const theirs = await mkComplaint(sz2.custs[0]);
  const otherDistrict = await mkComplaint(w.custB);

  const l1 = (await api('GET', '/complaints?limit=200', { token: cash1.token })).data.map((x) => x.id);
  assert.ok(l1.includes(mine.id));
  assert.ok(!l1.includes(theirs.id) && !l1.includes(otherDistrict.id));
  const l2 = (await api('GET', '/complaints?limit=200', { token: cash2.token })).data.map((x) => x.id);
  assert.ok(l2.includes(theirs.id) && !l2.includes(mine.id));

  for (const id of [theirs.id, otherDistrict.id]) {
    assert.equal((await api('GET', `/complaints/${id}`, { token: cash1.token })).status, 404);
    assert.equal((await esc(cash1.token, id)).status, 404);
    assert.equal((await api('POST', `/complaints/${id}/notes`, { token: cash1.token, body: { note: NOTE } })).status, 404);
    assert.equal((await api('POST', `/complaints/${id}/progress`, { token: cash1.token, body: { status: 'in_progress' } })).status, 404);
    assert.equal((await api('GET', `/complaints/${id}/attachments/1`, { token: cash1.token })).status, 404);
  }
  assert.equal((await api('GET', `/complaints/${mine.id}`, { token: cash1.token })).status, 200);
  // a cashier with no Sub Zone: empty scope, never company-wide
  assert.deepEqual((await api('GET', '/complaints?limit=200', { token: cashNone.token })).data, []);
  assert.equal((await api('GET', `/complaints/${mine.id}`, { token: cashNone.token })).status, 404);
  assert.equal((await esc(cashNone.token, mine.id)).status, 404);
  assert.equal((await api('GET', '/complaints/counts', { token: cashNone.token })).data.count, 0);
  // the other district's gudoomiye cannot see / return a zone A complaint
  assert.equal((await api('GET', `/complaints/${mine.id}`, { token: gudB.token })).status, 404);
  // nothing leaked into the failed attempts
  assert.equal((await db.query('SELECT status FROM complaints WHERE id = $1', [theirs.id])).rows[0].status, 'pending');
});

test('a pending / rejected customer\'s complaints are excluded from the cashier scope but visible, flagged, to the manager', async () => {
  const { w, cash1, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[1]);
  await db.query(`UPDATE customers SET status = 'pending' WHERE id = $1`, [sz1.custs[1].id]);
  try {
    const l = (await api('GET', '/complaints?limit=200', { token: cash1.token })).data.map((x) => x.id);
    assert.ok(!l.includes(c.id));
    assert.equal((await api('GET', `/complaints/${c.id}`, { token: cash1.token })).status, 404);
    assert.equal((await esc(cash1.token, c.id)).status, 404);
    const m = (await api('GET', `/complaints/${c.id}`, { token: w.tokens.admin })).data;
    assert.equal(m.customer_status, 'pending');
  } finally {
    await db.query(`UPDATE customers SET status = 'active' WHERE id = $1`, [sz1.custs[1].id]);
  }
});

test('validation: note rules, strict body, ids, filters', async () => {
  const { cash1, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  const bad = async (body) => (await api('POST', `/complaints/${c.id}/escalate`, { token: cash1.token, body })).status;
  assert.equal(await bad({}), 400);
  assert.equal(await bad({ note: 'abcd' }), 400, 'too short (4)');
  assert.equal(await bad({ note: '    abc    ' }), 400, 'trimmed length counts');
  assert.equal(await bad({ note: 'x'.repeat(501) }), 400);
  assert.equal(await bad({ note: 12345678 }), 400);
  assert.equal(await bad({ note: ['a long enough note'] }), 400);
  assert.equal(await bad({ note: NOTE, status: 'resolved' }), 400, 'unknown fields refused');
  assert.equal((await api('POST', '/complaints/abc/escalate', { token: cash1.token, body: { note: NOTE } })).status, 404);
  assert.equal((await api('POST', '/complaints/999999999/escalate', { token: cash1.token, body: { note: NOTE } })).status, 404);
  assert.equal((await api('GET', '/complaints?status=bogus', { token: cash1.token })).status, 400);
  assert.equal((await api('GET', '/complaints?limit=0', { token: cash1.token })).status, 400);
  assert.equal((await api('GET', '/complaints?limit=201', { token: cash1.token })).status, 400);
  assert.equal((await api('GET', '/complaints?offset=-1', { token: cash1.token })).status, 400);
  assert.equal((await api('POST', `/complaints/${c.id}/progress`, { token: cash1.token, body: { status: 'closed' } })).status, 400, 'a cashier can never close');
  assert.equal((await api('POST', `/complaints/${c.id}/progress`, { token: cash1.token, body: { status: 'escalated' } })).status, 400);
  assert.equal((await api('POST', `/complaints/${c.id}/notes`, { token: cash1.token, body: { note: 'ab' } })).status, 400);
  assert.equal((await db.query('SELECT status FROM complaints WHERE id = $1', [c.id])).rows[0].status, 'pending');
  // pagination meta
  const p = await api('GET', '/complaints?limit=1&offset=0', { token: cash1.token });
  assert.equal(p.status, 200);
  assert.equal(p.data.length, 1);
  assert.ok(p.body.meta.total >= 1 && p.body.meta.limit === 1);
});

test('escalate: state change, timeline, audit, one bilingual notification per recipient (district gudoomiye + admins)', async () => {
  const { w, cash1, sz1, gudB, gudA2 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  assert.equal((await api('POST', `/complaints/${c.id}/progress`, { token: cash1.token, body: { status: 'in_progress' } })).status, 200);
  const r = await esc(cash1.token, c.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.status, 'escalated');
  assert.equal(r.data.escalation_note, NOTE);
  assert.equal(Number(r.data.escalated_by), cash1.id);
  assert.equal(r.data.status_before_escalation, 'in_progress');

  const d = (await api('GET', `/complaints/${c.id}`, { token: cash1.token })).data;
  assert.equal(d.status, 'escalated');
  assert.deepEqual(d.events.map((e) => e.event_type), ['created', 'status_change', 'escalated']);
  assert.equal(d.events[2].note, NOTE);
  assert.equal(d.events[2].actor_role, 'cashier');
  assert.equal(d.escalated_by_name, cash1.username);

  const rows = await notifs(c.id, 'complaint.escalated');
  const ids = rows.map((x) => x.recipient_id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate recipient');
  const gudA = (await db.query(`SELECT id FROM v2_users WHERE username = 't_gudoomiye'`)).rows[0].id;
  const admins = (await db.query(`SELECT id FROM v2_users WHERE role = 'admin' AND is_active`)).rows.map((x) => x.id);
  for (const id of [gudA, gudA2.id, ...admins]) assert.ok(ids.includes(id), `recipient ${id}`);
  assert.ok(!ids.includes(gudB.id), 'the other district\'s manager is not told');
  assert.ok(!ids.includes(cash1.id));
  assert.match(rows[0].title, / \/ /, 'bilingual Somali / English');

  const a = (await db.query(`SELECT actor_id, before_data, after_data FROM v2_audit_log WHERE action = 'complaint.escalated' AND entity_id = $1`, [c.id])).rows;
  assert.equal(a.length, 1);
  assert.equal(a[0].actor_id, cash1.id);

  // the badge: managers see it as "escalated", the leader as "open"
  const mgr = (await api('GET', '/complaints/counts', { token: w.tokens.gudoomiye })).data;
  assert.equal(mgr.kind, 'escalated');
  assert.ok(mgr.count >= 1);
  const lead = (await api('GET', '/complaints/counts', { token: cash1.token })).data;
  assert.equal(lead.kind, 'open');
  const filtered = (await api('GET', '/complaints?status=escalated&limit=200', { token: w.tokens.gudoomiye })).data.map((x) => x.id);
  assert.ok(filtered.includes(c.id));
  assert.equal((await api('GET', '/complaints?status=escalated&limit=200', { token: gudB.token })).data.some((x) => x.id === c.id), false);
});

test('double escalate -> 409, and concurrent escalations produce exactly one winner', async () => {
  const { cash1, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  const results = await Promise.all([esc(cash1.token, c.id), esc(cash1.token, c.id), esc(cash1.token, c.id)]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409, 409], JSON.stringify(results.map((r) => r.body)));
  assert.equal(results.find((r) => r.status === 409).body.error.code, 'ALREADY_ESCALATED');
  assert.equal((await db.query('SELECT escalation_count FROM complaints WHERE id = $1', [c.id])).rows[0].escalation_count, 1);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM complaint_events WHERE complaint_id = $1 AND event_type = 'escalated'`, [c.id])).rows[0].n, 1);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM v2_audit_log WHERE action = 'complaint.escalated' AND entity_id = $1`, [c.id])).rows[0].n, 1);
  // resolved / closed cannot be escalated
  const d = await mkComplaint(sz1.custs[0]);
  await db.query(`UPDATE complaints SET status = 'resolved' WHERE id = $1`, [d.id]);
  assert.equal((await esc(cash1.token, d.id)).status, 409);
});

test('an escalated complaint is locked for the leader; the manager resolves it with a note, then closes', async () => {
  const { w, cash1, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  assert.equal((await esc(cash1.token, c.id)).status, 200);
  // locked for the leader (progress), notes still allowed
  const p = await api('POST', `/complaints/${c.id}/progress`, { token: cash1.token, body: { status: 'resolved', note: NOTE } });
  assert.equal(p.status, 409);
  assert.equal(p.body.error.code, 'ESCALATED_LOCKED');
  assert.equal((await api('POST', `/complaints/${c.id}/notes`, { token: cash1.token, body: { note: 'The customer called again this morning.' } })).status, 201);
  // the manager's legal moves only
  assert.equal((await api('PUT', `/complaints/${c.id}/status`, { token: w.tokens.gudoomiye, body: { status: 'in_progress' } })).status, 400);
  assert.equal((await api('PUT', `/complaints/${c.id}/status`, { token: w.tokens.gudoomiye, body: { status: 'closed' } })).status, 400);
  assert.equal((await api('PUT', `/complaints/${c.id}/status`, { token: w.tokens.gudoomiye, body: { status: 'resolved' } })).status, 400, 'note required');
  assert.equal((await api('PUT', `/complaints/${c.id}/status`, { token: w.tokens.gudoomiye, body: { status: 'resolved', note: 'ab' } })).status, 400);
  const res = await api('PUT', `/complaints/${c.id}/status`, { token: w.tokens.gudoomiye, body: { status: 'resolved', note: 'Visited the customer, schedule fixed.' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.data.status, 'resolved');
  assert.equal(res.data.resolution_note, 'Visited the customer, schedule fixed.');
  const gud = (await db.query(`SELECT id FROM v2_users WHERE username = 't_gudoomiye'`)).rows[0].id;
  assert.equal(Number(res.data.handled_by), gud);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM customer_portal_notifications WHERE action_type = 'complaint' AND action_id = $1 AND type = 'complaint_status'`, [c.id])).rows[0].n, 1);
  // the leader can never close
  assert.equal((await api('POST', `/complaints/${c.id}/progress`, { token: cash1.token, body: { status: 'closed' } })).status, 400);
  assert.equal((await api('PUT', `/complaints/${c.id}/status`, { token: cash1.token, body: { status: 'closed' } })).status, 403);
  assert.equal((await api('PUT', `/complaints/${c.id}/status`, { token: w.tokens.gudoomiye, body: { status: 'closed' } })).status, 200);
  assert.deepEqual((await api('GET', `/complaints/${c.id}`, { token: w.tokens.gudoomiye })).data.events.map((e) => e.event_type), ['created', 'escalated', 'note', 'resolved', 'closed']);
});

test('return to leader: own district only, note required, restores the previous status, notifies the leader, can be re-escalated', async () => {
  const { w, cash1, sz1, gudB } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: w.tokens.gudoomiye, body: { note: NOTE } })).status, 409, 'not escalated yet');
  assert.equal((await esc(cash1.token, c.id)).status, 200);
  assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: gudB.token, body: { note: NOTE } })).status, 404, 'other district');
  assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: w.tokens.gudoomiye, body: { note: 'no' } })).status, 400);
  assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: w.tokens.gudoomiye, body: {} })).status, 400);
  const r = await api('POST', `/complaints/${c.id}/return`, { token: w.tokens.gudoomiye, body: { note: 'Please call the customer first and confirm the date.' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.status, 'pending');
  assert.equal(r.data.return_note, 'Please call the customer first and confirm the date.');
  const n = await notifs(c.id, 'complaint.returned');
  assert.deepEqual(n.map((x) => x.recipient_id), [cash1.id]);
  assert.match(n[0].title, / \/ /);
  // double return -> 409
  assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: w.tokens.gudoomiye, body: { note: NOTE } })).status, 409);
  // the leader sees the manager's note in the timeline and can act again
  const d = (await api('GET', `/complaints/${c.id}`, { token: cash1.token })).data;
  assert.ok(d.events.some((e) => e.event_type === 'returned' && /call the customer/.test(e.note)));
  assert.equal((await esc(cash1.token, c.id, 'Still unresolved after the call, escalating again.')).status, 200);
  assert.equal((await db.query('SELECT escalation_count FROM complaints WHERE id = $1', [c.id])).rows[0].escalation_count, 2);
  // admin may return too, and an admin-escalation does not notify the admin himself
  assert.equal((await api('POST', `/complaints/${c.id}/return`, { token: w.tokens.admin, body: { note: 'Returned by the owner.' } })).status, 200);
  const c2 = await mkComplaint(sz1.custs[0]);
  assert.equal((await esc(w.tokens.admin, c2.id)).status, 200, 'admin may escalate any complaint');
  const adminId = (await db.query(`SELECT id FROM v2_users WHERE username = 't_admin'`)).rows[0].id;
  assert.ok(!(await notifs(c2.id, 'complaint.escalated')).some((x) => x.recipient_id === adminId));
});

test('the Group leader (not the route cashier) works the complaints of his Group', async () => {
  const { leader, szL, cash1 } = await fixtures();
  const c = await mkComplaint(szL.custs[0]);
  assert.equal((await api('GET', `/complaints/${c.id}`, { token: leader.token })).status, 200);
  assert.equal((await api('GET', `/complaints/${c.id}`, { token: cash1.token })).status, 404);
  assert.equal((await esc(leader.token, c.id)).status, 200);
});

test('leader progress: in progress, then resolved with a note (customer notified); no skipping', async () => {
  const { cash1, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  const prog = (body) => api('POST', `/complaints/${c.id}/progress`, { token: cash1.token, body });
  assert.equal((await prog({ status: 'resolved', note: NOTE })).status, 409, 'pending cannot jump to resolved');
  assert.equal((await prog({ status: 'in_progress' })).status, 200);
  assert.equal((await prog({ status: 'in_progress' })).status, 409);
  assert.equal((await prog({ status: 'resolved' })).status, 400, 'resolution note required');
  assert.equal((await prog({ status: 'resolved', note: 'abc' })).status, 400);
  const r = await prog({ status: 'resolved', note: 'Collector will come on Tuesday; customer agreed.' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.status, 'resolved');
  assert.equal(Number(r.data.handled_by), cash1.id);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM customer_portal_notifications WHERE action_id = $1 AND type = 'complaint_status'`, [c.id])).rows[0].n, 1);
  // a resolved complaint takes no more notes, no escalation
  assert.equal((await api('POST', `/complaints/${c.id}/notes`, { token: cash1.token, body: { note: NOTE } })).status, 409);
  assert.equal((await esc(cash1.token, c.id)).status, 409);
});

test('existing management workflow and zone isolation are unchanged', async () => {
  const { w, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  const t = w.tokens.gudoomiye;
  const put = (status) => api('PUT', `/complaints/${c.id}/status`, { token: t, body: { status } });
  assert.equal((await put('resolved')).status, 400);
  assert.equal((await put('in_progress')).status, 200);
  assert.equal((await put('resolved')).status, 200);
  assert.equal((await put('closed')).status, 200);
  assert.equal((await put('closed')).status, 400);
  const zb = await mkComplaint(w.custB);
  assert.equal((await api('GET', `/complaints/${zb.id}`, { token: t })).status, 404);
  assert.equal((await api('PUT', `/complaints/${zb.id}/status`, { token: t, body: { status: 'in_progress' } })).status, 404);
  assert.equal((await api('GET', `/complaints/${zb.id}`, { token: w.tokens.admin })).status, 200);
});

test('customer portal: an escalated complaint reads "under review", never an internal note', async () => {
  const { w, cash1, sz1 } = await fixtures();
  const cust = sz1.custs[0];
  const phone = (await db.query('SELECT phone FROM customers WHERE id = $1', [cust.id])).rows[0].phone;
  await db.query(`INSERT INTO customer_portal_accounts (customer_id, password_hash, status) VALUES ($1,$2,'active') ON CONFLICT DO NOTHING`, [cust.id, await bcrypt.hash(PASSWORD, 4)]);
  const login = await api('POST', '/customer-portal/auth/login', { body: { phone, password: PASSWORD } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = login.data.token;
  const made = await api('POST', '/customer-portal/complaints', { token, body: { title: 'Portal complaint ' + uniq(), description: 'Bins are not emptied.' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.data.id;
  assert.equal(made.data.status, 'pending');
  for (const k of ['escalation_note', 'escalated_by', 'handled_by', 'resolution_note', 'return_note', 'created_by']) assert.equal(made.data[k], undefined, `${k} not in the create response`);

  const secret = 'INTERNAL-NOTE-' + uniq() + ' leader suspects the collector.';
  assert.equal((await esc(cash1.token, id, secret)).status, 200);
  const detail = await api('GET', `/customer-portal/complaints/${id}`, { token });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.status, 'under_review');
  const list = await api('GET', '/customer-portal/complaints', { token });
  assert.equal(list.data.find((x) => x.id === id).status, 'under_review');
  assert.ok(!JSON.stringify(detail.body).includes(secret) && !JSON.stringify(list.body).includes(secret), 'no internal note reaches the customer');
  for (const k of ['escalation_note', 'escalated_by', 'escalated_at', 'handled_by', 'resolution_note', 'return_note', 'events', 'status_before_escalation', 'escalation_count']) {
    assert.equal(detail.data[k], undefined, `${k} not exposed`);
  }
  // the customer is not notified of the escalation itself
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM customer_portal_notifications WHERE customer_id = $1 AND action_id = $2`, [cust.id, id])).rows[0].n, 0);
  // once the manager resolves it, the customer sees the normal status again
  assert.equal((await api('PUT', `/complaints/${id}/status`, { token: w.tokens.admin, body: { status: 'resolved', note: 'Handled by the manager.' } })).status, 200);
  assert.equal((await api('GET', `/customer-portal/complaints/${id}`, { token })).data.status, 'resolved');
  // another customer's portal never sees it
  const other = sz1.custs[1];
  const ophone = (await db.query('SELECT phone FROM customers WHERE id = $1', [other.id])).rows[0].phone;
  await db.query(`INSERT INTO customer_portal_accounts (customer_id, password_hash, status) VALUES ($1,$2,'active') ON CONFLICT DO NOTHING`, [other.id, await bcrypt.hash(PASSWORD, 4)]);
  const ol = await api('POST', '/customer-portal/auth/login', { body: { phone: ophone, password: PASSWORD } });
  assert.equal((await api('GET', `/customer-portal/complaints/${id}`, { token: ol.data.token })).status, 404);
});

test('stale-escalation monitor: >48 h untouched alerts the admins once per day (deduped); fresh / non-escalated ones are ignored', async () => {
  const { cash1, sz1 } = await fixtures();
  const stale = await mkComplaint(sz1.custs[0]);
  const fresh = await mkComplaint(sz1.custs[0]);
  const notEsc = await mkComplaint(sz1.custs[0]);
  assert.equal((await esc(cash1.token, stale.id)).status, 200);
  assert.equal((await esc(cash1.token, fresh.id)).status, 200);
  await db.query(`UPDATE complaints SET updated_at = NOW() - interval '50 hours' WHERE id = ANY($1)`, [[stale.id, notEsc.id]]);
  const admins = (await db.query(`SELECT id FROM v2_users WHERE role = 'admin' AND is_active`)).rows.map((x) => x.id);

  const first = await checkStaleEscalations();
  assert.ok(first.sent >= 1);
  const rows = await notifs(stale.id, 'complaint.escalation_stale');
  assert.deepEqual(rows.map((x) => x.recipient_id).sort((a, b) => a - b), [...admins].sort((a, b) => a - b), 'admins only, once each');
  assert.match(rows[0].title, / \/ /);
  assert.equal((await notifs(fresh.id, 'complaint.escalation_stale')).length, 0);
  assert.equal((await notifs(notEsc.id, 'complaint.escalation_stale')).length, 0);

  const second = await checkStaleEscalations();
  assert.equal((await notifs(stale.id, 'complaint.escalation_stale')).length, admins.length, 'same day: not sent again');
  assert.equal(second.sent, 0);
  // a new day sends again
  await db.query(`UPDATE complaint_alerts_sent SET for_date = for_date - 1 WHERE kind = 'escalation_stale' AND ref_id = $1`, [stale.id]);
  await checkStaleEscalations();
  assert.equal((await notifs(stale.id, 'complaint.escalation_stale')).length, admins.length * 2);
});

test('rolled-back escalation leaves nothing behind (atomic)', async () => {
  const { cash1, sz1 } = await fixtures();
  const c = await mkComplaint(sz1.custs[0]);
  // Break the notification insert for one request: a recipient row can't be written -> whole txn rolls back.
  await db.query(`ALTER TABLE v2_staff_notifications ADD CONSTRAINT p6_block CHECK (entity_id <> ${c.id}) NOT VALID`);
  try {
    const r = await esc(cash1.token, c.id);
    assert.equal(r.status, 500);
  } finally {
    await db.query('ALTER TABLE v2_staff_notifications DROP CONSTRAINT p6_block');
  }
  const row = (await db.query('SELECT status, escalation_count, escalation_note FROM complaints WHERE id = $1', [c.id])).rows[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.escalation_count, 0);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM complaint_events WHERE complaint_id = $1 AND event_type = 'escalated'`, [c.id])).rows[0].n, 0);
  assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM v2_audit_log WHERE action = 'complaint.escalated' AND entity_id = $1`, [c.id])).rows[0].n, 0);
  assert.equal((await esc(cash1.token, c.id)).status, 200, 'and a retry succeeds');
});
