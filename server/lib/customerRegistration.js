// Collector money chain, phase 5 — customers registered in the field.
//
// A collector can register a NEW customer; it starts as status 'pending' and
// the Cashier / Group leader of that Sub Zone (or the district manager /
// owner) approves or rejects it. Until approved the customer is invisible to
// everything that generates money or service: daily lists, auto-billing,
// the map, debts, portal access, payments — all of which key on
// customers.status = 'active' (see UNAPPROVED_STATUSES for the places that
// used "not archived" and were tightened).
//
// What this module REUSES (nothing is duplicated):
//   - routes/customers.js createCustomer: the ONE customer creation path
//     (validation, door -> customer number, group / route hierarchy, billing
//     defaults). A registration is that call with status 'pending'.
//   - lib/cashierScope.resolveCashierScope: who may approve what.
//   - lib/staffNotifications: bilingual staff notifications.
//   - the same action_uuid idempotency model as payment.record.
//
// Zero trust: the collector sends ONLY descriptive data. Sub Zone, Group,
// district, type, status, fee and every id are derived on the server from
// his own record (employee profile + the Sub Zones assigned to him).
const { pool, logAudit } = require('../db');
const { resolveZoneScope } = require('./zoneScope');
const { resolveCashierScope } = require('./cashierScope');
const { canonicalPhone, formatPhoneLocal, sqlCanonicalPhone } = require('./phone');
const { createStaffNotification, logNotificationFailure, bilingual } = require('./staffNotifications');
const logger = require('./logger');

const STATUS_PENDING = 'pending';
const STATUS_REJECTED = 'rejected';
// Statuses that never bill, list, map or collect.
const UNAPPROVED_STATUSES = [STATUS_PENDING, STATUS_REJECTED];
const UNAPPROVED_SQL = `('${STATUS_PENDING}', '${STATUS_REJECTED}')`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REGISTRATION_KEYS = ['customer_type', 'name', 'business_name', 'phone', 'alternate_phone', 'door_number', 'address_line', 'notes', 'lat', 'lng', 'route_id'];
const EDIT_KEYS = ['name', 'phone', 'address_line'];
const APPROVAL_EDIT_KEYS = ['fee', 'fee_currency', 'billing_type', 'work_days', 'route_id', 'name', 'business_name', 'address_line', 'notes'];
const REASON_MIN = 5;
const REASON_MAX = 500;
const PAGE_SIZE_DEFAULT = 25;
const PAGE_SIZE_MAX = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

const roleOf = (user) => String((user && user.role) || '').toLowerCase();
const fail = (status, code, message, extra = {}) => ({ kind: 'error', status, code, message, ...extra });
const optStr = (v) => (v === undefined || v === null ? null : String(v).trim());

// Configurable, default 30 new registrations per collector per rolling 24h.
function dailyLimit() {
  const n = parseInt(process.env.COLLECTOR_CUSTOMER_REG_PER_DAY, 10);
  return Number.isInteger(n) && n > 0 ? n : 30;
}

// ---------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------
function parseId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw);
  if (!/^\d+$/.test(s)) return NaN;
  const n = Number(s);
  return n > 0 && n <= 2147483647 ? n : NaN;
}

function validPhone(raw, label) {
  if (typeof raw !== 'string') return { error: `${label} must be text.` };
  const canonical = canonicalPhone(raw);
  if (!canonical) return { error: `${label} must be a valid Somaliland mobile number (for example 063 4259981).` };
  return { value: formatPhoneLocal(raw), canonical };
}

function unknownKeys(body, allowed) {
  return Object.keys(body).filter((k) => !allowed.includes(k));
}

