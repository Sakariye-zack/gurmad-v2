const express = require('express');
const { pool, logAudit } = require('../db');
const { resolveScopedZoneId } = require('../lib/zoneScope');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { generateBatchCode, validateResourceAssignment, computeBatchCapacity, assertCapacityForAddition, assertCapacityForTruckAssignment, applyBatchCustomerStatusChange } = require('../lib/collectionValidation');
// Staff Notifications — Implementation Spec §21. Exactly 3 additive call
// sites in this file (task_resource.assign, task_resource.remove,
// batch.cancel), each a one-line, non-blocking side effect immediately
// after the existing, unmodified logAudit() call. No existing line in
// this file is modified, reordered, or removed by this integration.
const { resolveRecipientForEmployee, resolveDistinctCollectorRecipientsForBatch, createStaffNotification, logNotificationFailure } = require('../lib/staffNotifications');

const router = express.Router();

// 'cashier'/'head_of_cashiers' added (user-reported live, Phase 10):
// MobileTabBar.jsx's "My Batch" tab lists batches for cashier-role users
// too, but they weren't in VIEW_ROLES (identical gap already fixed in
// cycles.js). Confirmed with the user: a cashier legitimately needs to
// SEE which batches a collector worked vs. didn't, never to
// create/edit/close/cancel one — only VIEW_ROLES widens.
const VIEW_ROLES = ['admin', 'gudoomiye', 'zone_accountant', 'collector', 'cashier', 'head_of_cashiers'];
const WRITE_ROLES = ['admin', 'gudoomiye'];
const ZONE_SCOPED_ROLES = ['gudoomiye', 'zone_accountant'];
// DR-1 precedent, carried forward exactly: per-customer status marking is
// admin + the assigned collector only — gudoomiye keeps every other batch-
// management action but NOT this one. Not widened for V2.
const MARK_STATUS_ROLES = ['admin', 'collector'];
// OD-3, frozen: Reschedule is admin/gudoomiye/zone_accountant. Collector
// and cashier are explicitly forbidden — not merely hidden in the UI.
const RESCHEDULE_ROLES = ['admin', 'gudoomiye', 'zone_accountant'];

function parseStrictId(raw) {
  if (!/^\d+$/.test(raw)) return null;
  return parseInt(raw, 10);
}

// Shared fail-closed zone scope (lib/zoneScope.js): null = company-wide,
// a zone id, or NO_ZONE (-1) for a scoped role with no resolvable zone —
// which matches no row and fails every zone check.
async function resolveUserZoneId(user) {
  return resolveScopedZoneId(user, { scopedRoles: ZONE_SCOPED_ROLES });
}

// OD-2, approved identity chain: User/Auth -> Employee -> Collector/Driver.
// A collector's own identity for ownership checks is resolved via
// employees.user_id (never by name). If no employee record is linked to
// this login, they cannot be recognized as "themselves" for ownership
// purposes — a real, documented consequence of OD-2, not a bug.
async function resolveEmployeeIdForUser(user) {
  const r = await pool.query('SELECT id FROM employees WHERE user_id = $1', [user.id]);
  return r.rows[0]?.id ?? null;
}

async function assertBatchZoneAccess(user, zoneId) {
  if (!ZONE_SCOPED_ROLES.includes((user.role || '').toLowerCase())) return true;
  const myZoneId = await resolveUserZoneId(user);
  return myZoneId !== null && myZoneId === zoneId;
}


// ---------- Batches: list / create / detail ----------

