const express = require('express');
const { pool, logAudit } = require('../db');
const { resolveScopedZoneId, NO_ZONE } = require('../lib/zoneScope');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { getTimezone, localParts } = require('../lib/autoBilling');

const router = express.Router();

const VALID_CYCLE_TYPES = ['monthly', 'weekly', 'custom'];
// User-reported live (Phase 10): 'collector' was missing here even though
// Sidebar.jsx's own nav item for Collection Cycles has always listed
// collector as an allowed viewer, and batches.js's own VIEW_ROLES
// (identical role set otherwise) already includes it — a collector could
// see the nav link but every click 403'd. Added to match what the
// frontend already assumed and batches.js's own established precedent.
//
// 'cashier'/'head_of_cashiers' added later, same pattern (user-reported
// live, Phase 10): MobileTabBar.jsx's "My Batch" tab always pointed
// cashier-role users here too, but they weren't in VIEW_ROLES — an
// identical 403 gap. Confirmed with the user: a cashier legitimately
// needs to SEE which batches a collector worked vs. didn't (to know
// whose cash to expect), never to create/edit/close/cancel one — so
// only VIEW_ROLES widens, WRITE_ROLES is untouched.
const VIEW_ROLES = ['admin', 'gudoomiye', 'zone_accountant', 'collector', 'cashier', 'head_of_cashiers'];
const WRITE_ROLES = ['admin', 'gudoomiye'];
const ZONE_SCOPED_ROLES = ['gudoomiye', 'zone_accountant'];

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

// Span rules for NEW cycles only (existing rows are never re-validated).
// Span is inclusive: a weekly cycle 2026-11-02..2026-11-08 is 7 days.
function dayNumber(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  return Math.round(d.getTime() / 86400000);
}
function validateCycleSpan(cycleType, startDate, endDate) {
  const s = dayNumber(startDate);
  const e = dayNumber(endDate);
  if (s === null || e === null) return 'start_date and end_date must be real calendar dates.';
  if (e < s) return 'end_date must be on or after start_date.';
  const span = e - s + 1;
  if (cycleType === 'weekly' && span !== 7) return `A weekly cycle must span exactly 7 days (start to end inclusive); this one spans ${span}.`;
  if (cycleType === 'monthly' && (span < 28 || span > 31)) return `A monthly cycle must span 28 to 31 days (start to end inclusive); this one spans ${span}.`;
  return null;
}

router.get('/', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    const myZoneId = await resolveUserZoneId(req.user);
    const where = [];
    const params = [];
    if (myZoneId !== null) {
      params.push(myZoneId);
      where.push(`collection_cycles.zone_id = $${params.length}`);
    }
    if (req.query.is_active !== undefined) {
      params.push(req.query.is_active === 'true');
      where.push(`collection_cycles.is_active = $${params.length}`);
    }
    if (req.query.zone_id) {
      const zid = parseStrictId(req.query.zone_id);
      if (zid === null) return res.status(400).json({ error: { message: 'Invalid zone_id filter.', code: 'VALIDATION' } });
      if (myZoneId !== null && zid !== myZoneId) return res.status(403).json({ error: { message: 'You do not have access to that zone.', code: 'FORBIDDEN' } });
      params.push(zid);
      where.push(`collection_cycles.zone_id = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT collection_cycles.*, zones.name AS zone_name FROM collection_cycles
       LEFT JOIN zones ON collection_cycles.zone_id = zones.id
       ${whereSql} ORDER BY collection_cycles.created_at DESC`,
      params
    );
    res.json({ data: result.rows });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to list collection cycles.', code: 'INTERNAL' } });
  }
});

router.get('/:id', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cycle id.', code: 'VALIDATION' } });
  try {
    const result = await pool.query(
      `SELECT collection_cycles.*, zones.name AS zone_name FROM collection_cycles
       LEFT JOIN zones ON collection_cycles.zone_id = zones.id WHERE collection_cycles.id = $1`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: { message: 'Cycle not found.', code: 'NOT_FOUND' } });
    const myZoneId = await resolveUserZoneId(req.user);
    if (myZoneId !== null && result.rows[0].zone_id !== myZoneId) {
      return res.status(403).json({ error: { message: 'You do not have access to this cycle.', code: 'FORBIDDEN' } });
    }
    res.json({ data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load cycle.', code: 'INTERNAL' } });
  }
});

