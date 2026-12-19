const { test } = require('node:test');
const assert = require('node:assert/strict');
const { api, setupWorld } = require('./helpers');

// path -> role -> expected HTTP status for a plain GET (200 allowed, 403 forbidden)
const MATRIX = {
  // cashier 200 (phase 2): lists ONLY the level-1 handovers he received (empty here).
  '/cashouts': { admin: 200, gudoomiye: 200, accountant: 200, head: 200, cashier: 200, collector: 403 },
  '/exchange-rates': { admin: 200, cashier: 200, collector: 403, gudoomiye: 403 },
  '/employees': { admin: 200, gudoomiye: 200, accountant: 200, head: 403, cashier: 403, collector: 403 },
  '/payroll-periods': { admin: 200, gudoomiye: 200, accountant: 200, head: 200, cashier: 403, collector: 403 },
  '/inventory/adjustments': { admin: 200, gudoomiye: 403, cashier: 403, collector: 403 },
  '/users': { admin: 200, gudoomiye: 403, accountant: 403, head: 403, cashier: 403, collector: 403 },
  '/roles': { admin: 200, gudoomiye: 403, accountant: 403, head: 403, cashier: 403, collector: 403 },
  '/audit': { admin: 200, gudoomiye: 403, cashier: 403, collector: 403 },
};

test('role matrix: each role gets exactly the allowed/forbidden answer on key endpoints', async () => {
  const w = await setupWorld();
  const failures = [];
  for (const [path, perRole] of Object.entries(MATRIX)) {
    for (const [role, want] of Object.entries(perRole)) {
      const r = await api('GET', path, { token: w.tokens[role] });
      if (r.status !== want) failures.push(`${role} GET ${path}: expected ${want}, got ${r.status}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('unauthenticated access is rejected everywhere on the matrix', async () => {
  for (const path of Object.keys(MATRIX)) assert.equal((await api('GET', path)).status, 401, path);
});

test('my-permissions returns a bare array of permission keys and admin sees the most', async () => {
  const w = await setupWorld();
  const admin = await api('GET', '/auth/my-permissions', { token: w.tokens.admin });
  const cashier = await api('GET', '/auth/my-permissions', { token: w.tokens.cashier });
  assert.equal(admin.status, 200);
  assert.ok(Array.isArray(admin.body) && Array.isArray(cashier.body), 'bare arrays');
  assert.ok(admin.body.length > cashier.body.length);
});

test('seed-once: a permission the owner unticked is NOT re-granted by a later boot/migration', async () => {
  const { db } = require('./helpers');
  const { runMigrations } = require('../db');
  await setupWorld();
  const q = `SELECT rp.role_id, rp.permission_id FROM role_permissions rp
             JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
             WHERE r.key = 'cashier' AND p.key = 'exchange_rate.view'`;
  const before = await db.query(q);
  assert.equal(before.rows.length, 1, 'cashier starts with exchange_rate.view (default seed)');
  try {
    await db.query('DELETE FROM role_permissions WHERE role_id = $1 AND permission_id = $2', [before.rows[0].role_id, before.rows[0].permission_id]);
    await runMigrations(); // simulates a restart/deploy
    assert.equal((await db.query(q)).rows.length, 0, 'owner removal must survive a re-run of the seed');
  } finally {
    await db.query('INSERT INTO role_permissions (role_id, permission_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [before.rows[0].role_id, before.rows[0].permission_id]);
  }
});
