const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { api, db, setupWorld, tokenFor, PASSWORD } = require('./helpers');
const { isZoneScopedRole } = require('../lib/zoneScope');

// Allowed sets are the requireRole() lists these routes had BEFORE the switch to
// requirePermission (docs/superpowers/specs/permissions-inventory.csv). A change in
// any cell is a behaviour change and must be deliberate.
const CAL_MAP = ['admin', 'gudoomiye', 'accountant', 'head'];
const MATRIX = [
  ['/calendar/batches', CAL_MAP],
  ['/map/customers', CAL_MAP],
  ['/map/customers/missing-location', CAL_MAP],
  ['/map/trucks', CAL_MAP],
  ['/map/trucks/999999/trail', ['admin', 'gudoomiye']],
  ['/audit', ['admin']],
  ['/audit/export', ['admin']],
];
const ALL = ['admin', 'gudoomiye', 'accountant', 'head', 'cashier', 'collector'];

test('equivalence: calendar / map / audit answer exactly as the old requireRole lists did', async () => {
  const w = await setupWorld();
  const failures = [];
  for (const [path, allowed] of MATRIX) {
    for (const role of ALL) {
      const r = await api('GET', path, { token: w.tokens[role] });
      const wantDenied = !allowed.includes(role);
      const denied = r.status === 403;
      if (denied !== wantDenied) failures.push(`${role} GET ${path}: expected ${wantDenied ? '403' : 'not 403'}, got ${r.status}`);
      assert.notEqual(r.status, 401, `${role} ${path} must not be unauthenticated`);
    }
  }
  assert.deepEqual(failures, []);
});

async function customRoleUser(key, permissionKeys, zoneName) {
  const role = await db.query(`INSERT INTO roles (key, label, is_system) VALUES ($1,$2,FALSE)
                               ON CONFLICT (key) DO UPDATE SET label = EXCLUDED.label RETURNING id`, [key, key]);
  const roleId = role.rows[0].id;
  await db.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
  for (const k of permissionKeys) {
    await db.query(`INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE key = $2`, [roleId, k]);
  }
  const hash = await bcrypt.hash(PASSWORD, 4);
  const username = `u_${key}`;
  await db.query(`INSERT INTO v2_users (username, password_hash, full_name, role, role_id, zone, is_active, auth_source)
                  VALUES ($1,$2,$1,$3,$4,$5,TRUE,'v2')
                  ON CONFLICT (username) DO UPDATE SET role = EXCLUDED.role, role_id = EXCLUDED.role_id, zone = EXCLUDED.zone`,
                 [username, hash, key, roleId, zoneName]);
  return { token: await tokenFor(username), roleId };
}

test('custom role: a granted permission opens exactly that area, nothing else', async () => {
  const w = await setupWorld();
  const { token } = await customRoleUser('cust_cal_only', ['calendar.view'], w.zoneA.name);
  assert.notEqual((await api('GET', '/calendar/batches', { token })).status, 403);
  for (const p of ['/map/trucks', '/map/customers', '/audit', '/cashouts', '/users', '/roles']) {
    assert.equal((await api('GET', p, { token })).status, 403, `custom role must not reach ${p}`);
  }
});

test('custom role: removing the permission closes the door on the very next request', async () => {
  const w = await setupWorld();
  const { token, roleId } = await customRoleUser('cust_map_toggle', ['map.view'], w.zoneA.name);
  assert.notEqual((await api('GET', '/map/trucks', { token })).status, 403);
  await db.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
  assert.equal((await api('GET', '/map/trucks', { token })).status, 403);
});

test('custom role: trail needs its own key (map.view alone is not enough)', async () => {
  const w = await setupWorld();
  const { token, roleId } = await customRoleUser('cust_trail', ['map.view'], w.zoneA.name);
  assert.equal((await api('GET', '/map/trucks/999999/trail', { token })).status, 403);
  await db.query(`INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE key = 'map.trucks_trail'`, [roleId]);
  assert.notEqual((await api('GET', '/map/trucks/999999/trail', { token })).status, 403);
});

test('zone scope fails closed for custom roles; built-in company-wide roles are unchanged', () => {
  assert.equal(isZoneScopedRole({ role: 'cust_anything' }), true);
  assert.equal(isZoneScopedRole({ role: '' }), true);
  assert.equal(isZoneScopedRole({}), true);
  assert.equal(isZoneScopedRole({ role: 'portal' }), false, 'internal portal payment actor is not a user to scope');
  assert.equal(isZoneScopedRole({ role: 'admin' }), false);
  assert.equal(isZoneScopedRole({ role: 'head_of_cashiers' }), false, 'system role not listed by the caller stays company-wide');
  assert.equal(isZoneScopedRole({ role: 'head_of_cashiers' }, ['head_of_cashiers']), true);
  assert.equal(isZoneScopedRole({ role: 'gudoomiye' }), true);
});
