const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { api, db, setupWorld, tokenFor, createInvoice, PASSWORD } = require('./helpers');

// Allowed sets are the requireRole() lists these routes had BEFORE the switch to
// requirePermission (docs/superpowers/specs/permissions-inventory.csv). A change in any
// cell is a behaviour change and must be deliberate.
const OPERATIONAL = ['admin', 'gudoomiye', 'accountant'];
const COLLECTOR_PERF = ['admin', 'gudoomiye', 'accountant', 'collector'];
const FINANCIAL = ['admin', 'gudoomiye', 'accountant', 'head', 'cashier'];
const DOCS_VIEW = ['admin', 'gudoomiye', 'accountant', 'head', 'cashier'];
const ALL = ['admin', 'gudoomiye', 'accountant', 'head', 'cashier', 'collector'];
const P = '?period=today';

const GETS = [
  ['/documents', DOCS_VIEW], ['/documents/999999', DOCS_VIEW], ['/documents/999999/file', DOCS_VIEW],
  ['/hr-reports/headcount', OPERATIONAL], ['/hr-reports/attendance-summary', OPERATIONAL],
  ['/hr-reports/leave-summary', OPERATIONAL], ['/hr-reports/payroll-history', OPERATIONAL],
  ['/hr-reports/payroll-summary', [...OPERATIONAL, 'head']], ['/hr-reports/payroll-by-zone', ['admin']],
  ...['executive-summary', 'zone-performance', 'truck-performance', 'collection-history', 'groups/999999/summary', 'groups/999999/collector-performance']
    .map((p) => [`/reports/${p}${P}`, OPERATIONAL]),
  [`/reports/collector-performance${P}`, COLLECTOR_PERF], [`/reports/collector-performance/999999/daily${P}`, COLLECTOR_PERF],
  ...['revenue', 'invoices-summary', 'payments-summary', 'debts-summary', 'cashout-summary', 'financial-summary']
    .map((p) => [`/reports/${p}${P}`, FINANCIAL]),
  [`/reports/collector-performance/export.csv${P}`, COLLECTOR_PERF], [`/reports/collectors/export.csv${P}`, COLLECTOR_PERF],
  [`/reports/collector-daily/export.csv${P}&employee_id=999999`, COLLECTOR_PERF],
  [`/reports/zone-performance/export.csv${P}`, OPERATIONAL], [`/reports/collection-history/export.csv${P}`, OPERATIONAL],
  [`/reports/invoices-summary/export.csv${P}`, FINANCIAL], [`/reports/payments-summary/export.csv${P}`, FINANCIAL],
  [`/reports/debts-summary/export.csv${P}`, FINANCIAL],
  [`/dashboard/summary${P}`, ALL], ['/dashboard/charts', OPERATIONAL],
  ['/dashboard/operations-today', ['admin', 'gudoomiye']], ['/dashboard/setup-health', ['admin', 'gudoomiye']],
];
// Harmless invalid writes: only 403-vs-not-403 is asserted (validation fails before any change).
const WRITES = [
  ['POST', '/documents', ['admin', 'gudoomiye']], ['PUT', '/documents/abc', ['admin', 'gudoomiye']],
  ['POST', '/documents/abc/replace', ['admin', 'gudoomiye']],
  ['PUT', '/documents/abc/archive', ['admin']], ['PUT', '/documents/abc/restore', ['admin']], ['PUT', '/documents/abc/void', ['admin']],
];

async function check(method, path, allowed, tokens, failures) {
  for (const role of ALL) {
    const r = await api(method, path, { token: tokens[role], body: method === 'GET' ? undefined : {} });
    // A collector may only read its OWN days: another id is 403 by the own-data rule (unchanged), not by the gate.
    if (role === 'collector' && /daily/.test(path)) continue;
    const wantDenied = !allowed.includes(role);
    if ((r.status === 403) !== wantDenied) failures.push(`${role} ${method} ${path}: expected ${wantDenied ? '403' : 'not 403'}, got ${r.status}`);
    assert.notEqual(r.status, 401);
    assert.notEqual(r.status, 500, `${role} ${method} ${path} must not 500`);
  }
}

test('equivalence: documents / hr_reports / reports / dashboard answer exactly as the old requireRole lists did', async () => {
  const w = await setupWorld();
  const failures = [];
  for (const [path, allowed] of GETS) await check('GET', path, allowed, w.tokens, failures);
  for (const [m, path, allowed] of WRITES) await check(m, path, allowed, w.tokens, failures);
  assert.deepEqual(failures, []);
});

