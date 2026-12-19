const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setupWorld } = require('./helpers');

// Named 00* on purpose: node --test runs files alphabetically and this test re-runs
// the full runMigrations() (simulating a restart). It must run while the DB is still
// empty of other suites' fixture rows (e.g. cashouts that predate later CHECKs).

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
