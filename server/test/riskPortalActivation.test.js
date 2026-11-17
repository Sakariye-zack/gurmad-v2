// Risk fix 10 — call-back activation code for portal signup accounts.
// Approve returns a 6-digit code ONCE (only its salted hash is stored); the
// account is 'pending_activation' and phone + password alone never give a
// session; 5 wrong codes lock it until staff issue a new code (old one
// invalid); expired codes are refused; existing / admin-created accounts
// are unaffected; regeneration is admin or the district's gudoomiye only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { api, db, setupWorld, insertUser, tokenFor, PASSWORD } = require('./helpers');
const pa = require('../lib/portalActivation');

let seq = 0;
const stamp = Date.now().toString().slice(-4);
const uniqPhone = () => `064${stamp}${String(++seq).padStart(3, '0')}`;
const ipFor = () => `10.88.${Math.floor(seq / 200)}.${(++seq % 200) + 1}`;
const door = () => '8' + stamp + String(++seq).padStart(3, '0');
const PW = 'Activate-pass-55';

async function approvedSignup(w, token = w.tokens.gudoomiye) {
  const phone = uniqPhone();
  const s = await api('POST', '/customer-portal/signup', { headers: { 'X-Forwarded-For': ipFor() }, body: {
    full_name: 'Activation Applicant', phone, alternate_phone: '', customer_type: 'residential', zone_id: w.zoneA.id, area: 'Hargeisa',
    door_number: '', address_line: 'Road 1', lat: 9.56, lng: 44.06, preferred_billing: 'monthly', password: PW, password_confirm: PW, notes: '', website: '' } });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  const row = (await db.query('SELECT id FROM customer_signup_requests WHERE phone = $1 ORDER BY id DESC', [phone])).rows[0];
  const a = await api('POST', `/customer-portal/signup-requests/${row.id}/approve`, { token, body: { verified_by_call: true, zone_id: w.zoneA.id, door_number: door() } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const acct = (await db.query('SELECT * FROM customer_portal_accounts WHERE customer_id = $1', [a.data.customer.id])).rows[0];
  return { phone, code: a.data.activation_code, approve: a, customer: a.data.customer, acct };
}
const login = (phone, password = PW) => api('POST', '/customer-portal/auth/login', { body: { phone, password } });
const activate = (phone, code, password = PW) => api('POST', '/customer-portal/auth/activate', { body: { phone, password, code } });
const wrongOf = (code) => String((Number(code) + 1) % 1000000).padStart(6, '0');

test('unit: code generation, salted hash, verify, state', () => {
  const c = pa.generateCode();
  assert.match(c, /^\d{6}$/);
  const h1 = pa.hashCode(c); const h2 = pa.hashCode(c);
  assert.notEqual(h1, h2, 'salted');
  assert.ok(!h1.includes(c), 'plaintext never in the hash string');
  assert.equal(pa.verifyCode(c, h1), true);
  assert.equal(pa.verifyCode(wrongOf(c), h1), false);
  assert.equal(pa.verifyCode('12345', h1), false);
  // P2-13: keyed (HMAC-SHA256 with a server secret) — a different secret fails
  assert.ok(h1.startsWith('h256$'));
  const k = pa.hashCode(c, 'secret-one');
  assert.equal(pa.verifyCode(c, k, 'secret-one'), true);
  assert.equal(pa.verifyCode(c, k, 'secret-two'), false, 'useless without the server secret');
  // legacy unkeyed format (local builds only) still verifies
  const crypto = require('crypto');
  const legacy = `s256$abc$${crypto.createHash('sha256').update(`abc:${c}`).digest('hex')}`;
  assert.equal(pa.verifyCode(c, legacy), true);
  const future = new Date(Date.now() + 86400000);
  assert.equal(pa.activationState({ activation_attempts: 0, activation_code_hash: h1, activation_expires_at: future }), 'pending');
  assert.equal(pa.activationState({ activation_attempts: 5, activation_code_hash: h1, activation_expires_at: future }), 'locked');
  assert.equal(pa.activationState({ activation_attempts: 0, activation_code_hash: h1, activation_expires_at: new Date(Date.now() - 1000) }), 'expired');
});

test('approve returns the code once; only a hash is stored; account pending; login gives no session', async () => {
  const w = await setupWorld();
  const s = await approvedSignup(w);
  assert.match(s.code, /^\d{6}$/);
  assert.equal(s.approve.data.portal_status, 'pending_activation');
  assert.ok(s.approve.data.activation_expires_at);
  assert.equal(s.acct.status, 'pending_activation');
  assert.ok(s.acct.activation_code_hash && !s.acct.activation_code_hash.includes(s.code));
  const days = (new Date(s.acct.activation_expires_at) - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days <= 7.01, `expires in 7 days (${days})`);
  assert.equal(s.acct.activation_attempts, 0);
  // the code is in no audit row
  const audits = await db.query(`SELECT after_data::text AS t FROM v2_audit_log WHERE entity_type = 'customer_signup_request' ORDER BY id DESC LIMIT 5`);
  assert.ok(audits.rows.every((r) => !String(r.t).includes(s.code)), 'code never audited');

  const l = await login(s.phone);
  assert.equal(l.status, 403);
  assert.equal(l.body.error.code, 'ACTIVATION_REQUIRED');
  assert.equal(l.body.error.activation_status, 'pending');
  assert.equal(l.data, undefined, 'no token');
  assert.equal((await login(s.phone, 'wrong-password-1')).status, 401, 'wrong password stays a generic failure');
  // a staff-side by-customer view shows the pending state
  const view = await api('GET', `/customer-portal/accounts/by-customer/${s.customer.id}`, { token: w.tokens.gudoomiye });
  assert.equal(view.status, 200);
  assert.equal(view.data.status, 'pending_activation');
  assert.equal(view.data.activation_locked, false);
});

test('activation success logs in; afterwards a normal login works', async () => {
  const w = await setupWorld();
  const s = await approvedSignup(w);
  const bad = await activate(s.phone, s.code, 'wrong-password-1');
  assert.equal(bad.status, 401, 'password is checked first');
  const ok = await activate(s.phone, s.code);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.data.token);
  assert.equal(ok.data.customer.id, s.customer.id);
  const me = await api('GET', '/customer-portal/me', { headers: { Authorization: 'Bearer ' + ok.data.token } });
  assert.equal(me.status, 200);
  const acct = (await db.query('SELECT * FROM customer_portal_accounts WHERE id = $1', [s.acct.id])).rows[0];
  assert.equal(acct.status, 'active');
  assert.ok(acct.activated_at);
  assert.equal(acct.activation_code_hash, null);
  assert.equal((await login(s.phone)).status, 200);
  assert.equal((await activate(s.phone, s.code)).status, 401, 'a used code cannot be replayed');
});

test('wrong codes: attempts counted, 5th locks the account; even the right code is then refused', async () => {
  const w = await setupWorld();
  const s = await approvedSignup(w);
  const wrong = wrongOf(s.code);
  for (let i = 1; i <= 4; i++) {
    const r = await activate(s.phone, wrong);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'ACTIVATION_CODE_INVALID');
    assert.equal(r.body.error.attempts_left, 5 - i);
  }
  const fifth = await activate(s.phone, wrong);
  assert.equal(fifth.status, 403);
  assert.equal(fifth.body.error.code, 'ACTIVATION_LOCKED');
  const right = await activate(s.phone, s.code);
  assert.equal(right.body.error.code, 'ACTIVATION_LOCKED', 'locked until staff regenerate');
  assert.equal((await login(s.phone)).body.error.activation_status, 'locked');
  assert.equal((await api('GET', `/customer-portal/accounts/by-customer/${s.customer.id}`, { token: w.tokens.admin })).data.activation_locked, true);
  assert.equal((await activate(s.phone, '12a456')).status, 400, 'malformed code is a validation error');
});

