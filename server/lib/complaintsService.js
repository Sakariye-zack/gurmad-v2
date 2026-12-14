const { pool, logAudit, logPortalAudit } = require('../db');
const { createPortalNotification } = require('./portalNotifications');

// Phase 5 — Complaints. The ONE shared implementation, imported directly by
// BOTH routes/complaints.js (staff) and the 3 new routes on
// routes/customerPortal.js (customer) — per the approved contract
// (Implementation Spec §5), no business logic is duplicated between the
// two API surfaces.
//
// Collector money chain, phase 6: status 'escalated' (the Cashier / Group
// leader reported the complaint to the district manager), an append-only
// complaint_events timeline, Sub Zone scoping for the cashier, and
// transactional / row-locked status changes. The customer never sees
// anything internal: see toCustomerView.

const LEGAL_TRANSITIONS = {
  pending: ['in_progress'],
  in_progress: ['resolved'],
  // An escalated complaint is the manager's: he resolves it (with a note) or
  // returns it to the leader (lib/complaintsEscalation.js). Nothing else.
  escalated: ['resolved'],
  resolved: ['closed'],
  closed: [],
};

const STATUSES = ['pending', 'in_progress', 'escalated', 'resolved', 'closed'];

// Only Admin/Gudoomiye may transition status, assign, set priority, or
// reply — derived directly from the approved RBAC matrix (every other role
// is explicitly read-only or no-access), reconfirmed explicitly for the
// Closed transition by the user's own Clarification 1. The Cashier / Group
// leader has his own narrower actions (notes, in-progress, resolve own,
// escalate) in lib/complaintsEscalation.js.
const MANAGEMENT_ROLES = ['admin', 'gudoomiye'];

const NOTE_MIN = 5;
const NOTE_MAX = 500;

// What the customer is told. 'escalated' is internal: the customer just sees
// that his complaint is under review.
const CUSTOMER_STATUS = { escalated: 'under_review' };

// Audit row written on the SAME connection / transaction as the change it
// describes: the change and its audit commit or roll back together.
async function auditTx(conn, { actor, action, entityId, before, after }) {
  await conn.query(
    `INSERT INTO v2_audit_log (actor_id, actor_username, action, entity_type, entity_id, before_data, after_data)
     VALUES ($1, $2, $3, 'complaint', $4, $5, $6)`,
    [actor.id, actor.username || null, action, entityId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]);
}

