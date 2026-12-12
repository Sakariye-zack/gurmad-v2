const { pool } = require('../db');
const { resolveZoneScope } = require('./zoneScope');

// Collector money chain, phase 2 — the ONE definition of a cashier's
// (Cashier / Group leader's) scope over collectors.
//
//   resolveCashierScope(user) -> { routeIds, groupIds, zoneId, collectorUserIds, empty }
//
// A cashier's scope is the Sub Zones (routes) of HIS district where
//   routes.cashier_user_id = him, OR
//   the Sub Zone's Group has groups.leader_user_id = him.
// The collectors in scope are the routes.collector_user_id of those Sub
// Zones plus every collector who currently holds an OPEN batch (assigned /
// in progress) on one of them (task_resources -> employees.user_id).
//
// Fail closed: a non-cashier, a cashier whose district does not resolve,
// or a cashier with no Sub Zone / Group gets an EMPTY scope (empty = true,
// every list empty) — never a company-wide fall-through. The district
// restriction is defence in depth: routes / groups assignment already
// validates the district, so a mis-assigned row is excluded, not trusted.
const EMPTY = Object.freeze({ routeIds: [], groupIds: [], zoneId: null, collectorUserIds: [], empty: true });

const roleOf = (user) => String((user && user.role) || '').toLowerCase();

async function resolveCashierScope(user, client = pool) {
  if (!user || roleOf(user) !== 'cashier' || !Number.isInteger(Number(user.id))) return { ...EMPTY };
  const zs = await resolveZoneScope(user, { scopedRoles: ['cashier'], client });
  if (zs.mode !== 'zone') return { ...EMPTY };
  const uid = Number(user.id);
  const routes = (await client.query(
    `SELECT r.id, r.group_id, r.collector_user_id
     FROM routes r JOIN groups g ON g.id = r.group_id
     WHERE g.zone_id = $2 AND (r.cashier_user_id = $1 OR g.leader_user_id = $1)
     ORDER BY r.id`, [uid, zs.zoneId])).rows;
  const ledGroups = (await client.query(
    'SELECT id FROM groups WHERE leader_user_id = $1 AND zone_id = $2 ORDER BY id', [uid, zs.zoneId])).rows.map((g) => g.id);
  const routeIds = routes.map((r) => r.id);
  const groupIds = [...new Set([...ledGroups, ...routes.map((r) => r.group_id)])].sort((a, b) => a - b);
  if (!routeIds.length) return { routeIds: [], groupIds, zoneId: zs.zoneId, collectorUserIds: [], empty: true };
  const collectors = (await client.query(
    `SELECT DISTINCT u.id FROM v2_users u
     WHERE u.role = 'collector' AND (
       u.id IN (SELECT r.collector_user_id FROM routes r WHERE r.id = ANY($1::int[]) AND r.collector_user_id IS NOT NULL)
       OR u.id IN (SELECT e.user_id FROM batches b
                   JOIN tasks t ON t.batch_id = b.id
                   JOIN task_resources tr ON tr.task_id = t.id AND tr.resource_type = 'collector'
                   JOIN employees e ON e.id = tr.resource_id
                   WHERE b.route_id = ANY($1::int[]) AND b.status IN ('assigned', 'in_progress') AND e.user_id IS NOT NULL))
     ORDER BY u.id`, [routeIds])).rows.map((r) => r.id);
  return { routeIds, groupIds, zoneId: zs.zoneId, collectorUserIds: collectors, empty: collectors.length === 0 };
}

// True when `collectorId` is one of the cashier's collectors.
async function cashierCoversCollector(user, collectorId, client = pool) {
  const s = await resolveCashierScope(user, client);
  return s.collectorUserIds.includes(Number(collectorId));
}

// Which collectors may the caller see, money-wise (read-only lists):
//   { mode: 'all' }                       admin / head_of_cashiers
//   { mode: 'zone', zoneId }              gudoomiye / zone_accountant (district)
//   { mode: 'collectors', collectorUserIds, routeIds, zoneId } cashier (his scope)
//   { mode: 'none' }                      anyone else, or an empty scope
async function resolveCollectorAccess(user, client = pool) {
  const role = roleOf(user);
  if (role === 'admin' || role === 'head_of_cashiers') return { mode: 'all' };
  if (role === 'gudoomiye' || role === 'zone_accountant') {
    const zs = await resolveZoneScope(user, { scopedRoles: [role], client });
    return zs.mode === 'zone' ? { mode: 'zone', zoneId: zs.zoneId } : { mode: 'none' };
  }
  if (role === 'cashier') {
    const s = await resolveCashierScope(user, client);
    return s.empty ? { mode: 'none' } : { mode: 'collectors', collectorUserIds: s.collectorUserIds, routeIds: s.routeIds, zoneId: s.zoneId };
  }
  return { mode: 'none' };
}

module.exports = { resolveCashierScope, cashierCoversCollector, resolveCollectorAccess };
