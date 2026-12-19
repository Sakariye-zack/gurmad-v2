const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret-0123456789abcdef0123456789';
const { requirePermission, requireRole, assertPermissionKeysExist, REGISTERED_PERMISSION_KEYS } = require('../middleware/auth');

function run(mw, user) {
  const out = { status: null, nextCalled: false, body: null };
  const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } };
  mw({ user }, res, () => { out.nextCalled = true; });
  return out;
}

test('requirePermission: admin bypass, granted key passes, missing/empty/undefined fails closed', () => {
  const mw = requirePermission('cashouts.approve');
  assert.equal(run(mw, { role: 'admin', permissions: [] }).nextCalled, true);
  assert.equal(run(mw, { role: 'cashier', permissions: ['cashouts.approve'] }).nextCalled, true);
  const none = run(mw, { role: 'cashier', permissions: ['cashouts.view'] });
  assert.equal(none.nextCalled, false); assert.equal(none.status, 403); assert.equal(none.body.error.code, 'FORBIDDEN');
  assert.equal(run(mw, { role: 'cashier', permissions: [] }).status, 403);
  assert.equal(run(mw, { role: 'cashier' }).status, 403);
  assert.equal(run(mw, { role: 'cashier', permissions: 'cashouts.approve' }).status, 403, 'string is not a list');
  assert.equal(run(mw, undefined).status, 401);
});

test('requirePermission: any-of keys, and the role string alone never grants access', () => {
  const mw = requirePermission('billing.view', 'invoices.view');
  assert.equal(run(mw, { role: 'custom_x', permissions: ['invoices.view'] }).nextCalled, true);
  assert.equal(run(mw, { role: 'gudoomiye', permissions: [] }).status, 403);
});

test('requirePermission: rejects malformed keys and empty key lists at definition time', () => {
  assert.throws(() => requirePermission(), /at least one/);
  assert.throws(() => requirePermission('NoDot'), /invalid permission key/);
  assert.throws(() => requirePermission('a.b; DROP'), /invalid permission key/);
});

test('assertPermissionKeysExist: boot guard names every unknown key', async () => {
  requirePermission('zz_unit.does_not_exist');
  const db = { query: async (_sql, [keys]) => ({ rows: keys.filter((k) => k !== 'zz_unit.does_not_exist').map((key) => ({ key })) }) };
  await assert.rejects(() => assertPermissionKeysExist(db), /zz_unit\.does_not_exist/);
  REGISTERED_PERMISSION_KEYS.delete('zz_unit.does_not_exist');
  await assertPermissionKeysExist(db); // all remaining keys "exist"
});

test('requireRole is unchanged for existing call sites (admin bypass + role list) and exposes requiredRoles', () => {
  const mw = requireRole('cashier');
  assert.deepEqual(mw.requiredRoles, ['cashier']);
  assert.equal(run(mw, { role: 'admin' }).nextCalled, true);
  assert.equal(run(mw, { role: 'cashier' }).nextCalled, true);
  assert.equal(run(mw, { role: 'collector' }).status, 403);
});

test('hasPermission: same rule as requirePermission (admin true, granted true, everything else false)', () => {
  const { hasPermission } = require('../middleware/auth');
  assert.equal(hasPermission({ role: 'admin', permissions: [] }, 'reports.financial'), true);
  assert.equal(hasPermission({ role: 'cashier', permissions: ['reports.financial'] }, 'reports.financial'), true);
  assert.equal(hasPermission({ role: 'cashier', permissions: ['reports.operational'] }, 'reports.financial'), false);
  assert.equal(hasPermission({ role: 'cashier' }, 'reports.financial'), false);
  assert.equal(hasPermission({ role: 'cashier', permissions: 'reports.financial' }, 'reports.financial'), false);
  assert.equal(hasPermission(undefined, 'reports.financial'), false);
});