// Registration body (online + replay). Strict: unknown / forbidden keys
// (fee, zone_id, group_id, status, ...) are refused, never silently ignored.
function validateRegistrationInput(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b) return { error: 'A JSON object is required.' };
  const unknown = unknownKeys(b, [...REGISTRATION_KEYS, 'action_uuid']);
  if (unknown.length) return { error: `Not accepted from a collector: ${unknown.join(', ')}.` };
  if (typeof b.action_uuid !== 'string' || !UUID_RE.test(b.action_uuid)) return { error: 'action_uuid must be a valid UUID.' };

  const out = { action_uuid: b.action_uuid.toLowerCase() };
  if (b.customer_type !== undefined && b.customer_type !== null) {
    if (!['residential', 'commercial'].includes(b.customer_type)) return { error: 'customer_type must be residential or commercial.' };
    out.customer_type = b.customer_type;
  }
  if (typeof b.name !== 'string' || b.name.trim().length < 2 || b.name.trim().length > 100) return { error: 'name is required (2-100 characters).' };
  out.name = b.name.trim();
  const phone = validPhone(b.phone, 'phone');
  if (phone.error) return { error: phone.error };
  out.phone = phone.value;
  out.phoneCanonical = phone.canonical;
  if (b.alternate_phone !== undefined && b.alternate_phone !== null && String(b.alternate_phone).trim() !== '') {
    const alt = validPhone(b.alternate_phone, 'alternate_phone');
    if (alt.error) return { error: alt.error };
    out.alternate_phone = alt.value;
    out.alternateCanonical = alt.canonical;
  }
  const door = optStr(b.door_number);
  if (!door || !/^\d{1,20}$/.test(door)) return { error: 'door_number is required and must contain digits only (max 20).' };
  out.door_number = door;
  if (typeof b.address_line !== 'string' || b.address_line.trim().length < 3 || b.address_line.trim().length > 200) return { error: 'address_line (address or landmark) is required (3-200 characters).' };
  out.address_line = b.address_line.trim();
  if (b.business_name !== undefined && b.business_name !== null && b.business_name !== '') {
    if (typeof b.business_name !== 'string' || b.business_name.trim().length > 150) return { error: 'business_name must be at most 150 characters.' };
    out.business_name = b.business_name.trim();
  }
  if (b.notes !== undefined && b.notes !== null && b.notes !== '') {
    if (typeof b.notes !== 'string' || b.notes.length > 500) return { error: 'notes must be at most 500 characters.' };
    out.notes = b.notes.trim();
  }
  const hasLat = b.lat !== undefined && b.lat !== null;
  const hasLng = b.lng !== undefined && b.lng !== null;
  if (hasLat !== hasLng) return { error: 'lat and lng must be given together.' };
  if (hasLat) {
    if (typeof b.lat !== 'number' || typeof b.lng !== 'number' || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)
      || b.lat < -90 || b.lat > 90 || b.lng < -180 || b.lng > 180 || (b.lat === 0 && b.lng === 0)) {
      return { error: 'lat / lng must be a real GPS position.' };
    }
    out.lat = b.lat;
    out.lng = b.lng;
  }
  const route = parseId(b.route_id);
  if (Number.isNaN(route)) return { error: 'route_id must be a positive integer.' };
  out.route_id = route;
  return { value: out };
}

// ---------------------------------------------------------------------
// The collector's own context (everything derived server side)
// ---------------------------------------------------------------------
async function loadCollectorContext(userId, client = pool) {
  const emp = (await client.query(
    `SELECT id, employee_type, collector_type, commercial_shift, status FROM employees WHERE user_id = $1 ORDER BY id LIMIT 1`, [userId])).rows[0] || null;
  const routes = (await client.query(
    `SELECT r.id, r.code, r.name, r.group_id, r.cashier_user_id, g.zone_id, g.leader_user_id, g.name AS group_name,
            g.default_fee, g.default_fee_currency, g.default_billing_type, z.name AS zone_name
     FROM routes r JOIN groups g ON g.id = r.group_id JOIN zones z ON z.id = g.zone_id
     WHERE r.collector_user_id = $1 AND r.status = 'active' AND g.status = 'active'
     ORDER BY r.id`, [userId])).rows;
  return { employee: emp, routes };
}

// The users who may approve a customer of this Sub Zone: the active Cashier
// assigned to the Sub Zone, and the Group's leader when he is a Cashier — in
// the Sub Zone's district (lib/cashierScope applies the same district rule).
async function loadApprovers(route, client = pool) {
  const ids = [route.cashier_user_id, route.leader_user_id].filter((x) => Number.isInteger(x));
  if (!ids.length) return [];
  const r = await client.query(
    `SELECT id FROM v2_users WHERE id = ANY($1::int[]) AND role = 'cashier' AND is_active = TRUE AND zone = $2 ORDER BY id`,
    [ids, route.zone_name]);
  return r.rows.map((x) => x.id);
}

const registrantView = (c) => ({
  id: c.id, customer_number: c.customer_number, door_number: c.door_number, name: c.name, business_name: c.business_name,
  phone: c.phone, alternate_phone: c.alternate_phone, address_line: c.address_line, notes: c.notes, customer_type: c.customer_type,
  lat: c.lat === null ? null : Number(c.lat), lng: c.lng === null ? null : Number(c.lng), status: c.status,
  rejection_reason: c.rejection_reason ?? null, rejected_at: c.rejected_at ?? null, approved_at: c.approved_at ?? null,
  created_at: c.created_at, route_id: c.route_id, route_name: c.route_name ?? null, group_name: c.group_name ?? null,
});

const VIEW_SELECT = `SELECT c.*, COALESCE(r.name, r.code) AS route_name, g.name AS group_name
  FROM customers c LEFT JOIN routes r ON r.id = c.route_id LEFT JOIN groups g ON g.id = c.group_id`;

// ---------------------------------------------------------------------
// Notifications (best effort, after commit; bilingual)
// ---------------------------------------------------------------------
async function zoneManagers(zoneName, client = pool) {
  if (!zoneName) return [];
  return (await client.query(`SELECT id FROM v2_users WHERE role = 'gudoomiye' AND is_active = TRUE AND zone = $1 ORDER BY id`, [zoneName])).rows.map((r) => r.id);
}

