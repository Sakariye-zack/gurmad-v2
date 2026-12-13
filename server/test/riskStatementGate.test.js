// Risk fix 7 — statement gate for manually recorded electronic payments.
// A cashout containing manual ZAAD/eDahab payments cannot be APPROVED until
// a merchant statement (attachment kind 'statement') is attached, unless an
// ADMIN supplies an audited override_reason (>= 10 chars). Creation is never
// blocked; cashouts without manual electronic payments are unaffected.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor, confirmDual, approveL2, approveL2Strict } = require('./helpers');

const iso = (ms) => new Date(ms).toISOString();
const rnd = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const magicPhone = () => `069901${String(Date.now()).slice(-4)}`;

async function mkCashier(name, w) {
  const id = await insertUser(name, 'cashier', w.zoneA.name);
  return { id, token: await tokenFor(name) };
}
async function pay(c, w, amount, method, extra = {}) {
  const inv = await createInvoice(c.token, w.custA, amount + 1);
  const ref = method === 'zaad' || method === 'edahab' ? { reference_code: `${method.toUpperCase()}${rnd()}` } : {};
  const r = await api('POST', '/payments', { token: c.token, body: { invoice_id: inv.id, amount, currency: 'USD', method, ...ref, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}
// Create a pending cashout for the cashier's payments since `start`, with an
// exact count (every manual electronic payment ticked), plus a signed form.
async function cashout(w, c, start) {
  const end = iso(Date.now() + 30 * 1000);
  const q = `cashier_id=${c.id}&period_start=${encodeURIComponent(start)}&period_end=${encodeURIComponent(end)}`;
  const p = (await api('GET', `/cashouts/reconciliation-preview?${q}`, { token: w.tokens.head })).data;
  const b = p.breakdown.currencies;
  const cash_count = {};
  for (const cur of ['USD', 'SLSH']) cash_count[cur] = { mode: 'manual', total: b[cur].cash.expected, remark: 'counted' };
  const electronic_confirm = {};
  for (const e of p.electronic || []) {
    if (e.gateway_verified) continue;
    const cur = e.currency === 'SLSH' ? 'SLSH' : 'USD';
    electronic_confirm[cur] = electronic_confirm[cur] || {};
    (electronic_confirm[cur][e.method] = electronic_confirm[cur][e.method] || { confirmed_ids: [] }).confirmed_ids.push(e.id);
  }
  const co = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: c.id, period_start: start, period_end: end, cash_count, electronic_confirm } });
  assert.equal(co.status, 201, 'creation is never blocked by the statement gate: ' + JSON.stringify(co.body));
  await db.query("INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, uploaded_by, kind) VALUES ($1,'signed_cashout_form','s.pdf','x/s.pdf',$2,'signed')", [co.data.id, w.ids.t_head]);
  return co.data;
}
const approve = (token, id, body = {}) => approveL2Strict(token, id, body);

test('manual ZAAD/eDahab: approve refused with 409 STATEMENT_REQUIRED until a statement is attached', async () => {
  const w = await setupWorld();
  const c = await mkCashier('t_sg_a', w);
  const start = iso(Date.now() - 60 * 1000);
  await pay(c, w, 5, 'cash');
  await pay(c, w, 3, 'zaad');
  await pay(c, w, 2, 'edahab');
  const co = await cashout(w, c, start);
  const d = await api('GET', `/cashouts/${co.id}`, { token: w.tokens.gudoomiye });
  assert.deepEqual([d.data.statement_required, d.data.statement_count], [true, 0]);

  const r = await approve(w.tokens.gudoomiye, co.id);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'STATEMENT_REQUIRED');
  assert.equal((await db.query('SELECT status FROM cashouts WHERE id = $1', [co.id])).rows[0].status, 'pending');

  // A voided statement does not count.
  const att = await db.query("INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, uploaded_by, kind, voided_at) VALUES ($1,'merchant_statement','st.pdf','x/st.pdf',$2,'statement',NOW()) RETURNING id", [co.id, w.ids.t_head]);
  assert.ok(att.rows[0].id);
  assert.equal((await approve(w.tokens.gudoomiye, co.id)).body.error.code, 'STATEMENT_REQUIRED');

  await db.query("INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, uploaded_by, kind) VALUES ($1,'merchant_statement','st.pdf','x/st.pdf',$2,'statement')", [co.id, w.ids.t_head]);
  const ok = await approve(w.tokens.gudoomiye, co.id);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.data.status, 'approved');
});