async function customRoleUser(key, permissionKeys, zoneName) {
  const role = await db.query(`INSERT INTO roles (key, label, is_system) VALUES ($1,$2,FALSE)
                               ON CONFLICT (key) DO UPDATE SET label = EXCLUDED.label RETURNING id`, [key, key]);
  const roleId = role.rows[0].id;
  await db.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
  for (const k of permissionKeys) {
    const r = await db.query(`INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE key = $2`, [roleId, k]);
    assert.equal(r.rowCount, 1, `permission ${k} must exist`);
  }
  const hash = await bcrypt.hash(PASSWORD, 4);
  const username = `u_${key}`;
  await db.query(`INSERT INTO v2_users (username, password_hash, full_name, role, role_id, zone, is_active, auth_source)
                  VALUES ($1,$2,$1,$3,$4,$5,TRUE,'v2')
                  ON CONFLICT (username) DO UPDATE SET role = EXCLUDED.role, role_id = EXCLUDED.role_id, zone = EXCLUDED.zone`,
                 [username, hash, key, roleId, zoneName]);
  return { token: await tokenFor(username), roleId };
}

const status = async (path, token, method = 'GET') => (await api(method, path, { token, body: method === 'GET' ? undefined : {} })).status;

test('custom role: each new key opens only its own endpoints', async () => {
  const w = await setupWorld();
  const cases = [
    ['documents.view', ['/documents'], ['/hr-reports/headcount', `/reports/revenue${P}`, '/dashboard/charts']],
    ['hr_reports.view', ['/hr-reports/headcount', '/hr-reports/payroll-history'], ['/hr-reports/payroll-summary', '/hr-reports/payroll-by-zone', '/documents']],
    ['hr_reports.payroll_summary', ['/hr-reports/payroll-summary'], ['/hr-reports/headcount', '/hr-reports/payroll-by-zone']],
    ['hr_reports.payroll_by_zone', ['/hr-reports/payroll-by-zone'], ['/hr-reports/payroll-summary']],
    ['reports.operational', [`/reports/zone-performance${P}`, `/reports/collection-history${P}`], [`/reports/revenue${P}`, `/reports/collector-performance${P}`]],
    ['reports.collector_performance', [`/reports/collector-performance${P}`, `/reports/collectors/export.csv${P}`], [`/reports/zone-performance${P}`, `/reports/revenue${P}`]],
    ['reports.financial', [`/reports/revenue${P}`, `/reports/debts-summary/export.csv${P}`], [`/reports/zone-performance${P}`, `/reports/zone-performance/export.csv${P}`, `/reports/collectors/export.csv${P}`]],
    ['dashboard.summary', [`/dashboard/summary${P}`], ['/dashboard/charts', '/dashboard/operations-today', '/dashboard/setup-health']],
    ['dashboard.charts', ['/dashboard/charts'], [`/dashboard/summary${P}`, '/dashboard/operations-today']],
    ['dashboard.operations', ['/dashboard/operations-today', '/dashboard/setup-health'], ['/dashboard/charts']],
  ];
  for (const [i, [key, open, closed]] of cases.entries()) {
    const { token } = await customRoleUser(`cb2_${i}`, [key], w.zoneA.name);
    for (const p of open) assert.notEqual(await status(p, token), 403, `${key} must open ${p}`);
    for (const p of [...closed, '/audit', '/users']) assert.equal(await status(p, token), 403, `${key} must not open ${p}`);
  }
});

test('custom role: documents write / archive / void keys gate their own writes', async () => {
  const w = await setupWorld();
  const { token } = await customRoleUser('cust_b2_docs_write', ['documents.write'], w.zoneA.name);
  assert.notEqual(await status('/documents', token, 'POST'), 403);
  assert.notEqual(await status('/documents/abc', token, 'PUT'), 403);
  for (const p of ['/documents/abc/archive', '/documents/abc/restore', '/documents/abc/void']) assert.equal(await status(p, token, 'PUT'), 403);
  const arch = await customRoleUser('cust_b2_docs_arch', ['documents.archive'], w.zoneA.name);
  assert.notEqual(await status('/documents/abc/archive', arch.token, 'PUT'), 403);
  assert.notEqual(await status('/documents/abc/restore', arch.token, 'PUT'), 403);
  assert.equal(await status('/documents/abc/void', arch.token, 'PUT'), 403);
  assert.equal(await status('/documents', arch.token, 'POST'), 403);
});