async function notifyMany(recipients, { eventType, title, body, entityType, entityId }, exclude = null) {
  for (const recipientId of [...new Set(recipients)]) {
    if (exclude !== null && recipientId === exclude) continue;
    try { await createStaffNotification({ recipientId, eventType, title, body, entityType, entityId }); } catch (e) { logNotificationFailure(eventType, e); }
  }
}

async function notifyApprovers(route, customer, collector, kind) {
  try {
    const approvers = await loadApprovers(route);
    const managers = await zoneManagers(route.zone_name);
    const edited = kind === 'edited';
    await notifyMany([...approvers, ...managers], {
      eventType: edited ? 'customer.registration_edited' : 'customer.registered',
      title: edited
        ? bilingual('Diiwaangelinta macmiilka waa la wadaagay mar kale', 'A customer registration was updated')
        : bilingual('Macmiil cusub ayaa sugaya oggolaansho', 'New customer awaiting approval'),
      body: `${collector.full_name || collector.username}: ${customer.name} (${route.group_name} / ${route.name || route.code})`,
      entityType: 'customer', entityId: customer.id,
    }, collector.id);
  } catch (e) { logNotificationFailure('customer.registered', e); }
}

// No approver for the Sub Zone: tell the district manager and the owner, at
// most once per Sub Zone per day, so the setup gap gets fixed.
async function notifyNoApprover(route, collector) {
  try {
    const seen = await pool.query(
      `SELECT 1 FROM v2_staff_notifications WHERE event_type = 'customer.no_approver' AND entity_type = 'route' AND entity_id = $1 AND created_at > NOW() - INTERVAL '24 hours' LIMIT 1`, [route.id]);
    if (seen.rows.length) return;
    const admins = (await pool.query(`SELECT id FROM v2_users WHERE role = 'admin' AND is_active = TRUE ORDER BY id`)).rows.map((r) => r.id);
    await notifyMany([...admins, ...(await zoneManagers(route.zone_name))], {
      eventType: 'customer.no_approver',
      title: bilingual('Sub Zone-ka ma laha qof oggolaanaya macaamiisha cusub', 'This Sub Zone has no approver for new customers'),
      body: `${collector.full_name || collector.username} (${route.group_name} / ${route.name || route.code})`,
      entityType: 'route', entityId: route.id,
    });
  } catch (e) { logNotificationFailure('customer.no_approver', e); }
}

async function notifyCollector(customer, approved, reason) {
  if (!Number.isInteger(customer.registered_by)) return;
  try {
    await createStaffNotification({
      recipientId: customer.registered_by,
      eventType: approved ? 'customer.approved' : 'customer.rejected',
      title: approved ? bilingual('Macmiilkaaga waa la ansixiyay', 'Your customer was approved') : bilingual('Macmiilkaaga waa la diiday', 'Your customer was rejected'),
      body: approved ? `${customer.name}` : `${customer.name}: ${reason}`,
      entityType: 'customer', entityId: customer.id,
    });
  } catch (e) { logNotificationFailure('customer.decision', e); }
}

// ---------------------------------------------------------------------
// Duplicate phone (any status except rejected), serialised per phone
// ---------------------------------------------------------------------
async function lockPhones(client, canonicals) {
  for (const c of [...new Set(canonicals.filter(Boolean))].sort()) {
    await client.query('SELECT pg_advisory_xact_lock(7405002, hashtext($1))', [c]);
  }
}

async function phoneTaken(client, canonicals, excludeId = null) {
  const list = canonicals.filter(Boolean);
  if (!list.length) return false;
  const r = await client.query(
    `SELECT 1 FROM customers
     WHERE status <> '${STATUS_REJECTED}' AND ($2::int IS NULL OR id <> $2)
       AND (${sqlCanonicalPhone('phone')} = ANY($1::text[]) OR ${sqlCanonicalPhone('alternate_phone')} = ANY($1::text[]) OR ${sqlCanonicalPhone('whatsapp')} = ANY($1::text[]))
     LIMIT 1`, [list, excludeId]);
  return r.rows.length > 0;
}

// Never says which customer: only that the number is already registered.
const DUPLICATE = () => fail(409, 'DUPLICATE_CUSTOMER', 'A customer with this phone number already exists.');

// What the registration form needs: his own Sub Zones (never anyone else's),
// the customer type his profile allows (DR-7) and how many registrations he
// has left today.
async function registrationOptions(user) {
  const ctx = await loadCollectorContext(user.id);
  const used = (await pool.query(
    `SELECT COUNT(*)::int AS n FROM customers WHERE registered_by = $1 AND registered_via = 'collector' AND created_at > NOW() - INTERVAL '24 hours'`, [user.id])).rows[0].n;
  const routes = [];
  for (const r of ctx.routes) routes.push({ id: r.id, name: r.name || r.code, group_name: r.group_name, has_approver: (await loadApprovers(r)).length > 0 });
  return {
    ready: !!ctx.employee && ctx.employee.employee_type === 'collector' && ctx.employee.status !== 'archived' && routes.length > 0,
    allowed_type: ctx.employee && ctx.employee.collector_type === 'commercial' ? 'commercial' : 'residential',
    routes, daily_limit: dailyLimit(), remaining_today: Math.max(0, dailyLimit() - used),
  };
}

