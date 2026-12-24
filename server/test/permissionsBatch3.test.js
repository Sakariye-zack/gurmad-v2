const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { api, db, setupWorld, tokenFor, PASSWORD } = require('./helpers');

// Allowed sets are the requireRole() lists these routes had BEFORE the switch to
// requirePermission (docs/superpowers/specs/permissions-inventory.csv at 38ea71f). A change in
// any cell is a behaviour change and must be deliberate.
const ALL = ['admin', 'gudoomiye', 'accountant', 'head', 'cashier', 'collector'];
const A = ['admin'];
const AG = ['admin', 'gudoomiye'];
const HR_VIEW = ['admin', 'gudoomiye', 'accountant'];
const PAY_VIEW = ['admin', 'gudoomiye', 'accountant', 'head'];
const FLEET_VIEW = ['admin', 'gudoomiye', 'accountant', 'cashier', 'collector'];
const GRP_VIEW = ['admin', 'gudoomiye', 'accountant', 'collector'];
const N = 999999;

// Identity-dependent endpoints are NOT in the matrix (they were never role-gated): /employees/me,
// /employees/:id/effective-status, /attendance/me, /leave-requests/me (GET+POST), /leave-requests/:id/cancel,
// /payroll-records/me, GET /leave-types, GET /zones, GET /zones/:id. They answer by "whose record is it".
const GETS = [
  ['/employees', HR_VIEW], [`/employees/${N}`, HR_VIEW], ['/attendance', HR_VIEW], ['/leave-requests', HR_VIEW],
  ['/payroll-periods', PAY_VIEW], [`/payroll-periods/${N}`, PAY_VIEW], ['/payroll-records', PAY_VIEW], [`/payroll-records/${N}`, PAY_VIEW],
  ['/trucks', FLEET_VIEW], [`/trucks/${N}`, FLEET_VIEW], [`/trucks/${N}/photo`, FLEET_VIEW], [`/trucks/${N}/trips`, FLEET_VIEW],
  [`/trucks/${N}/assignments`, FLEET_VIEW], [`/trucks/${N}/summary`, FLEET_VIEW],
  ['/fleet/overview', FLEET_VIEW], ['/fleet/maintenance', FLEET_VIEW], [`/fleet/maintenance/${N}`, FLEET_VIEW], [`/fleet/maintenance/${N}/receipt`, FLEET_VIEW],
  ['/fleet/fuel', FLEET_VIEW], ['/fleet/fuel.csv', FLEET_VIEW], [`/fleet/fuel/${N}`, FLEET_VIEW], [`/fleet/fuel/${N}/revisions`, FLEET_VIEW],
  [`/fleet/fuel/${N}/receipt`, FLEET_VIEW], ['/fleet/expiry', FLEET_VIEW],
  ['/groups', GRP_VIEW], ['/groups/summary', GRP_VIEW], [`/groups/${N}`, GRP_VIEW], [`/groups/${N}/customers`, GRP_VIEW], [`/groups/${N}/eligible-customers`, GRP_VIEW],
  ['/group-zones', GRP_VIEW], [`/group-zones/${N}`, GRP_VIEW], ['/routes', GRP_VIEW], [`/routes/${N}`, GRP_VIEW],
];
// Harmless invalid writes (validation or a missing record answers before anything changes): only 403-vs-not-403 is asserted.
const WRITES = [
  ['POST', '/employees', AG], ['PUT', `/employees/${N}`, AG], ['PUT', `/employees/${N}/status`, AG], ['PUT', `/employees/${N}/reschedule-permission`, A],
  ['POST', '/attendance', AG], ['POST', `/attendance/${N}/correct`, AG],
  ['POST', '/leave-types', A], ['PUT', `/leave-types/${N}/status`, A],
  ['POST', '/leave-requests', AG], ['PUT', `/leave-requests/${N}/status`, AG],
  ['POST', '/payroll-periods', A], ['PUT', `/payroll-periods/${N}/status`, A], ['POST', `/payroll-periods/${N}/generate`, A], ['DELETE', `/payroll-periods/${N}`, A],
  ['POST', `/payroll-records/${N}/items`, A], ['DELETE', `/payroll-records/${N}/items/1`, A], ['POST', `/payroll-records/${N}/settle`, ['admin', 'head']],
  ['POST', `/payroll-records/${N}/reverse`, A],
  ['POST', '/trucks', AG], ['PUT', `/trucks/${N}`, AG], ['PUT', `/trucks/${N}/status`, AG], ['PUT', `/trucks/${N}/renew`, AG], ['POST', `/trucks/${N}/photo`, AG],
  ['POST', '/fleet/maintenance', AG], ['PUT', `/fleet/maintenance/${N}/status`, AG], ['POST', `/fleet/maintenance/${N}/receipt`, AG],
  ['POST', '/fleet/fuel', AG], ['PUT', `/fleet/fuel/${N}`, AG], ['POST', `/fleet/fuel/${N}/receipt`, AG], ['PUT', `/fleet/fuel/${N}/currency`, A],
  ['POST', '/zones', A], ['PUT', `/zones/${N}`, A],
  ['POST', '/groups', AG], ['PUT', `/groups/${N}`, AG], ['POST', '/group-zones', AG], ['PUT', `/group-zones/${N}`, AG],
  ['POST', '/routes', AG], ['PUT', `/routes/${N}`, AG],
];