test('custom role: removing the permission closes the door on the very next request', async () => {
  const w = await setupWorld();
  const { token, roleId } = await customRoleUser('cust_b2_toggle', ['reports.financial'], w.zoneA.name);
  assert.notEqual(await status(`/reports/revenue${P}`, token), 403);
  await db.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
  assert.equal(await status(`/reports/revenue${P}`, token), 403);
  assert.equal(await status(`/reports/invoices-summary/export.csv${P}`, token), 403);
});

test('custom role in zone A cannot see zone B data (reports + dashboard + documents)', async () => {
  const w = await setupWorld();
  const invA = await createInvoice(w.tokens.admin, w.custA, 11);
  const invB = await createInvoice(w.tokens.admin, w.custB, 13);
  const { token } = await customRoleUser('cust_b2_scope', ['reports.financial', 'reports.operational', 'dashboard.summary', 'dashboard.charts', 'documents.view', 'documents.write', 'documents.archive'], w.zoneA.name);

  const list = await api('GET', `/reports/invoices-summary?period=this_month&limit=500`, { token });
  assert.equal(list.status, 200);
  const nums = JSON.stringify(list.data);
  assert.ok(nums.includes(invA.invoice_number), 'zone A invoice visible');
  assert.ok(!nums.includes(invB.invoice_number), 'zone B invoice must not be visible');
  const csv = await fetch(`${process.env.TEST_BASE}/api/v2/reports/invoices-summary/export.csv?period=this_month`, { headers: { Authorization: 'Bearer ' + token } });
  const csvText = await csv.text();
  assert.equal(csv.status, 200);
  assert.ok(csvText.includes(invA.invoice_number) && !csvText.includes(invB.invoice_number));

  const dash = await api('GET', '/dashboard/summary?period=this_month', { token });
  assert.equal(dash.status, 200);
  const zones = (dash.data.zonePerformance || []).map((z) => z.zone_id);
  assert.ok(zones.every((id) => id === w.zoneA.id), `dashboard zone rows must be only zone A, got ${zones}`);

  // Documents: a company-wide doc and a zone B doc are invisible and unmodifiable.
  const mk = async (zoneId) => {
    const fo = await db.query(`INSERT INTO file_objects (storage_key, original_filename, display_filename, mime_type, extension, file_size, checksum_sha256, created_by)
      VALUES ($1,'a.pdf','a.pdf','application/pdf','.pdf',1,'x',$2) RETURNING id`, [`k-${Math.random()}`, w.ids.t_head]);
    return (await db.query(`INSERT INTO documents (title, category, current_file_object_id, zone_id, created_by) VALUES ('b2 doc','other',$1,$2,$3) RETURNING id`, [fo.rows[0].id, zoneId, w.ids.t_head])).rows[0].id;
  };
  const docB = await mk(w.zoneB.id); const docNull = await mk(null); const docA = await mk(w.zoneA.id);
  const docs = (await api('GET', '/documents', { token })).data.map((d) => d.id);
  assert.ok(docs.includes(docA) && !docs.includes(docB) && !docs.includes(docNull));
  for (const id of [docB, docNull]) {
    assert.equal(await status(`/documents/${id}`, token), 403);
    assert.equal(await status(`/documents/${id}/archive`, token, 'PUT'), 403);
  }
  assert.equal(await status(`/documents/${docA}/archive`, token, 'PUT'), 200);
  assert.equal((await db.query('SELECT status FROM documents WHERE id=$1', [docB])).rows[0].status, 'active');
});

test('custom role with no zone gets empty data, never an error or company-wide numbers', async () => {
  const w = await setupWorld();
  await createInvoice(w.tokens.admin, w.custA, 7);
  const { token } = await customRoleUser('cust_b2_nozone', ['reports.financial', 'dashboard.summary', 'dashboard.charts', 'dashboard.operations', 'documents.view'], null);
  const inv = await api('GET', '/reports/invoices-summary?period=this_month', { token });
  assert.equal(inv.status, 200);
  assert.equal(JSON.stringify(inv.data).includes('INV'), false, 'no invoice rows for a role without a zone');
  for (const p of ['/dashboard/summary?period=this_month', '/dashboard/charts', '/dashboard/operations-today', '/dashboard/setup-health', '/documents']) {
    const s = await status(p, token);
    assert.equal(s, 200, `${p} should answer 200 with empty data, got ${s}`);
  }
  assert.deepEqual((await api('GET', '/documents', { token })).data, []);
});