// ---------------------------------------------------------------------
// Register (online + offline replay share this)
// ---------------------------------------------------------------------
async function registerCustomer({ user, input, source }) {
  const ctx = await loadCollectorContext(user.id);
  if (!ctx.employee || ctx.employee.employee_type !== 'collector' || ctx.employee.status === 'archived') {
    return fail(403, 'NO_COLLECTOR_PROFILE', 'Your collector profile is not set up. Ask the office.');
  }
  if (!ctx.routes.length) return fail(403, 'NO_SUBZONE', 'You have no Sub Zone assigned. Ask the office.');
  let route;
  if (input.route_id) {
    route = ctx.routes.find((r) => r.id === input.route_id);
    if (!route) return fail(403, 'NOT_YOUR_SUBZONE', 'That Sub Zone is not one of yours.');
  } else if (ctx.routes.length === 1) {
    [route] = ctx.routes;
  } else {
    return fail(400, 'SUBZONE_REQUIRED', 'Choose the Sub Zone of this customer.');
  }
  // DR-7: a commercial collector registers commercial customers, any other
  // collector residential ones.
  const allowedType = ctx.employee.collector_type === 'commercial' ? 'commercial' : 'residential';
  if (input.customer_type && input.customer_type !== allowedType) {
    return fail(403, 'DR7_BLOCK', `Your collector profile only allows ${allowedType} customers.`);
  }
  if (allowedType === 'commercial' && !input.business_name) return fail(400, 'VALIDATION', 'business_name is required for a commercial customer.');

  const approvers = await loadApprovers(route);
  const collector = (await pool.query('SELECT id, username, full_name FROM v2_users WHERE id = $1', [user.id])).rows[0] || { id: user.id, username: user.username };

  const client = await pool.connect();
  let customer;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(7405003, $1)', [user.id]);
    // Idempotency first: an exact replay costs nothing and returns the original.
    const prior = (await client.query(`${VIEW_SELECT} WHERE c.registered_by = $1 AND c.client_action_uuid = $2`, [user.id, input.action_uuid])).rows[0];
    if (prior) {
      await client.query('ROLLBACK');
      return { kind: 'already_applied', customer: registrantView(prior) };
    }
    if (!approvers.length) {
      await client.query('ROLLBACK');
      await notifyNoApprover(route, collector);
      return fail(409, 'NO_APPROVER', 'This Sub Zone has no cashier or leader to approve new customers yet. The office was told. Try again later.');
    }
    const recent = (await client.query(
      `SELECT created_at FROM customers WHERE registered_by = $1 AND registered_via = 'collector' AND created_at > NOW() - INTERVAL '24 hours' ORDER BY created_at ASC`, [user.id])).rows;
    if (recent.length >= dailyLimit()) {
      await client.query('ROLLBACK');
      const retryAfterSec = Math.max(60, Math.ceil((new Date(recent[0].created_at).getTime() + DAY_MS - Date.now()) / 1000));
      return fail(429, 'RATE_LIMITED', 'You registered too many customers today. Try again later.', { retryAfterSec });
    }
    await lockPhones(client, [input.phoneCanonical, input.alternateCanonical]);
    if (await phoneTaken(client, [input.phoneCanonical, input.alternateCanonical])) {
      await client.query('ROLLBACK');
      return DUPLICATE();
    }
    const { createCustomer } = require('../routes/customers');
    const created = await createCustomer(user, {
      customer_type: allowedType,
      name: input.name,
      business_name: input.business_name,
      phone: input.phone,
      alternate_phone: input.alternate_phone,
      address_line: input.address_line,
      notes: input.notes,
      lat: input.lat,
      lng: input.lng,
      zone_id: route.zone_id,
      group_id: route.group_id,
      route_id: route.id,
      door_number: input.door_number,
      commercial_shift: allowedType === 'commercial' ? (ctx.employee.commercial_shift || 'day') : undefined,
      // The collector never prices: the Group's defaults pre-fill the proposal and the approver confirms.
      fee: route.default_fee === null || route.default_fee === undefined ? null : Number(route.default_fee),
      fee_currency: route.default_fee_currency || undefined,
      billing_type: route.default_billing_type || undefined,
    }, client, { status: STATUS_PENDING, registeredVia: 'collector', clientActionUuid: input.action_uuid });
    if (!created.customer) {
      await client.query('ROLLBACK');
      const e = created.body && created.body.error ? created.body.error : {};
      return fail(created.status || 500, e.code || 'INTERNAL', e.message || 'Failed to register the customer.');
    }
    await client.query('COMMIT');
    customer = created.customer;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err && err.code === '23505' && err.constraint === 'uq_customers_client_action') {
      // Two concurrent replays of the same action: the first one won.
      const prior = (await pool.query(`${VIEW_SELECT} WHERE c.registered_by = $1 AND c.client_action_uuid = $2`, [user.id, input.action_uuid])).rows[0];
      if (prior) return { kind: 'already_applied', customer: registrantView(prior) };
    }
    logger.error('collector_customer_register_failed', { message: err && err.message });
    throw err;
  } finally {
    client.release();
  }
  await logAudit({
    actorId: user.id, actorUsername: user.username, action: 'customer.register', entityType: 'customer', entityId: customer.id,
    before: null, after: { customer_number: customer.customer_number, name: customer.name, route_id: route.id, source, action_uuid: input.action_uuid },
  }).catch((e) => logger.error('collector_customer_register_audit_failed', { message: e && e.message }));
  await notifyApprovers(route, customer, collector, 'registered');
  const view = (await pool.query(`${VIEW_SELECT} WHERE c.id = $1`, [customer.id])).rows[0];
  return { kind: 'ok', customer: registrantView(view) };
}

