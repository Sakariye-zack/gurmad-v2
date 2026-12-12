// Review fix round — cashout statement hardening.
//  P2-9  a merchant statement is never uploaded by the cashout's cashier or
//        the Head of Cashiers who prepared it (403); the detail shows who
//        uploaded each attachment.
//  P2-10 voiding the LAST statement of an approved cashout that needed one
//        is refused (409) unless the admin gives override_reason (audited);
//        the void locks the cashout row.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, db, setupWorld, createInvoice, insertUser, tokenFor } = require('./helpers');

const BASE = process.env.TEST_BASE;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const iso = (ms) => new Date(ms).toISOString();
const rnd = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
async function upload(path, token, fields) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'statement.png');
  const res = await fetch(BASE + '/api/v2' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form });
  let body = null; try { body = await res.json(); } catch (_) { /* none */ }
  return { status: res.status, body };
}
const del = async (token, path, body) => {
  const res = await fetch(BASE + '/api/v2' + path, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch (_) { /* none */ }
  return { status: res.status, body: json };
};

async function zaadCashout(w, name) {
  const id = await insertUser(name, 'cashier', w.zoneA.name);
  const tok = await tokenFor(name);
  const start = iso(Date.now() - 60 * 1000);
  const inv = await createInvoice(tok, w.custA, 6);
  const p = await api('POST', '/payments', { token: tok, body: { invoice_id: inv.id, amount: 5, currency: 'USD', method: 'zaad', reference_code: `ZST${rnd()}` } });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const co = await api('POST', '/cashouts', { token: w.tokens.head, body: { zone_id: w.zoneA.id, cashier_id: id, period_start: start, period_end: iso(Date.now() + 30000),
    cash_count: {}, electronic_confirm: { USD: { zaad: { confirmed_ids: [p.data.id] } } } } });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  await db.query("INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, uploaded_by, kind) VALUES ($1,'signed_cashout_form','s.pdf','x/s.pdf',$2,'signed')", [co.data.id, w.ids.t_head]);
  return { co: co.data, cashier: { id, tok } };
}

test('P2-9 the cashier / preparing head cannot upload the statement; another approver can; uploader shown', async () => {
  const w = await setupWorld();
  const { co, cashier } = await zaadCashout(w, 't_rfs_a');
  const path = `/cashouts/${co.id}/attachments`;
  const head = await upload(path, w.tokens.head, { document_type: 'merchant_statement' });
  assert.equal(head.status, 403);
  assert.equal(head.body.error.code, 'STATEMENT_UPLOADER_CONFLICT');
  const own = await upload(path, cashier.tok, { document_type: 'merchant_statement' });
  // Phase 2: a cashier only sees level-1 handovers he received, so another cashier's level-2 cashout is simply 404 for him (403 before).
  assert.ok([403, 404].includes(own.status), `cashier refused (${own.status})`);
  // the head may still upload other documents
  assert.equal((await upload(path, w.tokens.head, { document_type: 'other' })).status, 201);
  const ok = await upload(path, w.tokens.gudoomiye, { document_type: 'merchant_statement' });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const d = await api('GET', `/cashouts/${co.id}`, { token: w.tokens.admin });
  const st = d.data.attachments.find((a) => a.kind === 'statement');
  assert.equal(st.uploaded_by_name, 't_gudoomiye');
  assert.equal(st.uploaded_by_role, 'gudoomiye');
});

test('P2-10 the last statement of an approved cashout cannot be voided without an audited override', async () => {
  const w = await setupWorld();
  const { co } = await zaadCashout(w, 't_rfs_b');
  const up = await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'merchant_statement' });
  assert.equal(up.status, 201);
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).status, 200);
  const path = `/cashouts/${co.id}/attachments/${up.body.data.id}`;
  const r1 = await del(w.tokens.admin, path, { reason: 'wrong file' });
  assert.equal(r1.status, 409);
  assert.equal(r1.body.error.code, 'STATEMENT_REQUIRED');
  assert.equal((await del(w.tokens.admin, path, { reason: 'wrong file', override_reason: 'short' })).status, 409);
  // with a second statement the first may go freely
  const up2 = await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'merchant_statement' });
  assert.equal((await del(w.tokens.admin, path, { reason: 'duplicate' })).status, 200);
  const path2 = `/cashouts/${co.id}/attachments/${up2.body.data.id}`;
  assert.equal((await del(w.tokens.admin, path2, { reason: 'x' })).status, 409, 'now it is the last one');
  const ok = await del(w.tokens.admin, path2, { reason: 'unreadable scan', override_reason: 'Telesom re-sending the statement by email today' });
  assert.equal(ok.status, 200);
  const aud = await db.query(`SELECT after_data FROM v2_audit_log WHERE action = 'cashout.statement_void_override' AND entity_id = $1`, [co.id]);
  assert.equal(aud.rows.length, 1);
  assert.equal(aud.rows[0].after_data.override_reason, 'Telesom re-sending the statement by email today');
  // non-admins cannot delete attachments at all (role-forbidden: 403)
  assert.equal((await del(w.tokens.gudoomiye, path2, { reason: 'x', override_reason: 'xxxxxxxxxxxx' })).status, 403);
});

test('P2-10 a pending cashout\'s statement can be voided (the approval gate simply applies again)', async () => {
  const w = await setupWorld();
  const { co } = await zaadCashout(w, 't_rfs_c');
  const up = await upload(`/cashouts/${co.id}/attachments`, w.tokens.admin, { document_type: 'merchant_statement' });
  assert.equal((await del(w.tokens.admin, `/cashouts/${co.id}/attachments/${up.body.data.id}`, { reason: 'wrong cashout' })).status, 200);
  assert.equal((await api('PUT', `/cashouts/${co.id}/approve`, { token: w.tokens.gudoomiye, body: {} })).body.error.code, 'STATEMENT_REQUIRED');
});
