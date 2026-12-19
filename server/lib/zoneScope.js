const { pool } = require('../db');

// ONE definition of "which rows may this staff user see / touch, zone-wise".
//
//   resolveZoneScope(user, { scopedRoles, client }) -> { mode, zoneId }
//     mode 'all'  — a company-wide role (admin, head_of_cashiers, ... — any
//                   role NOT in scopedRoles). zoneId = null.
//     mode 'zone' — a zone-scoped role whose zone resolves. zoneId = zones.id.
//     mode 'none' — a zone-scoped role whose zone is missing or does not
//                   resolve to a zone. FAIL CLOSED: sees no rows, every
//                   write is refused. zoneId = null.
//
// Which roles are zone-scoped is decided by each caller (scopedRoles),
// exactly as every route file defined it before this helper existed —
// e.g. invoices/payments/debts scope cashiers too, calendar/map scope
// head_of_cashiers. Nothing here widens or narrows a role's scope; it only
// removes the old "zone missing => company-wide" fall-through.
//
// The zone is resolved live from req.user.zone (the name string
// authenticateToken populates from the linked employee / v2_users row).

const DEFAULT_ZONE_SCOPED_ROLES = ['gudoomiye', 'zone_accountant'];

// Sentinel for the legacy "zone id or null" call shape (resolveScopedZoneId):
// never a real zones.id (SERIAL ids start at 1), so `zone_id = $n` filters
// match nothing and `row.zone_id !== myZoneId` checks refuse access.
const NO_ZONE = -1;

const roleOf = (user) => String((user && user.role) || '').toLowerCase();

// The 6 built-in role keys. Any OTHER role key is a custom role created on the
// Roles & Permissions page: it is ALWAYS zone-scoped (fail closed), whatever
// permissions it was granted. A permission decides what a role may DO, never how
// much data it SEES. 'admin' and system roles a caller does not list in
// scopedRoles keep their existing company-wide behaviour.
const SYSTEM_ROLE_KEYS = ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier', 'collector'];
// Internal pseudo-actors (never a login, never a roles row): the customer portal's own ZAAD
// payment recorder acts as role 'portal' (routes/customerPortal.js) and is not a user to scope.
const INTERNAL_ACTOR_ROLES = ['portal'];

function isZoneScopedRole(user, scopedRoles = DEFAULT_ZONE_SCOPED_ROLES) {
  const role = roleOf(user);
  return scopedRoles.includes(role) || (!SYSTEM_ROLE_KEYS.includes(role) && !INTERNAL_ACTOR_ROLES.includes(role));
}

async function resolveZoneScope(user, { scopedRoles = DEFAULT_ZONE_SCOPED_ROLES, client = pool } = {}) {
  if (!isZoneScopedRole(user, scopedRoles)) return { mode: 'all', zoneId: null };
  const name = user && typeof user.zone === 'string' ? user.zone.trim() : '';
  if (!name) return { mode: 'none', zoneId: null };
  const r = await client.query('SELECT id FROM zones WHERE name = $1', [user.zone]);
  const id = r.rows[0]?.id;
  if (id === undefined || id === null) return { mode: 'none', zoneId: null };
  return { mode: 'zone', zoneId: id };
}

// Legacy call shape used throughout the route files:
//   null    -> company-wide (no zone filter)
//   <id>    -> filter / check against this zone
//   NO_ZONE -> scoped user without a zone: filters return nothing, checks 403.
async function resolveScopedZoneId(user, opts) {
  const s = await resolveZoneScope(user, opts);
  if (s.mode === 'all') return null;
  if (s.mode === 'zone') return s.zoneId;
  return NO_ZONE;
}

const isNoZone = (zoneId) => zoneId === NO_ZONE;

module.exports = { SYSTEM_ROLE_KEYS, resolveZoneScope, resolveScopedZoneId, isZoneScopedRole, isNoZone, NO_ZONE, DEFAULT_ZONE_SCOPED_ROLES };