test('admin override: reason >= 10 chars, audited as cashout.statement_override; non-admin cannot override', async () => {
  const w = await setupWorld();
  const c = await mkCashier('t_sg_b', w);
  const start = iso(Date.now() - 60 * 1000);
  await pay(c, w, 4, 'zaad');
  const co = await cashout(w, c, start);

  const gud = await approve(w.tokens.gudoomiye, co.id, { override_reason: 'Statement emailed later by Telesom' });
  assert.equal(gud.status, 403);
  assert.equal(gud.body.error.code, 'STATEMENT_OVERRIDE_ADMIN_ONLY');
  const short = await approve(w.tokens.admin, co.id, { override_reason: 'too short' });
  assert.equal(short.status, 400);
  const blank = await approve(w.tokens.admin, co.id, { override_reason: '   ' });
  assert.equal(blank.body.error.code, 'STATEMENT_REQUIRED', 'blank reason = no override');

  const reason = 'Merchant portal down; statement checked by phone with Telesom';
  const ok = await approve(w.tokens.admin, co.id, { override_reason: reason });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const audit = await db.query(`SELECT actor_username, after_data FROM v2_audit_log WHERE action = 'cashout.statement_override' AND entity_id = $1`, [co.id]);
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].actor_username, 't_admin');
  const after = typeof audit.rows[0].after_data === 'string' ? JSON.parse(audit.rows[0].after_data) : audit.rows[0].after_data;
  assert.equal(after.override_reason, reason);
});

test('maker-checker and needs_admin still apply before the gate', async () => {
  const w = await setupWorld();
  const c = await mkCashier('t_sg_c', w);
  const start = iso(Date.now() - 60 * 1000);
  await pay(c, w, 6, 'edahab');
  const co = await cashout(w, c, start);
  // the Head of Cashiers who prepared it can never approve, override or not
  assert.equal((await approve(w.tokens.head, co.id, { override_reason: 'I am the preparer of this one' })).status, 403);
  await db.query('UPDATE cashouts SET needs_admin = TRUE WHERE id = $1', [co.id]);
  const g = await approve(w.tokens.gudoomiye, co.id);
  assert.equal(g.body.error.code, 'NEEDS_ADMIN_APPROVAL');
});

test('cashouts without manual electronic payments are unaffected (cash only; gateway ZAAD only)', async () => {
  const w = await setupWorld();
  const c1 = await mkCashier('t_sg_cash', w);
  const s1 = iso(Date.now() - 60 * 1000);
  await pay(c1, w, 9, 'cash');
  const co1 = await cashout(w, c1, s1);
  assert.equal((await api('GET', `/cashouts/${co1.id}`, { token: w.tokens.gudoomiye })).data.statement_required, false);
  // both confirmations complete a balanced cash-only cashout by themselves (no approver step)
  assert.equal((await approveL2(w.tokens.gudoomiye, co1.id)).status, 200);

  const c2 = await mkCashier('t_sg_gw', w);
  const s2 = iso(Date.now() - 60 * 1000);
  const inv = await createInvoice(c2.token, w.custA, 8);
  const gw = await api('POST', '/payments/zaad-request', { token: c2.token, body: { invoice_id: inv.id, phone: magicPhone(), amount: 7, currency: 'USD' } });
  assert.equal(gw.status, 201, JSON.stringify(gw.body));
  const co2 = await cashout(w, c2, s2);
  assert.equal((await api('GET', `/cashouts/${co2.id}`, { token: w.tokens.gudoomiye })).data.statement_required, false, 'gateway-confirmed ZAAD needs no statement');
  assert.equal((await approveL2(w.tokens.gudoomiye, co2.id)).status, 200);
});