router.get('/', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    const myZoneId = await resolveUserZoneId(req.user);
    const where = [];
    const params = [];
    if (myZoneId !== null) {
      params.push(myZoneId);
      where.push(`batches.zone_id = $${params.length}`);
    }
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`batches.status = $${params.length}`);
    }
    if (req.query.zone_id) {
      const zid = parseStrictId(req.query.zone_id);
      if (zid === null) return res.status(400).json({ error: { message: 'Invalid zone_id filter.', code: 'VALIDATION' } });
      if (myZoneId !== null && zid !== myZoneId) return res.status(403).json({ error: { message: 'You do not have access to that zone.', code: 'FORBIDDEN' } });
      params.push(zid);
      where.push(`batches.zone_id = $${params.length}`);
    }
    if (req.query.cycle_id) {
      params.push(parseStrictId(req.query.cycle_id));
      where.push(`batches.cycle_id = $${params.length}`);
    }
    // Date filter (single day): batches whose start..end range covers it.
    if (req.query.date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) return res.status(400).json({ error: { message: 'date must be YYYY-MM-DD.', code: 'VALIDATION' } });
      params.push(req.query.date);
      where.push(`batches.start_date <= $${params.length}::date AND COALESCE(batches.end_date, batches.start_date) >= $${params.length}::date`);
    }
    // Source filter: auto (Today's list generator) or manual.
    if (req.query.source) {
      if (!['auto', 'manual'].includes(req.query.source)) return res.status(400).json({ error: { message: 'source must be auto or manual.', code: 'VALIDATION' } });
      where.push(req.query.source === 'auto' ? 'batches.auto_generated = TRUE' : 'batches.auto_generated = FALSE');
    }
    // Search — Implementation Spec §6. Single field (batch_code), zone-scope
    // already applied above. 2-character minimum: shorter q is silently
    // ignored, not rejected. No pagination exists on this endpoint and none
    // is added here (Spec §11 — an intentional, disclosed scope boundary).
    if (req.query.q) {
      const q = req.query.q.trim();
      if (q.length >= 2) {
        params.push(`%${q}%`);
        where.push(`batches.batch_code ILIKE $${params.length}`);
      }
    }
    // A collector only ever sees batches they're actually assigned to
    // (via task_resources on a task belonging to the batch) — resolved by
    // employee id, never by name (OD-2).
    if ((req.user.role || '').toLowerCase() === 'collector') {
      const myEmpId = await resolveEmployeeIdForUser(req.user);
      if (myEmpId === null) return res.json({ data: [] });
      params.push(myEmpId);
      where.push(`batches.id IN (
        SELECT t.batch_id FROM tasks t
        JOIN task_resources tr ON tr.task_id = t.id
        WHERE tr.resource_type = 'collector' AND tr.resource_id = $${params.length}
      )`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT batches.*, zones.name AS zone_name, collection_cycles.cycle_type,
              to_char(batches.start_date, 'YYYY-MM-DD') AS start_day, to_char(batches.end_date, 'YYYY-MM-DD') AS end_day,
              sz.name AS route_name, sz.code AS route_code,
              col.employee_id AS collector_employee_id, col.name AS collector_name,
              trk.truck_id, trk.plate_number AS truck_plate
       FROM batches
       LEFT JOIN zones ON batches.zone_id = zones.id
       LEFT JOIN collection_cycles ON batches.cycle_id = collection_cycles.id
       LEFT JOIN routes sz ON sz.id = batches.route_id
       LEFT JOIN LATERAL (
         SELECT e.id AS employee_id, e.name FROM tasks t
         JOIN task_resources tr ON tr.task_id = t.id AND tr.resource_type = 'collector'
         JOIN employees e ON e.id = tr.resource_id
         WHERE t.batch_id = batches.id ORDER BY tr.id LIMIT 1
       ) col ON TRUE
       LEFT JOIN LATERAL (
         SELECT tk.id AS truck_id, tk.plate_number FROM tasks t
         JOIN task_resources tr ON tr.task_id = t.id AND tr.resource_type = 'truck'
         JOIN trucks tk ON tk.id = tr.resource_id
         WHERE t.batch_id = batches.id ORDER BY tr.id LIMIT 1
       ) trk ON TRUE
       ${whereSql} ORDER BY batches.created_at DESC`,
      params
    );
    // Capacity requirement (final hardening pass): the Batch List must show
    // capacity too, not just Batch Detail. Computed per row (list sizes in
    // this system are small — a handful of open batches per zone/cycle, not
    // thousands) rather than a bulk SQL rewrite of computeBatchCapacity's
    // own logic, which would risk the two implementations drifting apart.
    const withCapacity = await Promise.all(
      result.rows.map(async (b) => ({ ...b, capacity: await computeBatchCapacity(b.id) }))
    );
    res.json({ data: withCapacity });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to list batches.', code: 'INTERNAL' } });
  }
});

// Group & Group-Based Collection — Change Request, Implementation Spec §9
// (Group-Based Collection Workflow) / §26-5 (Customer Type filter). Values
// mirror the Group eligible-customers preview endpoint (routes/groups.js).
const VALID_CUSTOMER_TYPE_FILTERS = ['all', 'residential', 'commercial'];

router.post('/', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const { zone_id, cycle_id, customer_type, commercial_shift, start_date, end_date, customer_ids, notes, group_id, customer_type_filter } = req.body;
  const zid = parseStrictId(String(zone_id ?? ''));
  const cid = parseStrictId(String(cycle_id ?? ''));
  if (zid === null || cid === null) return res.status(400).json({ error: { message: 'zone_id and cycle_id are required.', code: 'VALIDATION' } });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start_date || '')) return res.status(400).json({ error: { message: 'start_date is required (YYYY-MM-DD).', code: 'VALIDATION' } });
  const cType = customer_type === 'commercial' ? 'commercial' : 'residential';
  if (cType === 'commercial' && !['day', 'night'].includes(commercial_shift)) {
    return res.status(400).json({ error: { message: 'commercial_shift is required (day or night) for a commercial batch.', code: 'VALIDATION' } });
  }
  let ids = Array.isArray(customer_ids) ? [...new Set(customer_ids)] : [];

  if (!(await assertBatchZoneAccess(req.user, zid))) {
    return res.status(403).json({ error: { message: 'You cannot create a batch outside your assigned zone.', code: 'FORBIDDEN' } });
  }

  // Group & Group-Based Collection — Change Request, Implementation Spec
  // §9/§16. group_id is an OPTIONAL, ADDITIVE selection filter — this whole
  // block resolves nothing that isn't fed straight back into the EXACT
  // same DR-7/cross-zone checks below, unmodified, regardless of whether
  // customer_ids was hand-picked or Group-resolved (Spec §9 step 3 /
  // §11: "DR-7 remains authoritative" — the Customer Type filter here is
  // a selection convenience only, never a bypass).
  let gid = null;
  if (group_id !== undefined && group_id !== null) {
    gid = parseStrictId(String(group_id));
    if (gid === null) return res.status(400).json({ error: { message: 'Invalid group_id.', code: 'VALIDATION' } });
    const groupRes = await pool.query('SELECT zone_id, status FROM groups WHERE id = $1', [gid]);
    if (groupRes.rows.length === 0) return res.status(400).json({ error: { message: 'group_id does not reference an existing group.', code: 'VALIDATION' } });
    if (groupRes.rows[0].zone_id !== zid) {
      return res.status(400).json({ error: { message: 'The selected group does not belong to this batch\'s zone.', code: 'VALIDATION' } });
    }
    // Hardening H-1: an inactive Group must not be usable to start new
    // operational work — mirrors the existing "inactive batch/employee/
    // truck can't be assigned" lifecycle principle already enforced
    // elsewhere in Collection Operations. Found live during Hardening
    // (a deactivated Group could still resolve eligible customers and
    // create a batch); not a security/DR-7/zone-isolation bypass, but a
    // real lifecycle-enforcement gap, fixed within this file's own
    // already-authorized scope.
    if (groupRes.rows[0].status !== 'active') {
      return res.status(400).json({ error: { message: 'This group is inactive and cannot be used to create a batch.', code: 'VALIDATION' } });
    }
    if (ids.length === 0) {
      // No explicit customer_ids supplied — auto-populate from the Group,
      // narrowed by the optional Customer Type filter (All / Residential /
      // Commercial). This is the ONLY new query this workflow introduces
      // (Spec §9 step 2); everything after this point is the pre-existing,
      // unmodified batch-creation logic.
      const filter = customer_type_filter || 'all';
      if (!VALID_CUSTOMER_TYPE_FILTERS.includes(filter)) {
        return res.status(400).json({ error: { message: `customer_type_filter must be one of: ${VALID_CUSTOMER_TYPE_FILTERS.join(', ')}.`, code: 'VALIDATION' } });
      }
      const params = [gid];
      let typeSql = '';
      if (filter !== 'all') { params.push(filter); typeSql = ` AND customer_type = $${params.length}`; }
      const eligible = await pool.query(`SELECT id FROM customers WHERE group_id = $1 AND status = 'active'${typeSql}`, params);
      ids = eligible.rows.map((r) => r.id);
    }
  }

  try {
    if (ids.length > 0) {
      const conflicts = await pool.query(`SELECT customer_id FROM batch_customers WHERE customer_id = ANY($1::int[]) AND status = 'pending'`, [ids]);
      if (conflicts.rows.length > 0) {
        return res.status(409).json({ error: { message: 'One or more customers are already Pending in another open batch.', code: 'CONFLICT' }, conflicting_customer_ids: conflicts.rows.map((r) => r.customer_id) });
      }
      // Daily lists: a customer already serviced on that day's automatic list
      // must not be put on a second (manual) batch for the same day.
      const servicedOnList = await pool.query(
        `SELECT DISTINCT bc.customer_id FROM batch_customers bc JOIN batches b ON b.id = bc.batch_id
         WHERE bc.customer_id = ANY($1::int[]) AND b.auto_generated AND bc.status = 'serviced'
           AND b.start_date >= $2::date AND b.start_date <= COALESCE($3::date, $2::date)`,
        [ids, start_date, /^\d{4}-\d{2}-\d{2}$/.test(end_date || '') ? end_date : null]);
      if (servicedOnList.rows.length > 0) {
        return res.status(400).json({ error: { message: 'One or more customers were already serviced on that day\'s list.', code: 'already_serviced_today' }, serviced_customer_ids: servicedOnList.rows.map((r) => r.customer_id) });
      }
      // DR-7: every customer in a Commercial/Residential batch must match
      // the batch's own classification — a batch is either all-Residential
      // or all-Commercial (DR-7's own approved design).
      // A collector registration that is not approved yet is never put on a list.
      const notApproved = await pool.query(`SELECT id FROM customers WHERE id = ANY($1::int[]) AND status IN ('pending', 'rejected')`, [ids]);
      if (notApproved.rows.length > 0) {
        return res.status(400).json({ error: { message: `${notApproved.rows.length} customer(s) are not approved yet.`, code: 'CUSTOMER_NOT_APPROVED' }, not_approved_customer_ids: notApproved.rows.map((r) => r.id) });
      }
      const mismatched = await pool.query(`SELECT id FROM customers WHERE id = ANY($1::int[]) AND customer_type != $2`, [ids, cType]);
      if (mismatched.rows.length > 0) {
        return res.status(400).json({ error: { message: `${mismatched.rows.length} customer(s) do not match this batch's customer_type (${cType}).`, code: 'DR7_BLOCK' }, mismatched_customer_ids: mismatched.rows.map((r) => r.id) });
      }
      // Zone integrity (found during Module 5 browser QA, not part of the
      // discovery's original checklist but a real, obvious gap): a
      // customer's own zone must match the batch's zone — collection is
      // inherently zone-local, and nothing about DR-7 alone would have
      // caught a cross-zone customer slipping into a batch.
      const crossZone = await pool.query(`SELECT id FROM customers WHERE id = ANY($1::int[]) AND zone_id != $2`, [ids, zid]);
      if (crossZone.rows.length > 0) {
        return res.status(400).json({ error: { message: `${crossZone.rows.length} customer(s) do not belong to this batch's zone.`, code: 'VALIDATION' }, cross_zone_customer_ids: crossZone.rows.map((r) => r.id) });
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { batchNumber, batchCode } = await generateBatchCode(client, zid, cid);
      // batches.group_id — the historical-integrity snapshot (Spec §5,
      // Locked Decision #5/§26-2), captured ONCE here and NEVER updated by
      // any other route in this file. A later customer.group_id move
      // (routes/customers.js) can never rewrite this value, since nothing
      // anywhere reads batches.group_id via a live join to customers —
      // this INSERT is the only writer.
      const inserted = await client.query(
        `INSERT INTO batches (batch_code, zone_id, cycle_id, batch_number, customer_type, commercial_shift, start_date, end_date, total_customers, status, created_by, notes, group_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,$11,$12) RETURNING *`,
        [batchCode, zid, cid, batchNumber, cType, cType === 'commercial' ? commercial_shift : null, start_date, end_date || null, ids.length, req.user.id, notes || null, gid]
      );
      const batch = inserted.rows[0];
      for (const custId of ids) {
        await client.query(`INSERT INTO batch_customers (batch_id, customer_id, status) VALUES ($1, $2, 'pending')`, [batch.id, custId]);
      }
      await client.query('COMMIT');
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch.create', entityType: 'batch', entityId: batch.id, before: null, after: batch });
      res.status(201).json({ data: batch });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: { message: 'Duplicate assignment detected during creation.', code: 'CONFLICT' } });
    if (err.code === '23503') return res.status(400).json({ error: { message: 'zone_id or cycle_id does not reference an existing record.', code: 'VALIDATION' } });
    res.status(500).json({ error: { message: 'Failed to create batch.', code: 'INTERNAL' } });
  }
});