test('regenerate invalidates the old code, resets attempts and unlocks; audited without the code', async () => {
  const w = await setupWorld();
  const s = await approvedSignup(w);
  for (let i = 0; i < 5; i++) await activate(s.phone, wrongOf(s.code));
  const g = await api('POST', `/customer-portal/accounts/${s.acct.id}/activation-code`, { token: w.tokens.gudoomiye, body: {} });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  const fresh = g.data.activation_code;
  assert.match(fresh, /^\d{6}$/);
  if (fresh !== s.code) {
    const old = await activate(s.phone, s.code);
    assert.equal(old.body.error.code, 'ACTIVATION_CODE_INVALID', 'old code no longer works');
  }
  const ok = await activate(s.phone, fresh);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const aud = await db.query(`SELECT actor_username, after_data::text AS t FROM v2_audit_log WHERE action = 'portal_account.activation_code_regenerated' AND entity_id = $1`, [s.acct.id]);
  assert.equal(aud.rows.length, 1);
  assert.equal(aud.rows[0].actor_username, 't_gudoomiye');
  assert.ok(!aud.rows[0].t.includes(fresh));
  // an active account cannot get a code
  const again = await api('POST', `/customer-portal/accounts/${s.acct.id}/activation-code`, { token: w.tokens.admin, body: {} });
  assert.equal(again.status, 409);
});