// ---------------------------------------------------------------------
// The collector edits his own pending / rejected registration
// ---------------------------------------------------------------------
async function editRegistration({ user, customerId, body }) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b) return fail(400, 'VALIDATION', 'A JSON object is required.');
  const unknown = unknownKeys(b, EDIT_KEYS);
  if (unknown.length) return fail(400, 'VALIDATION', `Only name, phone and address can be edited. Not accepted: ${unknown.join(', ')}.`);
  const patch = {};
  const canon = [];
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || b.name.trim().length < 2 || b.name.trim().length > 100) return fail(400, 'VALIDATION', 'name must be 2-100 characters.');
    patch.name = b.name.trim();
  }
  if (b.phone !== undefined) {
    const p = validPhone(b.phone, 'phone');
    if (p.error) return fail(400, 'VALIDATION', p.error);
    patch.phone = p.value;
    canon.push(p.canonical);
  }
  if (b.address_line !== undefined) {
    if (typeof b.address_line !== 'string' || b.address_line.trim().length < 3 || b.address_line.trim().length > 200) return fail(400, 'VALIDATION', 'address_line must be 3-200 characters.');
    patch.address_line = b.address_line.trim();
  }
  if (!Object.keys(patch).length) return fail(400, 'VALIDATION', 'Nothing to change.');

  const client = await pool.connect();
  let before;
  let after;
  try {
    await client.query('BEGIN');
    await lockPhones(client, canon);
    before = (await client.query('SELECT * FROM customers WHERE id = $1 AND registered_by = $2 AND registered_via = \'collector\' FOR UPDATE', [customerId, user.id])).rows[0];
    // Another collector's customer and a missing one look the same.
    if (!before) { await client.query('ROLLBACK'); return fail(404, 'NOT_FOUND', 'Customer not found.'); }
    if (!UNAPPROVED_STATUSES.includes(before.status)) {
      await client.query('ROLLBACK');
      return fail(409, 'NOT_EDITABLE', 'This customer was already approved; it can no longer be edited from the app.');
    }
    const changed = Object.keys(patch).filter((k) => String(before[k] ?? '') !== String(patch[k]));
    if (!changed.length && before.status === STATUS_PENDING) { await client.query('ROLLBACK'); return { kind: 'ok', unchanged: true, customer: registrantView((await pool.query(`${VIEW_SELECT} WHERE c.id = $1`, [customerId])).rows[0]) }; }
    if (!changed.length) { await client.query('ROLLBACK'); return fail(400, 'NO_CHANGE', 'Fix what the office asked for before sending it again.'); }
    // Back in the queue: EVERY number it carries must be free again (a rejected
    // registration was outside the duplicate check, so another customer may have
    // taken its number since), not only a number changed in this edit.
    const carried = [patch.phone !== undefined ? canon[0] : canonicalPhone(before.phone), canonicalPhone(before.alternate_phone), canonicalPhone(before.whatsapp)];
    await lockPhones(client, carried);
    if (await phoneTaken(client, carried, customerId)) { await client.query('ROLLBACK'); return DUPLICATE(); }
    const keys = changed;
    const sets = keys.map((k, i) => `${k} = $${i + 1}`);
    const values = keys.map((k) => patch[k]);
    values.push(customerId);
    // An edited rejected registration goes back to the approver's queue.
    after = (await client.query(
      `UPDATE customers SET ${sets.join(', ')}, status = '${STATUS_PENDING}', rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $${values.length} RETURNING *`, values)).rows[0];
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await logAudit({
    actorId: user.id, actorUsername: user.username, action: 'customer.registration_edited', entityType: 'customer', entityId: after.id,
    before: { name: before.name, phone: before.phone, address_line: before.address_line, status: before.status, rejection_reason: before.rejection_reason },
    after: { name: after.name, phone: after.phone, address_line: after.address_line, status: after.status },
  }).catch((e) => logger.error('collector_customer_edit_audit_failed', { message: e && e.message }));
  const ctx = await loadCollectorContext(user.id);
  const route = ctx.routes.find((r) => r.id === after.route_id);
  const collector = (await pool.query('SELECT id, username, full_name FROM v2_users WHERE id = $1', [user.id])).rows[0];
  if (route) await notifyApprovers(route, after, collector, 'edited');
  return { kind: 'ok', customer: registrantView((await pool.query(`${VIEW_SELECT} WHERE c.id = $1`, [after.id])).rows[0]) };
}