async function check(method, path, allowed, tokens, failures) {
  for (const role of ALL) {
    const r = await api(method, path, { token: tokens[role], body: method === 'GET' ? undefined : {} });
    const wantDenied = !allowed.includes(role);
    if ((r.status === 403) !== wantDenied) failures.push(`${role} ${method} ${path}: expected ${wantDenied ? '403' : 'not 403'}, got ${r.status}`);
    assert.notEqual(r.status, 401);
    assert.notEqual(r.status, 500, `${role} ${method} ${path} must not 500`);
  }
}

test('equivalence: HR / payroll / fleet / master-data routes answer exactly as the old requireRole lists did', async () => {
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

const status = async (method, path, token) => (await api(method, path, { token, body: method === 'GET' ? undefined : {} })).status;
const R = (method, path) => ({ method, path });

test('each new permission key opens only its own endpoints', async () => {
  const w = await setupWorld();
  const cases = [
    ['employees.view', [R('GET', '/employees'), R('GET', `/employees/${N}`)], [R('POST', '/employees'), R('PUT', `/employees/${N}/status`), R('GET', '/attendance')]],
    ['employees.write', [R('POST', '/employees'), R('PUT', `/employees/${N}`), R('PUT', `/employees/${N}/status`)], [R('GET', '/employees'), R('PUT', `/employees/${N}/reschedule-permission`)]],
    ['employees.reschedule_perm', [R('PUT', `/employees/${N}/reschedule-permission`)], [R('POST', '/employees'), R('GET', '/employees')]],
    ['attendance.view', [R('GET', '/attendance')], [R('POST', '/attendance'), R('GET', '/employees')]],
    ['attendance.write', [R('POST', '/attendance'), R('POST', `/attendance/${N}/correct`)], [R('GET', '/attendance'), R('POST', '/employees')]],
    ['leave_requests.view', [R('GET', '/leave-requests')], [R('POST', '/leave-requests'), R('PUT', `/leave-requests/${N}/status`)]],
    ['leave_requests.create', [R('POST', '/leave-requests')], [R('GET', '/leave-requests'), R('PUT', `/leave-requests/${N}/status`)]],
    ['leave_requests.approve', [R('PUT', `/leave-requests/${N}/status`)], [R('POST', '/leave-requests'), R('GET', '/leave-requests')]],
    ['payroll.view', [R('GET', '/payroll-periods'), R('GET', `/payroll-periods/${N}`), R('GET', '/payroll-records')], [R('POST', '/payroll-periods'), R('POST', `/payroll-records/${N}/settle`)]],
    ['payroll_history.view', [R('GET', '/payroll-records'), R('GET', `/payroll-records/${N}`), R('GET', '/payroll-periods')], [R('POST', '/payroll-periods'), R('POST', `/payroll-records/${N}/items`)]],
    ['payroll.settle', [R('POST', `/payroll-records/${N}/settle`)], [R('POST', `/payroll-records/${N}/reverse`), R('POST', `/payroll-records/${N}/items`), R('GET', '/payroll-records')]],
    ['payroll.manage_items', [R('POST', `/payroll-records/${N}/items`), R('DELETE', `/payroll-records/${N}/items/1`)], [R('POST', `/payroll-records/${N}/settle`), R('POST', `/payroll-records/${N}/reverse`)]],
    ['payroll.reverse', [R('POST', `/payroll-records/${N}/reverse`)], [R('POST', `/payroll-records/${N}/settle`), R('POST', `/payroll-records/${N}/items`)]],
    ['trucks.view', [R('GET', '/trucks'), R('GET', `/trucks/${N}`), R('GET', `/trucks/${N}/summary`)], [R('POST', '/trucks'), R('GET', '/fleet/overview'), R('GET', '/fleet/fuel')]],
    ['trucks.write', [R('POST', '/trucks'), R('PUT', `/trucks/${N}`), R('PUT', `/trucks/${N}/renew`)], [R('GET', '/trucks'), R('POST', '/fleet/fuel')]],
    ['fleet.view', [R('GET', '/fleet/overview')], [R('GET', '/trucks'), R('GET', '/fleet/fuel'), R('GET', '/fleet/maintenance'), R('GET', '/fleet/expiry')]],
    ['fleet_maintenance.view', [R('GET', '/fleet/maintenance'), R('GET', `/fleet/maintenance/${N}/receipt`)], [R('POST', '/fleet/maintenance'), R('GET', '/fleet/fuel'), R('GET', `/fleet/fuel/${N}/receipt`)]],
    ['fleet_maintenance.write', [R('POST', '/fleet/maintenance'), R('PUT', `/fleet/maintenance/${N}/status`), R('POST', `/fleet/maintenance/${N}/receipt`)], [R('GET', '/fleet/maintenance'), R('POST', '/fleet/fuel'), R('POST', `/fleet/fuel/${N}/receipt`)]],
    ['fleet_fuel.view', [R('GET', '/fleet/fuel'), R('GET', '/fleet/fuel.csv'), R('GET', `/fleet/fuel/${N}/revisions`)], [R('POST', '/fleet/fuel'), R('GET', '/fleet/maintenance'), R('GET', '/fleet/expiry')]],
    ['fleet_fuel.write', [R('POST', '/fleet/fuel'), R('PUT', `/fleet/fuel/${N}`), R('POST', `/fleet/fuel/${N}/receipt`)], [R('GET', '/fleet/fuel'), R('POST', '/fleet/maintenance'), R('PUT', `/fleet/fuel/${N}/currency`)]],
    ['fleet_fuel.confirm_currency', [R('PUT', `/fleet/fuel/${N}/currency`)], [R('POST', '/fleet/fuel'), R('PUT', `/fleet/fuel/${N}`), R('GET', '/fleet/fuel')]],
    ['fleet_expiry.view', [R('GET', '/fleet/expiry')], [R('GET', '/fleet/fuel'), R('GET', '/fleet/maintenance'), R('GET', '/fleet/overview')]],
    ['zones.manage', [R('PUT', `/zones/${N}`)], [R('POST', '/zones'), R('POST', '/groups')]],
    ['groups.view', [R('GET', '/groups'), R('GET', `/groups/${N}/customers`), R('GET', '/group-zones'), R('GET', `/group-zones/${N}`)], [R('POST', '/groups'), R('POST', '/group-zones'), R('GET', '/routes')]],
    ['groups.write', [R('POST', '/groups'), R('PUT', `/groups/${N}`), R('POST', '/group-zones'), R('PUT', `/group-zones/${N}`)], [R('GET', '/groups'), R('POST', '/routes'), R('PUT', `/routes/${N}`)]],
    ['routes.view', [R('GET', '/routes'), R('GET', `/routes/${N}`)], [R('POST', '/routes'), R('GET', '/groups'), R('GET', '/group-zones')]],
    ['routes.write', [R('POST', '/routes'), R('PUT', `/routes/${N}`)], [R('GET', '/routes'), R('POST', '/groups'), R('POST', '/group-zones')]],
  ];
  for (const [i, [key, open, closed]] of cases.entries()) {
    const { token } = await customRoleUser(`cb3_${i}`, [key], w.zoneA.name);
    for (const c of open) assert.notEqual(await status(c.method, c.path, token), 403, `${key} must open ${c.method} ${c.path}`);
    for (const c of [...closed, R('GET', '/audit'), R('GET', '/users'), R('POST', '/zones')]) {
      assert.equal(await status(c.method, c.path, token), 403, `${key} must not open ${c.method} ${c.path}`);
    }
  }
});

test('custom role: removing the permission closes the door on the very next request', async () => {
  const w = await setupWorld();
  const { token, roleId } = await customRoleUser('cust_b3_toggle', ['trucks.view', 'employees.write'], w.zoneA.name);
  assert.equal(await status('GET', '/trucks', token), 200);
  assert.notEqual(await status('POST', '/employees', token), 403);
  await db.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
  assert.equal(await status('GET', '/trucks', token), 403);
  assert.equal(await status('POST', '/employees', token), 403);
});

// ---------- zone isolation ----------

const sfx = () => Math.random().toString(36).slice(2, 8).toUpperCase();
const created = (r, want = 201) => { assert.equal(r.status, want, JSON.stringify(r.body)); return r.data; };

async function seedZones(w) {
  const t = w.tokens.admin;
  const s = sfx();
  const emp = async (zone, label) => created(await api('POST', '/employees', { token: t, body: { name: `B3 ${label} ${s}`, phone: `06${Math.floor(Math.random() * 1e8)}`, employee_type: 'office', zone_id: zone.id } }));
  const empA = await emp(w.zoneA, 'A'); const empB = await emp(w.zoneB, 'B');
  const truck = async (zone, label) => created(await api('POST', '/trucks', { token: t, body: { plate_number: `B3${label}${s}`, zone_id: zone.id } }));
  const truckA = await truck(w.zoneA, 'A'); const truckB = await truck(w.zoneB, 'B');
  const grp = async (zone, label) => created(await api('POST', '/groups', { token: t, body: { zone_id: zone.id, code: `B3${label}${s}` } }));
  const grpA = await grp(w.zoneA, 'A'); const grpB = await grp(w.zoneB, 'B');
  const gzB = created(await api('POST', '/group-zones', { token: t, body: { group_id: grpB.id, code: `GZB${s}` } }));
  const routeB = created(await api('POST', '/routes', { token: t, body: { group_id: grpB.id, code: `RB${s}` } }));
  const maintB = created(await api('POST', '/fleet/maintenance', { token: t, body: { truck_id: truckB.id, description: 'b3 service', cost: 10 } }));
  const fuelB = created(await api('POST', '/fleet/fuel', { token: t, body: { truck_id: truckB.id, liters: 5, cost: 5 } }));
  const fuelA = created(await api('POST', '/fleet/fuel', { token: t, body: { truck_id: truckA.id, liters: 5, cost: 5 } }));
  const lt = created(await api('POST', '/leave-types', { token: t, body: { code: `b3${s.toLowerCase()}`, label: `B3 ${s}` } }));
  const leaveB = created(await api('POST', '/leave-requests', { token: t, body: { employee_id: empB.id, leave_type_id: lt.id, start_date: '2031-01-01', end_date: '2031-01-02' } }));
  return { s, empA, empB, truckA, truckB, grpA, grpB, gzB, routeB, maintB, fuelA, fuelB, lt, leaveB };
}

const ALL_KEYS = [
  'employees.view', 'employees.write', 'employees.reschedule_perm', 'attendance.view', 'attendance.write',
  'leave_requests.view', 'leave_requests.create', 'leave_requests.approve',
  'payroll.view', 'payroll.settle', 'payroll.manage_items', 'payroll.reverse',
  'trucks.view', 'trucks.write', 'fleet.view', 'fleet_maintenance.view', 'fleet_maintenance.write', 'fleet_fuel.view', 'fleet_fuel.write',
  'fleet_fuel.confirm_currency', 'fleet_expiry.view', 'zones.manage', 'groups.view', 'groups.write', 'routes.view', 'routes.write',
];

test('custom role in zone A cannot read or write zone B rows (employees, attendance, leave, trucks, fleet, groups, routes, zones)', async () => {
  const w = await setupWorld();
  const x = await seedZones(w);
  const { token } = await customRoleUser('cust_b3_scope', ALL_KEYS, w.zoneA.name);
  const idsOf = (r) => (r.data || []).map((e) => e.id);

  // employees
  const list = await api('GET', `/employees?q=${x.s}&limit=200`, { token });
  assert.equal(list.status, 200);
  assert.ok(idsOf(list).includes(x.empA.id) && !idsOf(list).includes(x.empB.id));
  assert.equal(await status('GET', `/employees/${x.empB.id}`, token), 404);
  assert.equal((await api('PUT', `/employees/${x.empB.id}`, { token, body: { name: 'hijack' } })).status, 404);
  assert.equal((await api('PUT', `/employees/${x.empB.id}/status`, { token, body: { status: 'suspended' } })).status, 404);
  assert.equal((await api('PUT', `/employees/${x.empB.id}/reschedule-permission`, { token, body: { can_reschedule_cross_zone: true } })).status, 404);
  assert.equal((await api('PUT', `/employees/${x.empA.id}`, { token, body: { zone_id: w.zoneB.id } })).status, 403);
  const mk = (zone) => ({ name: 'B3 new', phone: '0612345678', employee_type: 'office', zone_id: zone });
  assert.equal((await api('POST', '/employees', { token, body: mk(w.zoneB.id) })).status, 403);
  assert.equal((await api('POST', '/employees', { token, body: mk(null) })).status, 403);
  const own = await api('POST', '/employees', { token, body: mk(w.zoneA.id) });
  assert.equal(own.status, 201);
  assert.equal((await api('PUT', `/employees/${own.data.id}`, { token, body: { name: 'B3 renamed' } })).status, 200);
  assert.equal((await api('PUT', `/employees/${x.empA.id}/reschedule-permission`, { token, body: { can_reschedule_cross_zone: true } })).status, 200);
  assert.equal((await db.query('SELECT can_reschedule_cross_zone AS c FROM employees WHERE id=$1', [x.empB.id])).rows[0].c, false);

  // attendance
  const att = (id) => api('POST', '/attendance', { token, body: { employee_id: id, attendance_date: '2031-02-01' } });
  assert.equal((await att(x.empB.id)).status, 403);
  assert.equal((await att(x.empA.id)).status, 201);
  const attList = await api('GET', '/attendance', { token });
  assert.equal(attList.status, 200);
  assert.ok(attList.data.every((r) => r.zone_id === w.zoneA.id));

  // leave requests
  const lv = (id) => api('POST', '/leave-requests', { token, body: { employee_id: id, leave_type_id: x.lt.id, start_date: '2031-03-01', end_date: '2031-03-02' } });
  assert.equal((await lv(x.empB.id)).status, 403);
  assert.equal((await lv(x.empA.id)).status, 201);
  assert.equal((await api('PUT', `/leave-requests/${x.leaveB.id}/status`, { token, body: { status: 'approved' } })).status, 403);
  assert.equal((await api('PUT', `/leave-requests/${x.leaveB.id}/cancel`, { token, body: { reason: 'nope' } })).status, 403);
  const lvList = await api('GET', '/leave-requests', { token });
  assert.ok(lvList.data.length > 0 && lvList.data.every((r) => r.zone_id === w.zoneA.id));

  // trucks
  const tl = await api('GET', '/trucks?limit=500', { token });
  assert.equal(tl.status, 200);
  assert.ok(idsOf(tl).includes(x.truckA.id) && !idsOf(tl).includes(x.truckB.id));
  assert.equal(await status('GET', `/trucks/${x.truckB.id}`, token), 404);
  assert.equal((await api('PUT', `/trucks/${x.truckB.id}`, { token, body: { model: 'x' } })).status, 404);
  assert.equal((await api('PUT', `/trucks/${x.truckB.id}/status`, { token, body: { status: 'inactive' } })).status, 404);
  assert.equal((await api('POST', '/trucks', { token, body: { plate_number: `B3X${x.s}`, zone_id: w.zoneB.id } })).status, 403);
  assert.equal((await api('POST', '/trucks', { token, body: { plate_number: `B3Y${x.s}` } })).status, 403);
  assert.equal((await api('PUT', `/trucks/${x.truckA.id}`, { token, body: { model: 'ok' } })).status, 200);

  // fleet
  assert.equal((await api('GET', '/fleet/overview', { token })).status, 200);
  const ml = await api('GET', '/fleet/maintenance', { token });
  assert.ok(!idsOf(ml).includes(x.maintB.id));
  assert.equal(await status('GET', `/fleet/maintenance/${x.maintB.id}`, token), 403);
  const fl = await api('GET', '/fleet/fuel', { token });
  assert.ok(idsOf(fl).includes(x.fuelA.id) && !idsOf(fl).includes(x.fuelB.id));
  assert.equal(await status('GET', `/fleet/fuel/${x.fuelB.id}`, token), 403);
  assert.equal((await api('POST', '/fleet/maintenance', { token, body: { truck_id: x.truckB.id, description: 'x', cost: 1 } })).status, 403);
  assert.equal((await api('POST', '/fleet/fuel', { token, body: { truck_id: x.truckB.id, liters: 1, cost: 1 } })).status, 403);
  assert.equal((await api('PUT', `/fleet/fuel/${x.fuelB.id}`, { token, body: { notes: 'x', reason: 'because' } })).status, 403);
  assert.equal((await api('PUT', `/fleet/maintenance/${x.maintB.id}/status`, { token, body: { status: 'in_progress' } })).status, 403);
  assert.equal((await api('PUT', `/fleet/fuel/${x.fuelB.id}/currency`, { token, body: { currency: 'USD' } })).status, 403);

  // groups / group zones / routes
  const gl = await api('GET', '/groups', { token });
  assert.ok(idsOf(gl).includes(x.grpA.id) && !idsOf(gl).includes(x.grpB.id));
  assert.equal(await status('GET', `/groups/${x.grpB.id}`, token), 403);
  assert.equal((await api('PUT', `/groups/${x.grpB.id}`, { token, body: { name: 'x' } })).status, 403);
  assert.equal((await api('POST', '/groups', { token, body: { zone_id: w.zoneB.id, code: `B3Z${x.s}` } })).status, 403);
  assert.equal((await api('POST', '/groups', { token, body: { zone_id: w.zoneA.id, code: `B3Q${x.s}` } })).status, 201);
  assert.equal(await status('GET', `/group-zones/${x.gzB.id}`, token), 403);
  assert.equal((await api('PUT', `/group-zones/${x.gzB.id}`, { token, body: { name: 'x' } })).status, 403);
  assert.equal((await api('POST', '/group-zones', { token, body: { group_id: x.grpB.id, code: `GZX${x.s}` } })).status, 403);
  assert.ok(!(await api('GET', '/group-zones', { token })).data.some((g) => g.id === x.gzB.id));
  assert.equal(await status('GET', `/routes/${x.routeB.id}`, token), 403);
  assert.equal((await api('PUT', `/routes/${x.routeB.id}`, { token, body: { name: 'x' } })).status, 403);
  assert.equal((await api('POST', '/routes', { token, body: { group_id: x.grpB.id, code: `RX${x.s}` } })).status, 403);
  assert.ok(!idsOf(await api('GET', '/routes', { token })).includes(x.routeB.id));

  // zones: own district only; a NEW district is admin-only
  assert.equal((await api('PUT', `/zones/${w.zoneB.id}`, { token, body: { area: 'hijack' } })).status, 403);
  assert.equal((await api('PUT', `/zones/${w.zoneA.id}`, { token, body: { area: 'B3 area' } })).status, 200);
  assert.equal((await api('POST', '/zones', { token, body: { name: `B3 Z ${x.s}`, zone_code: `B3${x.s}` } })).status, 403);
});

test('custom role: payroll records are zone-scoped for reads and every write', async () => {
  const w = await setupWorld();
  const x = await seedZones(w);
  const t = w.tokens.admin;
  const year = 1950 + Math.floor(Math.random() * 40);
  const period = created(await api('POST', '/payroll-periods', { token: t, body: { label: `B3 ${x.s}`, start_date: `${year}-03-01`, end_date: `${year}-03-31` } }));
  created(await api('PUT', `/payroll-periods/${period.id}/status`, { token: t, body: { status: 'processing' } }), 200);
  assert.equal((await api('POST', `/payroll-periods/${period.id}/generate`, { token: t, body: {} })).status, 200);
  const rec = async (empId) => (await db.query('SELECT * FROM payroll_records WHERE payroll_period_id=$1 AND employee_id=$2', [period.id, empId])).rows[0];
  const recA = await rec(x.empA.id); const recB = await rec(x.empB.id);
  assert.ok(recA && recB);
  const { token } = await customRoleUser('cust_b3_pay', ['payroll.view', 'payroll.settle', 'payroll.manage_items', 'payroll.reverse'], w.zoneA.name);

  const list = await api('GET', `/payroll-records?payroll_period_id=${period.id}`, { token });
  assert.equal(list.status, 200);
  assert.ok(list.data.length > 0 && list.data.every((r) => r.zone_snapshot_id === w.zoneA.id));
  assert.equal(await status('GET', `/payroll-records/${recB.id}`, token), 403);
  assert.equal(await status('GET', `/payroll-records/${recA.id}`, token), 200);
  const item = { item_type: 'earning', amount: 5, description: 'b3 bonus' };
  assert.equal((await api('POST', `/payroll-records/${recB.id}/items`, { token, body: item })).status, 403);
  assert.equal((await api('POST', `/payroll-records/${recA.id}/items`, { token, body: item })).status, 201);
  const itemId = (await db.query('SELECT id FROM payroll_items WHERE payroll_record_id=$1', [recA.id])).rows[0].id;
  assert.equal((await api('DELETE', `/payroll-records/${recA.id}/items/${itemId}`, { token })).status, 200);
  created(await api('PUT', `/payroll-periods/${period.id}/status`, { token: t, body: { status: 'finalized' } }), 200);
  assert.equal((await api('POST', `/payroll-records/${recB.id}/settle`, { token, body: { method: 'cash' } })).status, 403);
  assert.equal((await api('POST', `/payroll-records/${recB.id}/reverse`, { token, body: { reason: 'x' } })).status, 403);
  assert.equal((await rec(x.empB.id)).status, 'finalized');
  assert.equal((await api('POST', `/payroll-records/${recA.id}/reverse`, { token, body: { reason: 'b3 reverse' } })).status, 201);
  // Periods remain admin-only: a custom role holding every payroll key still cannot drive the lifecycle.
  for (const [m, p] of [['POST', '/payroll-periods'], ['PUT', `/payroll-periods/${period.id}/status`], ['POST', `/payroll-periods/${period.id}/generate`], ['DELETE', `/payroll-periods/${period.id}`]]) {
    assert.equal(await status(m, p, token), 403, `${m} ${p}`);
  }
});

test('custom role with no zone gets empty data / 403 on writes, never an error or company-wide rows', async () => {
  const w = await setupWorld();
  await seedZones(w);
  const { token } = await customRoleUser('cust_b3_nozone', ALL_KEYS, null);
  for (const p of ['/employees', '/attendance', '/leave-requests', '/payroll-records', '/trucks', '/fleet/maintenance', '/fleet/fuel', '/groups', '/group-zones', '/routes']) {
    const r = await api('GET', p, { token });
    assert.equal(r.status, 200, `${p} should answer 200 with empty data, got ${r.status}`);
    assert.deepEqual(r.data, [], `${p} must be empty for a role without a zone`);
  }
  for (const p of ['/groups/summary', '/fleet/overview', '/fleet/expiry', '/payroll-periods']) assert.equal(await status('GET', p, token), 200, p);
  assert.equal((await api('POST', '/employees', { token, body: { name: 'B3 nz', phone: '0612345678', employee_type: 'office', zone_id: w.zoneA.id } })).status, 403);
  assert.equal((await api('POST', '/trucks', { token, body: { plate_number: `B3NZ${sfx()}`, zone_id: w.zoneA.id } })).status, 403);
  assert.equal((await api('POST', '/groups', { token, body: { zone_id: w.zoneA.id, code: `B3NZ${sfx()}` } })).status, 403);
  assert.equal((await api('PUT', `/zones/${w.zoneA.id}`, { token, body: { area: 'x' } })).status, 403);
});

test('system roles: create + update on every converted file behaves as before', async () => {
  const w = await setupWorld();
  const admin = w.tokens.admin; const gud = w.tokens.gudoomiye;
  const s = sfx();

  // employees: admin company-wide, gudoomiye own zone only
  const e1 = created(await api('POST', '/employees', { token: admin, body: { name: `B3 e ${s}`, phone: '0612345678', employee_type: 'office', zone_id: w.zoneB.id } }));
  assert.equal((await api('PUT', `/employees/${e1.id}`, { token: admin, body: { name: `B3 e2 ${s}` } })).status, 200);
  assert.equal((await api('POST', '/employees', { token: gud, body: { name: 'B3 g', phone: '0612345678', employee_type: 'office', zone_id: w.zoneB.id } })).status, 403);
  const e2 = created(await api('POST', '/employees', { token: gud, body: { name: `B3 g ${s}`, phone: '0612345678', employee_type: 'office', zone_id: w.zoneA.id } }));
  assert.equal((await api('PUT', `/employees/${e2.id}/status`, { token: gud, body: { status: 'on_leave' } })).status, 200);
  assert.equal((await api('PUT', `/employees/${e1.id}/status`, { token: gud, body: { status: 'on_leave' } })).status, 404);
  assert.equal((await api('PUT', `/employees/${e2.id}/reschedule-permission`, { token: gud, body: { can_reschedule_cross_zone: true } })).status, 403);
  assert.equal((await api('PUT', `/employees/${e2.id}/reschedule-permission`, { token: admin, body: { can_reschedule_cross_zone: true } })).status, 200);

  // attendance
  const at = created(await api('POST', '/attendance', { token: gud, body: { employee_id: e2.id, attendance_date: '2032-01-01' } }));
  created(await api('POST', `/attendance/${at.id}/correct`, { token: gud, body: { status: 'late', correction_reason: 'b3' } }));
  assert.equal((await api('POST', '/attendance', { token: gud, body: { employee_id: e1.id, attendance_date: '2032-01-02' } })).status, 403);

  // leave types + requests
  const lt = created(await api('POST', '/leave-types', { token: admin, body: { code: `b3s${s.toLowerCase()}`, label: `B3S ${s}` } }));
  assert.equal((await api('PUT', `/leave-types/${lt.id}/status`, { token: admin, body: { status: 'inactive' } })).status, 200);
  assert.equal((await api('POST', '/leave-types', { token: gud, body: { code: 'zz', label: 'zz' } })).status, 403);
  const lr = created(await api('POST', '/leave-requests', { token: gud, body: { employee_id: e2.id, leave_type_id: lt.id, start_date: '2032-05-01', end_date: '2032-05-02' } }));
  assert.equal((await api('PUT', `/leave-requests/${lr.id}/status`, { token: gud, body: { status: 'approved' } })).status, 200);
  assert.equal((await api('PUT', `/leave-requests/${lr.id}/cancel`, { token: gud, body: { reason: 'b3 cancel' } })).status, 200);
  assert.equal((await api('PUT', `/leave-requests/${lr.id}/cancel`, { token: w.tokens.accountant, body: { reason: 'b3 cancel' } })).status, 409);

  // trucks + fleet
  const tr = created(await api('POST', '/trucks', { token: gud, body: { plate_number: `B3S${s}`, zone_id: w.zoneA.id } }));
  assert.equal((await api('PUT', `/trucks/${tr.id}`, { token: gud, body: { model: 'b3' } })).status, 200);
  assert.equal((await api('PUT', `/trucks/${tr.id}`, { token: w.tokens.accountant, body: { model: 'x' } })).status, 403);
  const m = created(await api('POST', '/fleet/maintenance', { token: gud, body: { truck_id: tr.id, description: 'b3', cost: 3 } }));
  assert.equal((await api('GET', `/fleet/maintenance/${m.id}`, { token: w.tokens.collector })).status, 200);
  const f = created(await api('POST', '/fleet/fuel', { token: gud, body: { truck_id: tr.id, liters: 2, cost: 2 } }));
  assert.equal((await api('PUT', `/fleet/fuel/${f.id}`, { token: gud, body: { notes: 'b3', reason: 'b3 edit' } })).status, 200);
  assert.equal((await api('PUT', `/fleet/fuel/${f.id}/currency`, { token: gud, body: { currency: 'USD' } })).status, 403);

  // zones / groups / group-zones / routes
  assert.equal((await api('PUT', `/zones/${w.zoneA.id}`, { token: admin, body: { area: 'B3 admin area' } })).status, 200);
  assert.equal((await api('PUT', `/zones/${w.zoneA.id}`, { token: gud, body: { area: 'x' } })).status, 403);
  const g = created(await api('POST', '/groups', { token: gud, body: { zone_id: w.zoneA.id, code: `B3G${s}` } }));
  assert.equal((await api('PUT', `/groups/${g.id}`, { token: gud, body: { name: 'b3' } })).status, 200);
  const gz = created(await api('POST', '/group-zones', { token: gud, body: { group_id: g.id, code: `GZ${s}` } }));
  assert.equal((await api('PUT', `/group-zones/${gz.id}`, { token: gud, body: { name: 'b3' } })).status, 200);
  const rt = created(await api('POST', '/routes', { token: gud, body: { group_id: g.id, code: `R${s}` } }));
  assert.equal((await api('PUT', `/routes/${rt.id}`, { token: gud, body: { name: 'b3' } })).status, 200);
  const gB = created(await api('POST', '/groups', { token: admin, body: { zone_id: w.zoneB.id, code: `B3H${s}` } }));
  assert.equal((await api('PUT', `/groups/${gB.id}`, { token: gud, body: { name: 'x' } })).status, 403);
});