async function addEvent(conn, { complaintId, type, actor = null, from = null, to = null, note = null }) {
  await conn.query(
    `INSERT INTO complaint_events (complaint_id, event_type, actor_user_id, actor_role, from_status, to_status, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [complaintId, type, actor ? actor.id : null, actor ? String(actor.role || '').toLowerCase() || null : null, from, to, note]);
}

async function createComplaint({ customerId, title, description, priority = 'medium', source = 'customer', createdBy = null }, client = pool) {
  const r = await client.query(
    `INSERT INTO complaints (customer_id, title, description, priority, source, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [customerId, title, description, priority, source, createdBy]
  );
  const complaint = r.rows[0];
  await client.query(
    `INSERT INTO complaint_events (complaint_id, event_type, actor_user_id, actor_role, to_status) VALUES ($1, 'created', $2, $3, 'pending')`,
    [complaint.id, source === 'staff' ? createdBy : null, source === 'staff' ? 'staff' : 'customer']);
  if (source === 'staff') {
    await logAudit({ actorId: createdBy, action: 'create', entityType: 'complaint', entityId: complaint.id, after: complaint });
  } else {
    await logPortalAudit({ customerId, action: 'complaint_submitted', details: { complaintId: complaint.id } });
  }
  return toCustomerView(complaint, source === 'staff' ? { keepAll: true } : {});
}

// The customer's own view of a complaint row: an explicit allow-list (never
// `SELECT *` straight through) so no internal field — escalation, return and
// resolution notes, who handled it — can leak. 'escalated' is shown as
// 'under_review'. `keepAll` is used by the staff create path, which returns
// the raw row to a staff caller.
function toCustomerView(row, { keepAll = false } = {}) {
  if (!row) return row;
  if (keepAll) return row;
  const out = {
    id: row.id, customer_id: row.customer_id, title: row.title, description: row.description,
    status: CUSTOMER_STATUS[row.status] || row.status, priority: row.priority, source: row.source,
    admin_reply: row.admin_reply, replied_at: row.replied_at, resolved_at: row.resolved_at, closed_at: row.closed_at,
    created_at: row.created_at, updated_at: row.updated_at,
  };
  if (row.assigned_to_name !== undefined) out.assigned_to_name = row.assigned_to_name;
  if (row.attachments !== undefined) out.attachments = row.attachments;
  return out;
}

async function getComplaintsForCustomer({ customerId, limit = 100, offset = 0 }, client = pool) {
  const r = await client.query(
    `SELECT id, title, description, status, priority, admin_reply, replied_at, created_at
     FROM complaints WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [customerId, limit, offset]
  );
  return r.rows.map((row) => ({ ...row, status: CUSTOMER_STATUS[row.status] || row.status }));
}

// Ownership enforced INSIDE the query — a mismatched customerId returns
// null (the caller maps this to 404), never assembling another customer's
// row, matching the exact pattern getCollectionDetail()/getInvoiceBalance()
// already established.
async function getComplaintDetail({ complaintId, customerId }, client = pool) {
  const r = await client.query(
    `SELECT c.*, e.name AS assigned_to_name,
            (SELECT json_agg(json_build_object('id', a.id, 'original_filename', a.original_filename, 'mime_type', a.mime_type, 'uploaded_at', a.uploaded_at))
             FROM complaint_attachments a WHERE a.complaint_id = c.id) AS attachments
     FROM complaints c
     LEFT JOIN employees e ON e.id = c.assigned_to
     WHERE c.id = $1 AND c.customer_id = $2`,
    [complaintId, customerId]
  );
  return toCustomerView(r.rows[0] || null);
}

// WHERE fragments for the staff read paths. `zoneId` (district) comes from
// lib/zoneScope; `routeIds` is the Cashier / Group leader's Sub Zone scope
// (lib/cashierScope) — null means "not cashier-scoped", an array (possibly
// empty = matches nothing, fail closed) restricts to customers of those Sub
// Zones. A pending / rejected customer (not yet one of the group's real
// customers) never appears in a cashier's scope.
function scopeClauses(params, { zoneId = null, routeIds = null }) {
  const clauses = [];
  if (zoneId !== null) { params.push(zoneId); clauses.push(`cust.zone_id = $${params.length}`); }
  if (routeIds !== null) {
    params.push(routeIds);
    clauses.push(`cust.route_id = ANY($${params.length}::int[])`);
    clauses.push(`cust.status NOT IN ('pending', 'rejected')`);
  }
  return clauses;
}

// Staff list — RBAC/zone-scoped per the approved matrix. `scope` shapes the
// WHERE clause: { zoneId } for gudoomiye/zone_accountant, { routeIds } for a
// cashier, {} (no filter) for admin/head_of_cashiers. Paginated.
async function getComplaintsForStaff({ zoneId = null, routeIds = null, status = null, limit = 100, offset = 0 }, client = pool) {
  const params = [];
  const clauses = scopeClauses(params, { zoneId, routeIds });
  if (status) { params.push(status); clauses.push(`c.status = $${params.length}`); }
  params.push(limit, offset);
  const r = await client.query(
    `SELECT c.id, c.title, c.status, c.priority, c.source, c.created_at, c.escalated_at, c.escalation_count, c.returned_at,
            cust.name AS customer_name, cust.customer_number, cust.status AS customer_status, e.name AS assigned_to_name,
            COUNT(*) OVER()::int AS total_count
     FROM complaints c
     JOIN customers cust ON cust.id = c.customer_id
     LEFT JOIN employees e ON e.id = c.assigned_to
     ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
     ORDER BY c.created_at DESC, c.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return r.rows;
}

async function getComplaintDetailForStaff({ complaintId, zoneId = null, routeIds = null }, client = pool) {
  const params = [complaintId];
  const clauses = ['c.id = $1', ...scopeClauses(params, { zoneId, routeIds })];
  const r = await client.query(
    `SELECT c.*, cust.name AS customer_name, cust.customer_number, cust.zone_id, cust.route_id, cust.status AS customer_status,
            e.name AS assigned_to_name,
            COALESCE(eb.full_name, eb.username) AS escalated_by_name,
            COALESCE(rb.full_name, rb.username) AS returned_by_name,
            COALESCE(hb.full_name, hb.username) AS handled_by_name,
            (SELECT json_agg(json_build_object('id', a.id, 'original_filename', a.original_filename, 'mime_type', a.mime_type, 'uploaded_at', a.uploaded_at))
             FROM complaint_attachments a WHERE a.complaint_id = c.id) AS attachments
     FROM complaints c
     JOIN customers cust ON cust.id = c.customer_id
     LEFT JOIN employees e ON e.id = c.assigned_to
     LEFT JOIN v2_users eb ON eb.id = c.escalated_by
     LEFT JOIN v2_users rb ON rb.id = c.returned_by
     LEFT JOIN v2_users hb ON hb.id = c.handled_by
     WHERE ${clauses.join(' AND ')}`,
    params
  );
  const row = r.rows[0] || null;
  if (!row) return null;
  row.events = (await client.query(
    `SELECT ev.id, ev.event_type, ev.actor_role, ev.from_status, ev.to_status, ev.note, ev.created_at,
            COALESCE(u.full_name, u.username) AS actor_name
     FROM complaint_events ev LEFT JOIN v2_users u ON u.id = ev.actor_user_id
     WHERE ev.complaint_id = $1 ORDER BY ev.id ASC`, [complaintId])).rows;
  return row;
}

// Locks the complaint row and applies one legal status transition inside the
// caller's transaction: change + timeline event + audit (+ the customer's
// "resolved" notification) commit or roll back together. `actor` is
// { id, username, role }. Returns { data } | { error }.
async function applyStatusTransition(conn, { complaint, newStatus, actor, note = null }) {
  const before = complaint.status;
  const r = await conn.query(
    `UPDATE complaints SET status = $1, updated_at = NOW()
       ${newStatus === 'resolved' ? ', resolved_at = NOW(), handled_by = $3, resolution_note = $4' : ''}
       ${newStatus === 'closed' ? ', closed_at = NOW()' : ''}
     WHERE id = $2 RETURNING *`,
    newStatus === 'resolved' ? [newStatus, complaint.id, actor.id, note] : [newStatus, complaint.id]
  );
  const updated = r.rows[0];
  await addEvent(conn, {
    complaintId: complaint.id, actor, from: before, to: newStatus, note,
    type: newStatus === 'resolved' ? 'resolved' : newStatus === 'closed' ? 'closed' : 'status_change',
  });
  await auditTx(conn, { actor, action: 'status_change', entityId: complaint.id, before: { status: before }, after: { status: newStatus } });
  // Customer notification — ONLY on reaching 'resolved', per the approved
  // trigger scope. No call site exists for in_progress/closed/any other
  // transition — a structural guarantee, not a runtime filter.
  if (newStatus === 'resolved') {
    await createPortalNotification({
      customerId: updated.customer_id, type: 'complaint_status', title: 'Your complaint has been resolved',
      body: updated.title, actionType: 'complaint', actionId: updated.id,
    }, conn);
  }
  return { data: updated };
}

// Management status transition (admin / gudoomiye): only the LEGAL sequence
// — no skip, no backward move. Resolving an ESCALATED complaint needs a
// resolution note (5-500 chars). Row-locked and transactional.
//
// Hardening: zoneId is enforced here — a zone-scoped Gudoomiye cannot even
// SEE an out-of-zone complaint via GET (404), so he cannot mutate it either;
// NOT_FOUND (mapped to 404, never a 403) is returned for it.
async function updateComplaintStatus({ complaintId, newStatus, actorId, actorUsername = null, actorRole = 'admin', zoneId = null, note = null }) {
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    const current = await conn.query(
      `SELECT c.* FROM complaints c JOIN customers cust ON cust.id = c.customer_id
       WHERE c.id = $1 ${zoneId !== null ? 'AND cust.zone_id = $2' : ''} FOR UPDATE OF c`,
      zoneId !== null ? [complaintId, zoneId] : [complaintId]
    );
    if (current.rows.length === 0) { await conn.query('ROLLBACK'); return { error: 'NOT_FOUND' }; }
    const complaint = current.rows[0];
    const legal = LEGAL_TRANSITIONS[complaint.status] || [];
    if (!legal.includes(newStatus)) { await conn.query('ROLLBACK'); return { error: 'ILLEGAL_TRANSITION', before: complaint.status }; }
    const cleanNote = typeof note === 'string' ? note.trim() : '';
    if (note !== null && note !== undefined && typeof note !== 'string') { await conn.query('ROLLBACK'); return { error: 'NOTE_INVALID' }; }
    if (cleanNote && (cleanNote.length < NOTE_MIN || cleanNote.length > NOTE_MAX)) { await conn.query('ROLLBACK'); return { error: 'NOTE_INVALID' }; }
    if (complaint.status === 'escalated' && !cleanNote) { await conn.query('ROLLBACK'); return { error: 'NOTE_REQUIRED' }; }
    const out = await applyStatusTransition(conn, {
      complaint, newStatus, actor: { id: actorId, username: actorUsername, role: actorRole }, note: cleanNote || null,
    });
    await conn.query('COMMIT');
    return out;
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// Assignment eligibility: active + approved office-type + same zone as the
// complaint's customer — all 3 enforced server-side here, not just via a
// filtered dropdown in the UI. Collector-type is structurally excluded by
// the employee_type='office' check alone.
async function assignComplaint({ complaintId, employeeId, actorId, zoneId = null }, client = pool) {
  const complaintRes = await client.query(
    `SELECT c.id, cust.zone_id AS customer_zone_id FROM complaints c JOIN customers cust ON cust.id = c.customer_id WHERE c.id = $1`,
    [complaintId]
  );
  if (complaintRes.rows.length === 0) return { error: 'NOT_FOUND' };
  const customerZoneId = complaintRes.rows[0].customer_zone_id;

  // Hardening fix: the employee-zone check below (EMPLOYEE_WRONG_ZONE) only
  // constrains which employee can be assigned — it does not check whether
  // the ACTOR (the zone-scoped Gudoomiye/Zone Accountant calling this) has
  // any authority over this complaint at all. Same actor-authority check as
  // the other 3 write functions, checked first so an out-of-zone actor gets
  // NOT_FOUND (matching the read-side 404) rather than a validation error
  // that would confirm the complaint exists.
  if (zoneId !== null && customerZoneId !== zoneId) return { error: 'NOT_FOUND' };

  const empRes = await client.query('SELECT id, status, employee_type, zone_id FROM employees WHERE id = $1', [employeeId]);
  if (empRes.rows.length === 0) return { error: 'EMPLOYEE_NOT_FOUND' };
  const emp = empRes.rows[0];
  if (emp.status !== 'active') return { error: 'EMPLOYEE_INACTIVE' };
  if (emp.employee_type !== 'office') return { error: 'EMPLOYEE_INELIGIBLE_TYPE' };
  if (customerZoneId !== null && emp.zone_id !== customerZoneId) return { error: 'EMPLOYEE_WRONG_ZONE' };

  const r = await client.query(
    'UPDATE complaints SET assigned_to = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
    [employeeId, complaintId]
  );
  await logAudit({ actorId, action: 'assign', entityType: 'complaint', entityId: complaintId, after: { assigned_to: employeeId } });
  return { data: r.rows[0] };
}

async function replyToComplaint({ complaintId, reply, actorId, zoneId = null }, client = pool) {
  if (zoneId !== null) {
    const owned = await client.query(
      `SELECT c.id FROM complaints c JOIN customers cust ON cust.id = c.customer_id WHERE c.id = $1 AND cust.zone_id = $2`,
      [complaintId, zoneId]
    );
    if (owned.rows.length === 0) return { error: 'NOT_FOUND' };
  }
  const r = await client.query(
    'UPDATE complaints SET admin_reply = $1, replied_at = NOW(), updated_at = NOW() WHERE id = $2 RETURNING *',
    [reply, complaintId]
  );
  if (r.rows.length === 0) return { error: 'NOT_FOUND' };
  const complaint = r.rows[0];
  await logAudit({ actorId, action: 'reply', entityType: 'complaint', entityId: complaintId, after: { admin_reply: reply } });

  // Customer notification — the second (and only other) approved trigger.
  await createPortalNotification({
    customerId: complaint.customer_id, type: 'complaint_reply', title: 'You have a reply on your complaint',
    body: complaint.title, actionType: 'complaint', actionId: complaint.id,
  });
  return { data: complaint };
}

async function setComplaintPriority({ complaintId, priority, actorId, zoneId = null }, client = pool) {
  if (zoneId !== null) {
    const owned = await client.query(
      `SELECT c.id FROM complaints c JOIN customers cust ON cust.id = c.customer_id WHERE c.id = $1 AND cust.zone_id = $2`,
      [complaintId, zoneId]
    );
    if (owned.rows.length === 0) return { error: 'NOT_FOUND' };
  }
  const r = await client.query(
    'UPDATE complaints SET priority = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
    [priority, complaintId]
  );
  if (r.rows.length === 0) return { error: 'NOT_FOUND' };
  await logAudit({ actorId, action: 'priority_change', entityType: 'complaint', entityId: complaintId, after: { priority } });
  return { data: r.rows[0] };
}

module.exports = {
  MANAGEMENT_ROLES, LEGAL_TRANSITIONS, STATUSES, NOTE_MIN, NOTE_MAX,
  auditTx, addEvent, applyStatusTransition, scopeClauses,
  createComplaint, getComplaintsForCustomer, getComplaintDetail,
  getComplaintsForStaff, getComplaintDetailForStaff,
  updateComplaintStatus, assignComplaint, replyToComplaint, setComplaintPriority,
};