function pageParams(q) {
  const pageRaw = q.page === undefined || q.page === '' ? 1 : Number(q.page);
  const sizeRaw = q.page_size === undefined || q.page_size === '' ? PAGE_SIZE_DEFAULT : Number(q.page_size);
  if (!Number.isInteger(pageRaw) || pageRaw < 1) return { error: 'page must be a positive integer.' };
  if (!Number.isInteger(sizeRaw) || sizeRaw < 1) return { error: 'page_size must be a positive integer.' };
  const limit = Math.min(sizeRaw, PAGE_SIZE_MAX);
  return { page: pageRaw, limit, offset: (pageRaw - 1) * limit };
}

// The collector's OWN registrations (any status of the registration flow).
async function listOwn(user, query) {
  const pg = pageParams(query);
  if (pg.error) return fail(400, 'VALIDATION', pg.error);
  const status = query.status === undefined || query.status === '' ? null : String(query.status);
  const choices = ['pending', 'rejected', 'approved'];
  if (status !== null && !choices.includes(status)) return fail(400, 'VALIDATION', `status must be one of: ${choices.join(', ')}.`);
  // 'approved' = every status a customer has once approved (active / suspended / archived).
  const cond = status === 'approved' ? `c.status NOT IN ${UNAPPROVED_SQL}` : status ? `c.status = '${status}'` : 'TRUE';
  const where = `WHERE c.registered_by = $1 AND c.registered_via = 'collector' AND ${cond}`;
  const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM customers c ${where}`, [user.id])).rows[0].n;
  const rows = (await pool.query(`${VIEW_SELECT} ${where} ORDER BY c.created_at DESC, c.id DESC LIMIT $2 OFFSET $3`, [user.id, pg.limit, pg.offset])).rows;
  const counts = (await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending')::int AS pending, COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
            COUNT(*) FILTER (WHERE status NOT IN ${UNAPPROVED_SQL})::int AS approved
     FROM customers WHERE registered_by = $1 AND registered_via = 'collector'`, [user.id])).rows[0];
  return { kind: 'ok', rows: rows.map((r) => ({ ...registrantView(r), approved: !UNAPPROVED_STATUSES.includes(r.status) })), meta: { total, page: pg.page, page_size: pg.limit, pages: Math.max(1, Math.ceil(total / pg.limit)), counts } };
}

// ---------------------------------------------------------------------
// Approver scope (fail closed)
//   admin -> all; gudoomiye -> his district; cashier -> his Sub Zones
//   (routes.cashier_user_id = him OR groups.leader_user_id = him); anyone
//   else, or an unresolved scope -> none.
// ---------------------------------------------------------------------
async function resolveApproverScope(user, client = pool) {
  const role = roleOf(user);
  if (role === 'admin') return { mode: 'all' };
  if (role === 'gudoomiye') {
    const zs = await resolveZoneScope(user, { scopedRoles: ['gudoomiye'], client });
    return zs.mode === 'zone' ? { mode: 'zone', zoneId: zs.zoneId } : { mode: 'none' };
  }
  if (role === 'cashier') {
    const s = await resolveCashierScope(user, client);
    return s.routeIds.length ? { mode: 'routes', routeIds: s.routeIds, zoneId: s.zoneId } : { mode: 'none' };
  }
  return { mode: 'none' };
}

// SQL condition over customers alias `c`; pushes its parameter onto `params`.
function scopeCondition(scope, params, c = 'c') {
  if (scope.mode === 'all') return 'TRUE';
  if (scope.mode === 'zone') { params.push(scope.zoneId); return `${c}.zone_id = $${params.length}`; }
  if (scope.mode === 'routes') { params.push(scope.routeIds); return `${c}.route_id = ANY($${params.length}::int[])`; }
  return 'FALSE';
}

function inScope(scope, row) {
  if (scope.mode === 'all') return true;
  if (scope.mode === 'zone') return Number(row.zone_id) === Number(scope.zoneId);
  if (scope.mode === 'routes') return row.route_id !== null && scope.routeIds.includes(Number(row.route_id));
  return false;
}