test('expired code: clear message; staff regenerate fixes it', async () => {
  const w = await setupWorld();
  const s = await approvedSignup(w);
  await db.query(`UPDATE customer_portal_accounts SET activation_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [s.acct.id]);
  const r = await activate(s.phone, s.code);
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'ACTIVATION_EXPIRED');
  assert.match(r.body.error.message, /expired/i);
  assert.equal((await login(s.phone)).body.error.activation_status, 'expired');
  const g = await api('POST', `/customer-portal/accounts/${s.acct.id}/activation-code`, { token: w.tokens.admin, body: {} });
  assert.equal(g.status, 200);
  assert.equal((await activate(s.phone, g.data.activation_code)).status, 200);
});

test('RBAC / scope: zone accountant, cashier, other-district and zoneless gudoomiye cannot regenerate; re-enable never bypasses the code', async () => {
  const w = await setupWorld();
  const s = await approvedSignup(w);
  const url = `/customer-portal/accounts/${s.acct.id}/activation-code`;
  assert.equal((await api('POST', url, { token: w.tokens.accountant, body: {} })).status, 403);
  assert.equal((await api('POST', url, { token: w.tokens.cashier, body: {} })).status, 403);
  await insertUser('t_pa_gud_b', 'gudoomiye', w.zoneB.name);
  assert.equal((await api('POST', url, { token: await tokenFor('t_pa_gud_b'), body: {} })).status, 403, 'other district');
  await insertUser('t_pa_gud_none', 'gudoomiye', null);
  const zoneless = await tokenFor('t_pa_gud_none');
  assert.equal((await api('POST', url, { token: zoneless, body: {} })).status, 403, 'zoneless fails closed');
  assert.equal((await api('GET', `/customer-portal/accounts/by-customer/${s.customer.id}`, { token: zoneless })).status, 403);
  assert.equal((await api('GET', `/customer-portal/accounts/by-customer/${s.customer.id}`, { token: await tokenFor('t_pa_gud_b') })).status, 403);
  // admin disable -> enable puts a never-activated signup account back to pending
  assert.equal((await api('PUT', `/customer-portal/accounts/${s.acct.id}/disable`, { token: w.tokens.admin })).status, 200);
  const en = await api('PUT', `/customer-portal/accounts/${s.acct.id}/enable`, { token: w.tokens.admin });
  assert.equal(en.status, 200);
  assert.equal(en.data.status, 'pending_activation');
  assert.equal((await login(s.phone)).body.error.code, 'ACTIVATION_REQUIRED');
});

test('existing and admin-created accounts are unaffected (active immediately, no code)', async () => {
  const w = await setupWorld();
  // legacy row as it exists in production today
  const c1 = await api('POST', '/customers', { token: w.tokens.admin, body: { customer_type: 'residential', name: 'Legacy Portal ' + stamp, phone: uniqPhone(), zone_id: w.zoneA.id, door_number: door(), fee: 5 } });
  assert.equal(c1.status, 201);
  await db.query(`INSERT INTO customer_portal_accounts (customer_id, password_hash, status) VALUES ($1,$2,'active')`, [c1.data.id, await bcrypt.hash(PASSWORD, 4)]);
  assert.equal((await login(c1.data.phone, PASSWORD)).status, 200);
  // admin-created via POST /customer-portal/accounts
  const c2 = await api('POST', '/customers', { token: w.tokens.admin, body: { customer_type: 'residential', name: 'Admin Portal ' + stamp, phone: uniqPhone(), zone_id: w.zoneA.id, door_number: door(), fee: 5 } });
  const acc = await api('POST', '/customer-portal/accounts', { token: w.tokens.admin, body: { customer_id: c2.data.id, initial_password: 'Initial-pass-9' } });
  assert.equal(acc.status, 201);
  assert.equal(acc.data.status, 'active');
  assert.equal(acc.data.activation_code, undefined);
  assert.equal((await login(c2.data.phone, 'Initial-pass-9')).status, 200);
  const row = (await db.query('SELECT activation_code_hash, activation_attempts FROM customer_portal_accounts WHERE id = $1', [acc.data.id])).rows[0];
  assert.deepEqual([row.activation_code_hash, row.activation_attempts], [null, 0]);
  // disable -> enable of an ordinary account still re-activates it
  await api('PUT', `/customer-portal/accounts/${acc.data.id}/disable`, { token: w.tokens.admin });
  assert.equal((await api('PUT', `/customer-portal/accounts/${acc.data.id}/enable`, { token: w.tokens.admin })).data.status, 'active');
  assert.equal((await api('POST', `/customer-portal/accounts/${acc.data.id}/activation-code`, { token: w.tokens.admin, body: {} })).status, 409);
});