router.get('/:id', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid batch id.', code: 'VALIDATION' } });
  try {
    const batchRes = await pool.query(`SELECT batches.*, zones.name AS zone_name FROM batches LEFT JOIN zones ON batches.zone_id = zones.id WHERE batches.id = $1`, [id]);
    if (batchRes.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    const batch = batchRes.rows[0];

    if (!(await assertBatchZoneAccess(req.user, batch.zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }
    if ((req.user.role || '').toLowerCase() === 'collector') {
      const myEmpId = await resolveEmployeeIdForUser(req.user);
      const owns = myEmpId !== null && (await pool.query(
        `SELECT 1 FROM tasks t JOIN task_resources tr ON tr.task_id = t.id WHERE t.batch_id = $1 AND tr.resource_type = 'collector' AND tr.resource_id = $2 LIMIT 1`,
        [id, myEmpId]
      )).rows.length > 0;
      if (!owns) return res.status(403).json({ error: { message: 'You are not assigned to this batch.', code: 'FORBIDDEN' } });
    }

    const progress = await pool.query('SELECT * FROM batch_progress WHERE batch_id = $1', [id]);
    const tasks = await pool.query(
      `SELECT tasks.*,
        COALESCE(json_agg(json_build_object(
          'resource_type', tr.resource_type, 'resource_id', tr.resource_id,
          'name', COALESCE(e.name, tk.plate_number)
        )) FILTER (WHERE tr.id IS NOT NULL), '[]') AS resources
       FROM tasks
       LEFT JOIN task_resources tr ON tr.task_id = tasks.id
       LEFT JOIN employees e ON e.id = tr.resource_id AND tr.resource_type IN ('collector','driver')
       LEFT JOIN trucks tk ON tk.id = tr.resource_id AND tr.resource_type = 'truck'
       WHERE tasks.batch_id = $1
       GROUP BY tasks.id ORDER BY tasks.id`,
      [id]
    );
    const capacity = await computeBatchCapacity(id);
    res.json({ data: { ...batch, progress: progress.rows[0] || null, tasks: tasks.rows, capacity } });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load batch.', code: 'INTERNAL' } });
  }
});

router.get('/:id/customers', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid batch id.', code: 'VALIDATION' } });
  try {
    const batchRes = await pool.query('SELECT * FROM batches WHERE id = $1', [id]);
    if (batchRes.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    const batch = batchRes.rows[0];
    if (!(await assertBatchZoneAccess(req.user, batch.zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }
    if ((req.user.role || '').toLowerCase() === 'collector') {
      const myEmpId = await resolveEmployeeIdForUser(req.user);
      const owns = myEmpId !== null && (await pool.query(
        `SELECT 1 FROM tasks t JOIN task_resources tr ON tr.task_id = t.id WHERE t.batch_id = $1 AND tr.resource_type = 'collector' AND tr.resource_id = $2 LIMIT 1`,
        [id, myEmpId]
      )).rows.length > 0;
      if (!owns) return res.status(403).json({ error: { message: 'You are not assigned to this batch.', code: 'FORBIDDEN' } });
    }
    const result = await pool.query(
      `SELECT batch_customers.*, customers.customer_number, customers.name, customers.business_name, customers.phone, customers.address_line,
              (customers.lat IS NOT NULL AND customers.lng IS NOT NULL) AS has_location
       FROM batch_customers JOIN customers ON customers.id = batch_customers.customer_id
       WHERE batch_customers.batch_id = $1 ORDER BY batch_customers.visit_order NULLS LAST, batch_customers.id`,
      [id]
    );
    // Who overrode a proof and why is supervisor information, not the collector's.
    const rows = (req.user.role || '').toLowerCase() === 'collector'
      ? result.rows.map(({ proof_override_reason, proof_override_by, ...r }) => r)
      : result.rows;
    res.json({ data: rows });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load batch customers.', code: 'INTERNAL' } });
  }
});

// ---------- Batch lifecycle (row-locked, concurrency-safe — preserved verbatim pattern) ----------

router.put('/:id/start', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid batch id.', code: 'VALIDATION' } });
  try {
    const preCheck = await pool.query('SELECT zone_id FROM batches WHERE id = $1', [id]);
    if (preCheck.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    if (!(await assertBatchZoneAccess(req.user, preCheck.rows[0].zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT * FROM batches WHERE id = $1 FOR UPDATE', [id]);
      const batch = locked.rows[0];
      if (!['draft', 'assigned'].includes(batch.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: `Cannot start a batch in status ${batch.status}.`, code: 'CONFLICT' } });
      }
      const updated = await client.query(`UPDATE batches SET status = 'in_progress', started_at = COALESCE(started_at, NOW()) WHERE id = $1 RETURNING *`, [id]);
      await client.query('COMMIT');
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch.start', entityType: 'batch', entityId: id, before: batch, after: updated.rows[0] });
      res.json({ data: updated.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to start batch.', code: 'INTERNAL' } });
  }
});

// Idempotent by design (matches the current system's documented behavior):
// closing an already-Partially-Completed batch is valid and may legitimately
// return the same recomputed status again, not an error.
router.put('/:id/close-cycle', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid batch id.', code: 'VALIDATION' } });
  try {
    const preCheck = await pool.query('SELECT zone_id FROM batches WHERE id = $1', [id]);
    if (preCheck.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    if (!(await assertBatchZoneAccess(req.user, preCheck.rows[0].zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT * FROM batches WHERE id = $1 FOR UPDATE', [id]);
      const batch = locked.rows[0];
      if (!['in_progress', 'assigned', 'partially_completed'].includes(batch.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: `Cannot close cycle on a batch in status ${batch.status}.`, code: 'CONFLICT' } });
      }
      const progress = await client.query('SELECT pending FROM batch_progress WHERE batch_id = $1', [id]);
      const pending = parseInt(progress.rows[0]?.pending || 0, 10);
      const newStatus = pending === 0 ? 'completed' : 'partially_completed';
      // Explicit ::varchar cast on the first $1 use — without it, Postgres's
      // parameter-type inference sees $1 compared to a plain string literal
      // in the CASE WHEN and a column assignment in the SET clause and
      // throws "inconsistent types deduced for parameter $1". The current
      // system's own equivalent route already has this exact cast — it was
      // dropped during the initial V2 port and caught live during this
      // module's own QA, not a new discovery independent of the reference.
      const updated = await client.query(
        `UPDATE batches SET status = $1::varchar, completed_at = CASE WHEN $1::varchar = 'completed' THEN NOW() ELSE completed_at END WHERE id = $2 RETURNING *`,
        [newStatus, id]
      );
      await client.query('COMMIT');
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch.close_cycle', entityType: 'batch', entityId: id, before: batch, after: updated.rows[0] });
      res.json({ data: updated.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to close cycle on batch.', code: 'INTERNAL' } });
  }
});

router.put('/:id/cancel', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid batch id.', code: 'VALIDATION' } });
  const reason = (req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: { message: 'A reason is required to cancel a batch.', code: 'VALIDATION' } });
  try {
    const preCheck = await pool.query('SELECT zone_id FROM batches WHERE id = $1', [id]);
    if (preCheck.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    if (!(await assertBatchZoneAccess(req.user, preCheck.rows[0].zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT * FROM batches WHERE id = $1 FOR UPDATE', [id]);
      const batch = locked.rows[0];
      if (['completed', 'cancelled'].includes(batch.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: `Cannot cancel a batch already ${batch.status}.`, code: 'CONFLICT' } });
      }
      const incoming = await client.query(`SELECT COUNT(*) c FROM batch_customers WHERE rescheduled_to_batch_id = $1 AND status = 'rescheduled'`, [id]);
      if (parseInt(incoming.rows[0].c, 10) > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: `${incoming.rows[0].c} customer(s) were rescheduled into this batch — re-point them before cancelling.`, code: 'CONFLICT' } });
      }
      const updated = await client.query(`UPDATE batches SET status = 'cancelled', cancelled_at = NOW(), cancelled_reason = $1 WHERE id = $2 RETURNING *`, [reason, id]);
      // Bug fix (user-reported live, Phase 10): cancelling a batch never
      // touched its batch_customers rows — a customer who was still
      // 'pending' in a batch at the moment it got cancelled stayed
      // 'pending' forever, since no other route ever transitions that
      // status either. The batch-creation conflict check (`SELECT
      // customer_id FROM batch_customers WHERE ... status = 'pending'`,
      // above in this file) has no way to know the batch they're
      // "pending" in is actually cancelled — so a cancelled batch's
      // customers became permanently unable to ever be placed in a new
      // batch. Fixed by clearing only the still-'pending' rows (never
      // serviced/missed/skipped/rescheduled — those are real completed
      // history, untouched by the parent batch's later cancellation).
      // DELETE, not a new status value, because batch_customers.status's
      // own CHECK constraint has no 'cancelled' member and adding one
      // would be a schema change for what a plain cleanup already solves
      // — the batch itself keeps its own cancelled_reason/cancelled_at as
      // the historical record.
      await client.query(`DELETE FROM batch_customers WHERE batch_id = $1 AND status = 'pending'`, [id]);
      await client.query('COMMIT');
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch.cancel', entityType: 'batch', entityId: id, before: batch, after: updated.rows[0] });
      // Staff Notifications — Spec §7.3/§8/§14. MUST run only after the
      // COMMIT above has already succeeded — a cancellation whose COMMIT
      // fails throws before reaching this line and therefore produces no
      // notification. SELECT DISTINCT (inside
      // resolveDistinctCollectorRecipientsForBatch) guarantees exactly one
      // notification per distinct collector even if they're assigned to
      // multiple of this batch's tasks — the mandatory acceptance
      // requirement from this CR's own authorization. A failure anywhere
      // in this block is caught and logged, never rolling back or
      // affecting the already-committed, already-audited cancellation or
      // this response.
      try {
        const recipientIds = await resolveDistinctCollectorRecipientsForBatch(id);
        for (const recipientId of recipientIds) {
          await createStaffNotification({
            recipientId, eventType: 'batch.cancel', title: 'A batch you were assigned to was cancelled',
            body: `Batch ${updated.rows[0].batch_code} was cancelled: ${reason}`,
            entityType: 'batch', entityId: id,
          });
        }
      } catch (err) {
        logNotificationFailure('batch.cancel', err);
      }
      res.json({ data: updated.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to cancel batch.', code: 'INTERNAL' } });
  }
});

// ---------- Tasks + resource assignment ----------

router.post('/:id/tasks', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid batch id.', code: 'VALIDATION' } });
  try {
    const batchRes = await pool.query('SELECT * FROM batches WHERE id = $1', [id]);
    if (batchRes.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    const batch = batchRes.rows[0];
    if (['completed', 'cancelled'].includes(batch.status)) {
      return res.status(400).json({ error: { message: `Cannot add tasks to a ${batch.status} batch.`, code: 'VALIDATION' } });
    }
    if (!(await assertBatchZoneAccess(req.user, batch.zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }

    const resources = Array.isArray(req.body.resources) ? req.body.resources : [];
    for (const r of resources) {
      const check = await validateResourceAssignment(r.resource_type, r.resource_id, batch);
      if (!check.ok) return res.status(check.code === 'NOT_FOUND' ? 400 : 409).json({ error: { message: check.error, code: check.code } });
    }
    const truckResource = resources.find((r) => r.resource_type === 'truck');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Row-lock the batch for the whole capacity-check-then-write sequence
      // — same concurrency-safety principle as every other batch mutation
      // (T2.3 pattern) — so two simultaneous truck-assigning requests can't
      // both read a stale load and both pass.
      await client.query('SELECT id FROM batches WHERE id = $1 FOR UPDATE', [id]);
      if (truckResource) {
        const capCheck = await assertCapacityForTruckAssignment(id, truckResource.resource_id, client);
        if (!capCheck.ok) {
          await client.query('ROLLBACK');
          await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch.capacity_block', entityType: 'batch', entityId: id, before: null, after: { truck_id: truckResource.resource_id, reason: capCheck.error } });
          return res.status(409).json({ error: { message: capCheck.error, code: capCheck.code } });
        }
      }
      const taskRes = await client.query(`INSERT INTO tasks (batch_id, status) VALUES ($1, 'pending') RETURNING *`, [id]);
      const task = taskRes.rows[0];
      for (const r of resources) {
        await client.query(`INSERT INTO task_resources (task_id, resource_type, resource_id, role_note) VALUES ($1,$2,$3,$4)`, [task.id, r.resource_type, r.resource_id, r.role_note || null]);
        await client.query(`INSERT INTO task_resource_history (task_id, resource_type, resource_id, action, performed_by) VALUES ($1,$2,$3,'assigned',$4)`, [task.id, r.resource_type, r.resource_id, req.user.id]);
      }
      if (batch.status === 'draft' && resources.length > 0) {
        await client.query(`UPDATE batches SET status = 'assigned', assigned_at = COALESCE(assigned_at, NOW()) WHERE id = $1`, [id]);
      }
      await client.query('COMMIT');
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'task.create', entityType: 'task', entityId: task.id, before: null, after: task });
      res.status(201).json({ data: task });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: { message: 'This resource is already assigned to this task.', code: 'CONFLICT' } });
    res.status(500).json({ error: { message: 'Failed to create task.', code: 'INTERNAL' } });
  }
});

router.post('/:id/tasks/:taskId/resources', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const taskId = parseStrictId(req.params.taskId);
  if (id === null || taskId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const { resource_type, resource_id, role_note } = req.body;
  try {
    const batchRes = await pool.query('SELECT * FROM batches WHERE id = $1', [id]);
    if (batchRes.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    const batch = batchRes.rows[0];
    if (!(await assertBatchZoneAccess(req.user, batch.zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }
    const linkCheck = await pool.query('SELECT 1 FROM tasks WHERE id = $1 AND batch_id = $2', [taskId, id]);
    if (linkCheck.rows.length === 0) return res.status(404).json({ error: { message: 'This task does not belong to this batch.', code: 'NOT_FOUND' } });

    const check = await validateResourceAssignment(resource_type, resource_id, batch);
    if (!check.ok) return res.status(check.code === 'NOT_FOUND' ? 400 : 409).json({ error: { message: check.error, code: check.code } });

    const client = await pool.connect();
    let inserted;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM batches WHERE id = $1 FOR UPDATE', [id]);
      if (resource_type === 'truck') {
        const capCheck = await assertCapacityForTruckAssignment(id, resource_id, client);
        if (!capCheck.ok) {
          await client.query('ROLLBACK');
          await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch.capacity_block', entityType: 'batch', entityId: id, before: null, after: { truck_id: resource_id, reason: capCheck.error } });
          return res.status(409).json({ error: { message: capCheck.error, code: capCheck.code } });
        }
      }
      const insertedRes = await client.query(`INSERT INTO task_resources (task_id, resource_type, resource_id, role_note) VALUES ($1,$2,$3,$4) RETURNING *`, [taskId, resource_type, resource_id, role_note || null]);
      inserted = insertedRes;
      await client.query(`INSERT INTO task_resource_history (task_id, resource_type, resource_id, action, performed_by) VALUES ($1,$2,$3,'assigned',$4)`, [taskId, resource_type, resource_id, req.user.id]);
      await client.query(`UPDATE batches SET status = 'assigned', assigned_at = COALESCE(assigned_at, NOW()) WHERE id = $1 AND status = 'draft'`, [id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'task_resource.assign', entityType: 'task_resource', entityId: inserted.rows[0].id, before: null, after: inserted.rows[0] });
    // Staff Notifications — Spec §7.1/§14. Synchronous, non-blocking side
    // effect after the existing audit call — a failure here is caught and
    // logged, never propagated, never affecting this response. Collector-
    // only (Spec §6) — no recipient exists for driver/truck/cashier
    // resource types in v1.
    if (resource_type === 'collector') {
      try {
        const recipientId = await resolveRecipientForEmployee(resource_id);
        if (recipientId !== null) {
          const batchRow = await pool.query('SELECT batch_code FROM batches WHERE id = $1', [id]);
          await createStaffNotification({
            recipientId, eventType: 'task_resource.assign', title: 'New task assignment',
            body: `You've been assigned to a task in batch ${batchRow.rows[0]?.batch_code || `#${id}`}.`,
            entityType: 'task_resource', entityId: inserted.rows[0].id,
          });
        }
      } catch (err) {
        logNotificationFailure('task_resource.assign', err);
      }
    }
    res.status(201).json({ data: inserted.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: { message: 'This resource is already assigned to this task.', code: 'CONFLICT' } });
    res.status(500).json({ error: { message: 'Failed to assign resource.', code: 'INTERNAL' } });
  }
});

router.delete('/:id/tasks/:taskId/resources/:resourceType/:resourceId', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const taskId = parseStrictId(req.params.taskId);
  const resourceId = parseStrictId(req.params.resourceId);
  if (id === null || taskId === null || resourceId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const reason = (req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: { message: 'A reason is required to remove a resource.', code: 'VALIDATION' } });
  try {
    const batchRes = await pool.query('SELECT zone_id FROM batches WHERE id = $1', [id]);
    if (batchRes.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    if (!(await assertBatchZoneAccess(req.user, batchRes.rows[0].zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }
    const { resourceType } = req.params;
    const deleted = await pool.query(`DELETE FROM task_resources WHERE task_id = $1 AND resource_type = $2 AND resource_id = $3 RETURNING *`, [taskId, resourceType, resourceId]);
    if (deleted.rows.length === 0) return res.status(404).json({ error: { message: 'Resource assignment not found.', code: 'NOT_FOUND' } });
    await pool.query(`INSERT INTO task_resource_history (task_id, resource_type, resource_id, action, reason, performed_by) VALUES ($1,$2,$3,'removed',$4,$5)`, [taskId, resourceType, resourceId, reason, req.user.id]);
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'task_resource.remove', entityType: 'task_resource', entityId: deleted.rows[0].id, before: deleted.rows[0], after: null });
    // Staff Notifications — Spec §7.2/§14. Same synchronous, non-blocking
    // pattern as task_resource.assign. Recipient resolved from the
    // already-deleted row's own data (deleted.rows[0], already returned
    // by the existing DELETE ... RETURNING * — no extra query for that
    // part). Collector-only (Spec §6).
    if (resourceType === 'collector') {
      try {
        const recipientId = await resolveRecipientForEmployee(resourceId);
        if (recipientId !== null) {
          const batchRow = await pool.query('SELECT batch_code FROM batches WHERE id = $1', [id]);
          await createStaffNotification({
            recipientId, eventType: 'task_resource.remove', title: 'Removed from a task',
            body: `You are no longer assigned to a task in batch ${batchRow.rows[0]?.batch_code || `#${id}`}.`,
            entityType: 'task_resource', entityId: deleted.rows[0].id,
          });
        }
      } catch (err) {
        logNotificationFailure('task_resource.remove', err);
      }
    }
    res.json({ data: { success: true } });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to remove resource.', code: 'INTERNAL' } });
  }
});

// PUT /tasks/:taskId/status — task start/complete. DR-7 is RE-VALIDATED here
// for every 'collector' resource currently on the task (OD-4: task-start
// validation, protecting against a stale assignment where the employee's
// classification changed after assignment).
router.put('/:id/tasks/:taskId/status', authenticateToken, requireRole('admin', 'collector'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const taskId = parseStrictId(req.params.taskId);
  if (id === null || taskId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const status = req.body?.status;
  if (!['pending', 'in_progress', 'completed'].includes(status)) {
    return res.status(400).json({ error: { message: 'status must be one of: pending, in_progress, completed.', code: 'VALIDATION' } });
  }
  try {
    const batchRes = await pool.query('SELECT * FROM batches WHERE id = $1', [id]);
    if (batchRes.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    const batch = batchRes.rows[0];
    const linkCheck = await pool.query('SELECT 1 FROM tasks WHERE id = $1 AND batch_id = $2', [taskId, id]);
    if (linkCheck.rows.length === 0) return res.status(404).json({ error: { message: 'This task does not belong to this batch.', code: 'NOT_FOUND' } });

    if ((req.user.role || '').toLowerCase() === 'collector') {
      const myEmpId = await resolveEmployeeIdForUser(req.user);
      const owns = myEmpId !== null && (await pool.query(
        `SELECT 1 FROM task_resources WHERE task_id = $1 AND resource_type = 'collector' AND resource_id = $2 LIMIT 1`,
        [taskId, myEmpId]
      )).rows.length > 0;
      if (!owns) return res.status(403).json({ error: { message: 'This task is not assigned to you.', code: 'FORBIDDEN' } });
    } else if (!(await assertBatchZoneAccess(req.user, batch.zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }

    if (status === 'in_progress') {
      const collectors = await pool.query(`SELECT resource_id FROM task_resources WHERE task_id = $1 AND resource_type = 'collector'`, [taskId]);
      for (const row of collectors.rows) {
        const check = await validateResourceAssignment('collector', row.resource_id, batch);
        if (!check.ok) {
          return res.status(409).json({ error: { message: `Task cannot start: ${check.error}`, code: 'DR7_STALE_ASSIGNMENT' } });
        }
      }
      // Capacity task-start re-validation: the same stale-data protection
      // principle as DR-7's own task-start check (a batch valid at truck-
      // assignment time can become over-capacity later via reschedule-in).
      // Uses current authoritative data, never a value cached from
      // assignment time.
      const capacity = await computeBatchCapacity(id);
      if (capacity && capacity.status === 'over') {
        return res.status(409).json({
          error: { message: `Task cannot start: truck capacity exceeded. Capacity: ${capacity.capacity}. Required: ${capacity.load} (excess: ${capacity.load - capacity.capacity}).`, code: 'CAPACITY_STALE_ASSIGNMENT' },
        });
      }
    }

    const completedAt = status === 'completed' ? 'CURRENT_TIMESTAMP' : 'NULL';
    const startedAtSql = status === 'in_progress' ? ', started_at = COALESCE(started_at, CURRENT_TIMESTAMP)' : '';
    const existing = await pool.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
    const result = await pool.query(
      `UPDATE tasks SET status = $1, completed_at = ${completedAt}${startedAtSql} WHERE id = $2 RETURNING *`,
      [status, taskId]
    );
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'task.status_change', entityType: 'task', entityId: taskId, before: existing.rows[0], after: result.rows[0] });
    res.json({ data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to update task status.', code: 'INTERNAL' } });
  }
});

// ---------- Batch customer status marking + reschedule ----------

router.put('/:id/customers/:customerId/status', authenticateToken, requireRole(...MARK_STATUS_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const customerId = parseStrictId(req.params.customerId);
  if (id === null || customerId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const { status, task_id, reason, note, lat, lng, accuracy, captured_at, override_reason } = req.body;
  if (!['serviced', 'missed', 'skipped'].includes(status)) {
    return res.status(400).json({ error: { message: `status must be one of: serviced, missed, skipped.`, code: 'VALIDATION' } });
  }
  if (status === 'missed' && !reason) return res.status(400).json({ error: { message: 'A reason is required to mark a customer Missed.', code: 'VALIDATION' } });
  try {
    if ((req.user.role || '').toLowerCase() === 'collector') {
      const tid = parseStrictId(String(task_id ?? ''));
      if (tid === null) return res.status(400).json({ error: { message: 'task_id is required.', code: 'VALIDATION' } });
      const myEmpId = await resolveEmployeeIdForUser(req.user);
      // The task must belong to THIS batch and be assigned to the caller —
      // otherwise one's own task_id would unlock any batch.
      const owns = myEmpId !== null && (await pool.query(
        `SELECT 1 FROM task_resources tr JOIN tasks t ON t.id = tr.task_id
         WHERE tr.task_id = $1 AND t.batch_id = $3 AND tr.resource_type = 'collector' AND tr.resource_id = $2 LIMIT 1`,
        [tid, myEmpId, id]
      )).rows.length > 0;
      if (!owns) return res.status(403).json({ error: { message: 'This task is not assigned to you.', code: 'FORBIDDEN' } });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Canonical status-transition logic — extracted (Offline/Sync CR) into
      // lib/collectionValidation.js so it is reusable by the future sync
      // route without a second copy of this business rule. This route
      // retains transaction ownership (BEGIN/COMMIT/ROLLBACK/release) and
      // calls logAudit() itself, after COMMIT, exactly as before extraction.
      const params = { batchId: id, customerId, status, reason, note, lat, lng, accuracy, capturedAt: captured_at };
      let result = await applyBatchCustomerStatusChange(client, params);
      // Office (non-collector) Serviced on a located customer without phone
      // proof is an override: a reason is required, flagged and audited.
      let overridden = false;
      if (!result.ok && result.geofence && status === 'serviced' && (req.user.role || '').toLowerCase() !== 'collector') {
        const why = typeof override_reason === 'string' ? override_reason.trim().slice(0, 500) : '';
        if (!why) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: { message: 'This customer has a location. Give a reason to mark Serviced from the office (override).', code: 'OVERRIDE_REASON_REQUIRED' } });
        }
        result = await applyBatchCustomerStatusChange(client, { ...params, override: { reason: why, by: req.user.id } });
        overridden = result.ok;
      }
      if (!result.ok) {
        await client.query('ROLLBACK');
        if (result.code === 'NOT_FOUND') return res.status(404).json({ error: { message: result.error, code: 'NOT_FOUND' } });
        if (result.code === 'CONFLICT') return res.status(409).json({ error: { message: result.error, code: 'CONFLICT' } });
        return res.status(400).json({ error: { message: result.error, code: result.code } });
      }
      await client.query('COMMIT');
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: overridden ? 'batch_customer.override_serviced' : 'batch_customer.status_change', entityType: 'batch_customer', entityId: result.before.id, before: result.before, after: result.after });
      res.json({ data: result.after });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to update customer status.', code: 'INTERNAL' } });
  }
});

router.post('/:id/customers/:customerId/reschedule', authenticateToken, requireRole(...RESCHEDULE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const customerId = parseStrictId(req.params.customerId);
  if (id === null || customerId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const { target_batch_id, create_new_target, reason } = req.body;
  if (!target_batch_id && !create_new_target) {
    return res.status(400).json({ error: { message: 'Either target_batch_id or create_new_target:true is required.', code: 'VALIDATION' } });
  }
  try {
    const sourceBatchRes = await pool.query('SELECT * FROM batches WHERE id = $1', [id]);
    if (sourceBatchRes.rows.length === 0) return res.status(404).json({ error: { message: 'Batch not found.', code: 'NOT_FOUND' } });
    const sourceBatch = sourceBatchRes.rows[0];
    if (!(await assertBatchZoneAccess(req.user, sourceBatch.zone_id))) {
      return res.status(403).json({ error: { message: 'You do not have access to this batch.', code: 'FORBIDDEN' } });
    }

    let targetBatchId = target_batch_id ? parseStrictId(String(target_batch_id)) : null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const bcRes = await client.query('SELECT * FROM batch_customers WHERE batch_id = $1 AND customer_id = $2 FOR UPDATE', [id, customerId]);
      if (bcRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: { message: 'This customer is not in this batch.', code: 'NOT_FOUND' } });
      }
      const bc = bcRes.rows[0];
      if (!['pending', 'missed'].includes(bc.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: `Cannot reschedule a customer already ${bc.status}.`, code: 'CONFLICT' } });
      }

      if (create_new_target) {
        const { batchNumber, batchCode } = await generateBatchCode(client, sourceBatch.zone_id, sourceBatch.cycle_id);
        // Company-local today (risk fix 9), not the DB session's CURRENT_DATE.
        const today = require('../lib/companyTime').localDate(new Date(), await require('../lib/autoBilling').getTimezone());
        const newBatch = await client.query(
          `INSERT INTO batches (batch_code, zone_id, cycle_id, batch_number, customer_type, commercial_shift, start_date, status, created_by, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$9::date,'draft',$7,$8) RETURNING *`,
          [batchCode, sourceBatch.zone_id, sourceBatch.cycle_id, batchNumber, sourceBatch.customer_type, sourceBatch.commercial_shift, req.user.id, `Created via reschedule from batch ${sourceBatch.batch_code}`, today]
        );
        targetBatchId = newBatch.rows[0].id;
      } else {
        const targetBatch = await client.query('SELECT * FROM batches WHERE id = $1', [targetBatchId]);
        if (targetBatch.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: { message: 'Target batch not found.', code: 'NOT_FOUND' } });
        }
        if (['completed', 'cancelled'].includes(targetBatch.rows[0].status)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: { message: `Cannot reschedule into a ${targetBatch.rows[0].status} batch.`, code: 'VALIDATION' } });
        }
        // Module 5 final review, OD-3 hardening: cross-zone reschedule is
        // allowed for admin unconditionally (already zone-unrestricted by
        // construction); for gudoomiye/zone_accountant it requires the
        // narrowly-scoped employees.can_reschedule_cross_zone flag on their
        // own linked employee record (resolved by user_id, never by name —
        // same OD-2 identity chain as every other ownership check in this
        // module) — not a blanket role check, and not a new permission
        // catalog/engine.
        if (targetBatch.rows[0].zone_id !== sourceBatch.zone_id && (req.user.role || '').toLowerCase() !== 'admin') {
          const myEmpId = await resolveEmployeeIdForUser(req.user);
          const canCrossZone = myEmpId !== null && (await client.query(
            'SELECT can_reschedule_cross_zone FROM employees WHERE id = $1', [myEmpId]
          )).rows[0]?.can_reschedule_cross_zone === true;
          if (!canCrossZone) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: { message: 'Cross-zone reschedule requires the can_reschedule_cross_zone permission, which you do not have.', code: 'FORBIDDEN' } });
          }
        }
      }

      // Lock the target batch too — reschedule is the one real "add a
      // customer to an existing (possibly already-trucked) batch" pathway
      // in V2 today, so it's the pathway that must enforce truck capacity.
      // Locking both the source batch_customers row (above) and this
      // target batch row means two concurrent reschedules into the same
      // target can never both pass a stale capacity check.
      await client.query('SELECT id FROM batches WHERE id = $1 FOR UPDATE', [targetBatchId]);
      const capCheck = await assertCapacityForAddition(targetBatchId, 1, client);
      if (!capCheck.ok) {
        await client.query('ROLLBACK');
        await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch.capacity_block', entityType: 'batch', entityId: targetBatchId, before: null, after: { attempted_addition: 1, reason: capCheck.error } });
        return res.status(409).json({ error: { message: capCheck.error, code: capCheck.code } });
      }

      const updated = await client.query(
        `UPDATE batch_customers SET status = 'rescheduled', rescheduled_to_batch_id = $1, status_reason = $2, status_at = NOW() WHERE batch_id = $3 AND customer_id = $4 RETURNING *`,
        [targetBatchId, reason || null, id, customerId]
      );
      await client.query(`INSERT INTO batch_customers (batch_id, customer_id, status) VALUES ($1, $2, 'pending')`, [targetBatchId, customerId]);
      await client.query(`UPDATE batches SET total_customers = total_customers + 1 WHERE id = $1`, [targetBatchId]);
      await client.query('COMMIT');
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'batch_customer.reschedule', entityType: 'batch_customer', entityId: bc.id, before: bc, after: { ...updated.rows[0], target_batch_id: targetBatchId } });
      res.json({ data: { ...updated.rows[0], target_batch_id: targetBatchId } });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: { message: 'Customer is already Pending in the target batch (or another open batch).', code: 'CONFLICT' } });
    res.status(500).json({ error: { message: 'Failed to reschedule customer.', code: 'INTERNAL' } });
  }
});

module.exports = router;