const PENDING_SELECT = `SELECT c.id, c.customer_number, c.door_number, c.name, c.business_name, c.phone, c.alternate_phone, c.address_line, c.notes,
    c.customer_type, c.lat, c.lng, c.status, c.fee, c.fee_currency, c.billing_type, c.zone_id, c.group_id, c.route_id,
    c.registered_by, c.registered_at, c.created_at, c.rejection_reason, c.rejected_at, c.approved_at,
    z.name AS zone_name, g.name AS group_name, COALESCE(r.name, r.code) AS route_name,
    COALESCE(u.full_name, u.username) AS registered_by_name
  FROM customers c
  JOIN zones z ON z.id = c.zone_id
  LEFT JOIN groups g ON g.id = c.group_id
  LEFT JOIN routes r ON r.id = c.route_id
  LEFT JOIN v2_users u ON u.id = c.registered_by`;

// Staff queue of collector registrations in the caller's scope.
async function listPending(user, query) {
  const pg = pageParams(query);
  if (pg.error) return fail(400, 'VALIDATION', pg.error);
  const status = query.status === undefined || query.status === '' ? 'pending' : String(query.status);
  if (!['pending', 'rejected', 'all'].includes(status)) return fail(400, 'VALIDATION', 'status must be pending, rejected or all.');
  const scope = await resolveApproverScope(user);
  if (scope.mode === 'none') return { kind: 'ok', rows: [], meta: { total: 0, page: pg.page, page_size: pg.limit, pages: 1 } };
  const params = [];
  const conds = [scopeCondition(scope, params), `c.registered_via = 'collector'`];
  conds.push(status === 'all' ? `c.status IN ${UNAPPROVED_SQL}` : `c.status = '${status}'`);
  if (query.collector_id !== undefined && query.collector_id !== '') {
    const id = parseId(query.collector_id);
    if (!id) return fail(400, 'VALIDATION', 'collector_id must be a positive integer.');
    params.push(id); conds.push(`c.registered_by = $${params.length}`);
  }
  if (typeof query.q === 'string' && query.q.trim()) {
    params.push(`%${query.q.trim().slice(0, 100)}%`);
    conds.push(`(c.name ILIKE $${params.length} OR c.phone ILIKE $${params.length} OR c.customer_number ILIKE $${params.length})`);
  }
  const where = `WHERE ${conds.join(' AND ')}`;
  const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM customers c ${where}`, params)).rows[0].n;
  const rows = (await pool.query(
    `${PENDING_SELECT} ${where} ORDER BY c.created_at ASC, c.id ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pg.limit, pg.offset])).rows;
  return { kind: 'ok', rows, meta: { total, page: pg.page, page_size: pg.limit, pages: Math.max(1, Math.ceil(total / pg.limit)) } };
}

// Pending head-count in the caller's scope (sidebar badge, dashboards).
async function countPending(user, client = pool) {
  const scope = await resolveApproverScope(user, client);
  if (scope.mode === 'none') return 0;
  const params = [];
  const cond = scopeCondition(scope, params);
  return (await client.query(`SELECT COUNT(*)::int AS n FROM customers c WHERE c.status = '${STATUS_PENDING}' AND ${cond}`, params)).rows[0].n;
}

// ---------------------------------------------------------------------
// Approve / reject (row lock; maker-checker; scope)
// ---------------------------------------------------------------------
async function lockForDecision(client, user, customerId) {
  const scope = await resolveApproverScope(user, client);
  if (scope.mode === 'none') return fail(403, 'FORBIDDEN', 'You cannot approve or reject customers.');
  const c = (await client.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [customerId])).rows[0];
  if (!c) return fail(404, 'NOT_FOUND', 'Customer not found.');
  // Out of scope looks the same as the customers detail route: forbidden.
  if (!inScope(scope, c)) return fail(403, 'FORBIDDEN', 'You do not have access to this customer.');
  if (Number(c.registered_by) === Number(user.id)) return fail(403, 'MAKER_CHECKER', 'You cannot approve or reject a customer you registered yourself.');
  if (c.status !== STATUS_PENDING) return fail(409, 'NOT_PENDING', 'This customer is no longer waiting for approval.', { current_status: c.status });
  return { kind: 'ok', customer: c, scope };
}