router.post('/', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const { zone_id, cycle_type, start_date, end_date } = req.body;
  const zid = parseStrictId(String(zone_id ?? ''));
  if (zid === null) return res.status(400).json({ error: { message: 'zone_id is required.', code: 'VALIDATION' } });
  if (!VALID_CYCLE_TYPES.includes(cycle_type)) return res.status(400).json({ error: { message: `cycle_type must be one of: ${VALID_CYCLE_TYPES.join(', ')}.`, code: 'VALIDATION' } });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start_date || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end_date || '')) {
    return res.status(400).json({ error: { message: 'start_date and end_date are required (YYYY-MM-DD).', code: 'VALIDATION' } });
  }
  const spanError = validateCycleSpan(cycle_type, start_date, end_date);
  if (spanError) return res.status(400).json({ error: { message: spanError, code: 'VALIDATION' } });
  const myZoneId = await resolveUserZoneId(req.user);
  if (myZoneId !== null && zid !== myZoneId) {
    return res.status(403).json({ error: { message: 'You cannot create a cycle outside your assigned zone.', code: 'FORBIDDEN' } });
  }
  try {
    const result = await pool.query(
      `INSERT INTO collection_cycles (zone_id, cycle_type, start_date, end_date, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [zid, cycle_type, start_date, end_date, req.user.id]
    );
    const cycle = result.rows[0];
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cycle.create', entityType: 'collection_cycle', entityId: cycle.id, before: null, after: cycle });
    res.status(201).json({ data: cycle });
  } catch (err) {
    if (err.code === '23503') return res.status(400).json({ error: { message: 'zone_id does not reference an existing zone.', code: 'VALIDATION' } });
    res.status(500).json({ error: { message: 'Failed to create cycle.', code: 'INTERNAL' } });
  }
});

// PUT|POST /close-ended — bulk-close every ACTIVE manual cycle (auto=false)
// whose end_date is before today in the company timezone. Auto cycles are
// never touched (they are owned by the daily-list generator), nor is any
// cycle that ends today or later. Each cycle goes through exactly the same
// UPDATE + 'cycle.close' audit as PUT /:id/close (closeCycleRow), which has
// no batch/open-work side effects or refusals — so nothing is skipped.
// Zone-scoped roles only ever close cycles in their own zone; a scoped user
// with no resolvable zone closes nothing.
async function closeEnded(req, res) {
  try {
    const role = (req.user.role || '').toLowerCase();
    const myZoneId = await resolveUserZoneId(req.user);
    if (myZoneId === NO_ZONE || (ZONE_SCOPED_ROLES.includes(role) && myZoneId === null)) {
      return res.json({ data: { closed: 0, ids: [], skipped: [], today: null } });
    }
    const today = localParts(new Date(), await getTimezone()).date;
    const params = [today];
    let sql = `SELECT * FROM collection_cycles WHERE is_active AND NOT auto AND end_date < $1::date`;
    if (myZoneId !== null) { params.push(myZoneId); sql += ` AND zone_id = $2`; }
    const candidates = (await pool.query(sql + ' ORDER BY id', params)).rows;
    const ids = [];
    for (const row of candidates) {
      const after = await closeCycleRow(req.user, row);
      if (after) ids.push(row.id);
    }
    res.json({ data: { closed: ids.length, ids, skipped: [], today } });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to close ended cycles.', code: 'INTERNAL' } });
  }
}
router.put('/close-ended', authenticateToken, requireRole(...WRITE_ROLES), closeEnded);
router.post('/close-ended', authenticateToken, requireRole(...WRITE_ROLES), closeEnded);

// Shared close path (single + bulk): flip is_active and audit 'cycle.close'.
// The WHERE is_active guard makes a concurrent double-close a no-op (null).
async function closeCycleRow(user, before) {
  const result = await pool.query(`UPDATE collection_cycles SET is_active = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND is_active RETURNING *`, [before.id]);
  if (result.rows.length === 0) return null;
  await logAudit({ actorId: user.id, actorUsername: user.username, action: 'cycle.close', entityType: 'collection_cycle', entityId: before.id, before, after: result.rows[0] });
  return result.rows[0];
}

// PUT /:id/close — cycle lifecycle is a plain boolean (is_active), matching
// the current system's own proven two-state model (see db.js comment) —
// no new lifecycle vocabulary invented.
router.put('/:id/close', authenticateToken, requireRole(...WRITE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cycle id.', code: 'VALIDATION' } });
  try {
    const existing = await pool.query('SELECT * FROM collection_cycles WHERE id = $1', [id]);
    if (existing.rows.length === 0) return res.status(404).json({ error: { message: 'Cycle not found.', code: 'NOT_FOUND' } });
    const myZoneId = await resolveUserZoneId(req.user);
    if (myZoneId !== null && existing.rows[0].zone_id !== myZoneId) {
      return res.status(403).json({ error: { message: 'You do not have access to this cycle.', code: 'FORBIDDEN' } });
    }
    const result = await pool.query(`UPDATE collection_cycles SET is_active = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`, [id]);
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cycle.close', entityType: 'collection_cycle', entityId: id, before: existing.rows[0], after: result.rows[0] });
    res.json({ data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to close cycle.', code: 'INTERNAL' } });
  }
});

module.exports = router;