async function approveRegistration({ user, customerId, body }) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const unknown = unknownKeys(b, APPROVAL_EDIT_KEYS);
  if (unknown.length) return fail(400, 'VALIDATION', `Not accepted on approval: ${unknown.join(', ')}.`);
  const { validateCustomerInput } = require('../routes/customers');
  const picked = {};
  for (const k of APPROVAL_EDIT_KEYS) if (b[k] !== undefined) picked[k] = b[k];
  const { errors, data } = validateCustomerInput(picked, { partial: true });
  if (errors.length) return fail(400, 'VALIDATION', errors.join(' '));

  const client = await pool.connect();
  let before;
  let after;
  try {
    await client.query('BEGIN');
    const locked = await lockForDecision(client, user, customerId);
    if (locked.kind === 'error') { await client.query('ROLLBACK'); return locked; }
    before = locked.customer;
    const edits = { ...data };
    if (edits.route_id !== undefined) {
      if (edits.route_id === null) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', 'A Sub Zone is required.'); }
      const rt = (await client.query(
        `SELECT r.id, r.group_id, g.zone_id FROM routes r JOIN groups g ON g.id = r.group_id WHERE r.id = $1 AND r.status = 'active' AND g.status = 'active'`, [edits.route_id])).rows[0];
      if (!rt || Number(rt.zone_id) !== Number(before.zone_id)) { await client.query('ROLLBACK'); return fail(400, 'VALIDATION', 'The selected Sub Zone is not valid for this customer\'s district.'); }
      if (!inScope(locked.scope, { zone_id: rt.zone_id, route_id: rt.id })) { await client.query('ROLLBACK'); return fail(403, 'FORBIDDEN', 'That Sub Zone is outside your scope.'); }
      edits.group_id = rt.group_id;
    }
    const effectiveFee = edits.fee !== undefined ? edits.fee : (before.fee === null ? null : Number(before.fee));
    if (effectiveFee === null || !(Number(effectiveFee) > 0)) {
      await client.query('ROLLBACK');
      return fail(400, 'FEE_REQUIRED', 'Set the monthly fee before approving: this customer has no fee yet.');
    }
    const keys = Object.keys(edits);
    const sets = keys.map((k, i) => `${k} = $${i + 1}`);
    const values = keys.map((k) => edits[k]);
    values.push(user.id, customerId);
    // Activation IS the creation step of a normal customer: from here the
    // regular engines (daily lists, auto-billing, map, debts) pick him up.
    after = (await client.query(
      `UPDATE customers SET ${sets.length ? `${sets.join(', ')}, ` : ''}status = 'active', approved_by = $${values.length - 1}, approved_at = CURRENT_TIMESTAMP,
         rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $${values.length} AND status = '${STATUS_PENDING}' RETURNING *`, values)).rows[0];
    if (!after) { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', 'This customer is no longer waiting for approval.'); }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err && err.code === '23505') return fail(409, 'DUPLICATE', 'That value is already used by another customer.');
    throw err;
  } finally {
    client.release();
  }
  const override = roleOf(user) === 'admin';
  await logAudit({
    actorId: user.id, actorUsername: user.username, action: 'customer.registration_approved', entityType: 'customer', entityId: after.id,
    before: { status: before.status, fee: before.fee, fee_currency: before.fee_currency, billing_type: before.billing_type, route_id: before.route_id },
    after: { status: after.status, fee: after.fee, fee_currency: after.fee_currency, billing_type: after.billing_type, route_id: after.route_id, approver_role: roleOf(user), admin_override: override },
  }).catch((e) => logger.error('customer_approve_audit_failed', { message: e && e.message }));
  await notifyCollector(after, true, null);
  return { kind: 'ok', customer: (await pool.query(`${PENDING_SELECT} WHERE c.id = $1`, [after.id])).rows[0] };
}

async function rejectRegistration({ user, customerId, body }) {
  const reason = body && typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) return fail(400, 'VALIDATION', `reason is required (${REASON_MIN}-${REASON_MAX} characters).`);
  const client = await pool.connect();
  let before;
  let after;
  try {
    await client.query('BEGIN');
    const locked = await lockForDecision(client, user, customerId);
    if (locked.kind === 'error') { await client.query('ROLLBACK'); return locked; }
    before = locked.customer;
    after = (await client.query(
      `UPDATE customers SET status = '${STATUS_REJECTED}', rejected_by = $1, rejected_at = CURRENT_TIMESTAMP, rejection_reason = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND status = '${STATUS_PENDING}' RETURNING *`, [user.id, reason, customerId])).rows[0];
    if (!after) { await client.query('ROLLBACK'); return fail(409, 'NOT_PENDING', 'This customer is no longer waiting for approval.'); }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await logAudit({
    actorId: user.id, actorUsername: user.username, action: 'customer.registration_rejected', entityType: 'customer', entityId: after.id,
    before: { status: before.status }, after: { status: after.status, reason, approver_role: roleOf(user), admin_override: roleOf(user) === 'admin' },
  }).catch((e) => logger.error('customer_reject_audit_failed', { message: e && e.message }));
  await notifyCollector(after, false, reason);
  return { kind: 'ok', customer: (await pool.query(`${PENDING_SELECT} WHERE c.id = $1`, [after.id])).rows[0] };
}

module.exports = {
  STATUS_PENDING, STATUS_REJECTED, UNAPPROVED_STATUSES, UNAPPROVED_SQL, REASON_MIN, REASON_MAX,
  validateRegistrationInput, registrationOptions, registerCustomer, editRegistration, listOwn, listPending, countPending,
  approveRegistration, rejectRegistration, resolveApproverScope, scopeCondition, inScope, loadCollectorContext, loadApprovers,
};
