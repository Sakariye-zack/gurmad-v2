const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { pool } = require('../db');
const { resolveScopedZoneId } = require('../lib/zoneScope');
const { sniffFileType } = require('../lib/fileSniff');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { rejectIfInfected } = require('../lib/virusScan');
const {
  MANAGEMENT_ROLES, STATUSES, createComplaint, getComplaintsForStaff, getComplaintDetailForStaff,
  updateComplaintStatus, assignComplaint, replyToComplaint, setComplaintPriority,
} = require('../lib/complaintsService');
const escalation = require('../lib/complaintsEscalation');
const logger = require('../lib/logger');

const router = express.Router();

// RBAC: Admin/Gudoomiye = full management. Zone Accountant/Head of Cashiers =
// read-only. Collector = no access. Phase 6: the Cashier / Group leader sees
// ONLY the complaints of customers in his own Sub Zones (lib/cashierScope via
// lib/complaintsEscalation.resolveComplaintScope, fail closed), may add notes,
// start progress, resolve (with a note) and ESCALATE to the district manager;
// he can never assign, set priority, reply, close or touch an escalated
// complaint. The gudoomiye (own district) / admin resolve or return it.
const VIEW_ROLES = ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'];
const ZONE_SCOPED_ROLES = ['gudoomiye', 'zone_accountant'];

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads', 'complaints');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME.includes(file.mimetype)),
});

function parseStrictId(raw) {
  if (!/^\d+$/.test(String(raw))) return null;
  return parseInt(raw, 10);
}

// Shared fail-closed zone scope (lib/zoneScope.js): null = company-wide,
// a zone id, or NO_ZONE (-1) for a scoped role with no resolvable zone —
// which matches no row and fails every zone check.
async function resolveUserZoneId(user) {
  return resolveScopedZoneId(user, { scopedRoles: ZONE_SCOPED_ROLES });
}

router.get('/', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  const status = req.query.status === undefined || req.query.status === '' ? null : String(req.query.status);
  if (status !== null && !STATUSES.includes(status)) return res.status(400).json({ error: { message: 'Invalid status filter.', code: 'VALIDATION' } });
  const limit = req.query.limit === undefined ? 100 : parseInt(req.query.limit, 10);
  const offset = req.query.offset === undefined ? 0 : parseInt(req.query.offset, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) {
    return res.status(400).json({ error: { message: 'limit must be 1-200 and offset >= 0.', code: 'VALIDATION' } });
  }
  try {
    const scope = await escalation.resolveComplaintScope(req.user);
    if (scope.denied) return res.status(403).json({ error: { message: 'You do not have permission to perform this action.', code: 'FORBIDDEN' } });
    const rows = await getComplaintsForStaff({ zoneId: scope.zoneId, routeIds: scope.routeIds, status, limit, offset });
    const total = rows.length ? rows[0].total_count : 0;
    return res.json({ data: rows.map(({ total_count: _t, ...r }) => r), meta: { total, limit, offset } });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to load complaints.', code: 'INTERNAL' } });
  }
});

// Sidebar badge: escalated complaints waiting on a manager / admin, or the
// open complaints of a cashier's Sub Zones. Scope-resolved server side.
router.get('/counts', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    return res.json({ data: await escalation.complaintCounts(req.user) });
  } catch (err) {
    logger.error('complaint_counts_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to load complaint counts.', code: 'INTERNAL' } });
  }
});

// Staff-initiated creation — Admin/Gudoomiye only (approved OD-3).
router.post('/', authenticateToken, requireRole(...MANAGEMENT_ROLES), async (req, res) => {
  const { customer_id, title, description, priority } = req.body || {};
  const customerId = parseStrictId(customer_id);
  if (customerId === null) return res.status(400).json({ error: { message: 'A valid customer_id is required.', code: 'VALIDATION' } });
  if (typeof title !== 'string' || !title.trim() || typeof description !== 'string' || !description.trim()) {
    return res.status(400).json({ error: { message: 'title and description are required.', code: 'VALIDATION' } });
  }
  const validPriority = ['low', 'medium', 'high'].includes(priority) ? priority : 'medium';
  try {
    const custRes = await pool.query('SELECT id FROM customers WHERE id = $1', [customerId]);
    if (custRes.rows.length === 0) return res.status(404).json({ error: { message: 'Customer not found.', code: 'NOT_FOUND' } });
    const complaint = await createComplaint({
      customerId, title: title.trim(), description: description.trim(), priority: validPriority,
      source: 'staff', createdBy: req.user.id,
    });
    return res.status(201).json({ data: complaint });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to create complaint.', code: 'INTERNAL' } });
  }
});

router.get('/:id', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  try {
    const scope = await escalation.resolveComplaintScope(req.user);
    if (scope.denied) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
    const complaint = await getComplaintDetailForStaff({ complaintId: id, zoneId: scope.zoneId, routeIds: scope.routeIds });
    if (!complaint) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
    return res.json({ data: complaint });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to load complaint.', code: 'INTERNAL' } });
  }
});

router.put('/:id/status', authenticateToken, requireRole(...MANAGEMENT_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  const { status, note } = req.body || {};
  if (!['pending', 'in_progress', 'resolved', 'closed'].includes(status)) {
    return res.status(400).json({ error: { message: 'Invalid status value.', code: 'VALIDATION' } });
  }
  try {
    const zoneId = await resolveUserZoneId(req.user);
    const result = await updateComplaintStatus({ complaintId: id, newStatus: status, actorId: req.user.id, actorUsername: req.user.username, actorRole: req.user.role, zoneId, note: note === undefined ? null : note });
    if (result.error === 'NOT_FOUND') return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
    if (result.error === 'NOTE_REQUIRED' || result.error === 'NOTE_INVALID') {
      return res.status(400).json({ error: { message: 'A resolution note of 5-500 characters is required to resolve an escalated complaint.', code: 'VALIDATION' } });
    }
    if (result.error === 'ILLEGAL_TRANSITION') {
      return res.status(400).json({ error: { message: `Cannot transition from '${result.before}' to '${status}'.`, code: 'VALIDATION' } });
    }
    return res.json({ data: result.data });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to update status.', code: 'INTERNAL' } });
  }
});

router.put('/:id/assign', authenticateToken, requireRole(...MANAGEMENT_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const employeeId = parseStrictId(req.body?.employee_id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  if (employeeId === null) return res.status(400).json({ error: { message: 'A valid employee_id is required.', code: 'VALIDATION' } });
  try {
    const zoneId = await resolveUserZoneId(req.user);
    const result = await assignComplaint({ complaintId: id, employeeId, actorId: req.user.id, zoneId });
    if (result.error === 'NOT_FOUND') return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
    if (result.error === 'EMPLOYEE_NOT_FOUND') return res.status(400).json({ error: { message: 'Employee not found.', code: 'VALIDATION' } });
    if (result.error === 'EMPLOYEE_INACTIVE') return res.status(400).json({ error: { message: 'Employee is not active.', code: 'VALIDATION' } });
    if (result.error === 'EMPLOYEE_INELIGIBLE_TYPE') return res.status(400).json({ error: { message: 'Employee is not eligible for complaint assignment (office staff only).', code: 'VALIDATION' } });
    if (result.error === 'EMPLOYEE_WRONG_ZONE') return res.status(400).json({ error: { message: 'Employee does not belong to this complaint\'s zone.', code: 'VALIDATION' } });
    return res.json({ data: result.data });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to assign complaint.', code: 'INTERNAL' } });
  }
});

router.put('/:id/priority', authenticateToken, requireRole(...MANAGEMENT_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  const { priority } = req.body || {};
  if (!['low', 'medium', 'high'].includes(priority)) {
    return res.status(400).json({ error: { message: 'Invalid priority value.', code: 'VALIDATION' } });
  }
  try {
    const zoneId = await resolveUserZoneId(req.user);
    const result = await setComplaintPriority({ complaintId: id, priority, actorId: req.user.id, zoneId });
    if (result.error === 'NOT_FOUND') return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
    return res.json({ data: result.data });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to update priority.', code: 'INTERNAL' } });
  }
});

router.put('/:id/reply', authenticateToken, requireRole(...MANAGEMENT_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  const { reply } = req.body || {};
  if (typeof reply !== 'string' || !reply.trim()) {
    return res.status(400).json({ error: { message: 'Reply cannot be empty.', code: 'VALIDATION' } });
  }
  try {
    const zoneId = await resolveUserZoneId(req.user);
    const result = await replyToComplaint({ complaintId: id, reply: reply.trim(), actorId: req.user.id, zoneId });
    if (result.error === 'NOT_FOUND') return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
    return res.json({ data: result.data });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to save reply.', code: 'INTERNAL' } });
  }
});

// Phase 6 — escalation workflow. Every handler is one transaction in
// lib/complaintsEscalation.js (row lock, change, timeline, audit, notify).
function sendOutcome(res, out, okStatus = 200) {
  if (out.ok === false) return res.status(out.status).json({ error: { message: out.error.message, code: out.error.code } });
  return res.status(okStatus).json({ data: out.data });
}
function strictBodyKeys(body, allowed) {
  return body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every((k) => allowed.includes(k));
}
const badBody = (res) => res.status(400).json({ error: { message: 'Unexpected or missing fields in the request body.', code: 'VALIDATION' } });

// Cashier / Group leader (own Sub Zones) or admin reports the complaint to
// the district manager.
router.post('/:id/escalate', authenticateToken, requireRole('cashier'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  if (!strictBodyKeys(req.body, ['note'])) return badBody(res);
  try {
    return sendOutcome(res, await escalation.escalateComplaint({ user: req.user, complaintId: id, note: req.body.note }));
  } catch (err) {
    logger.error('complaint_escalate_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to escalate the complaint. Nothing was saved.', code: 'INTERNAL' } });
  }
});

// The district manager (or admin) sends an escalated complaint back to the leader.
router.post('/:id/return', authenticateToken, requireRole('gudoomiye'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  if (!strictBodyKeys(req.body, ['note'])) return badBody(res);
  try {
    return sendOutcome(res, await escalation.returnComplaint({ user: req.user, complaintId: id, note: req.body.note }));
  } catch (err) {
    logger.error('complaint_return_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to return the complaint. Nothing was saved.', code: 'INTERNAL' } });
  }
});

// Internal timeline note (never shown to the customer).
router.post('/:id/notes', authenticateToken, requireRole('cashier', 'gudoomiye'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  if (!strictBodyKeys(req.body, ['note'])) return badBody(res);
  try {
    return sendOutcome(res, await escalation.addComplaintNote({ user: req.user, complaintId: id, note: req.body.note }), 201);
  } catch (err) {
    logger.error('complaint_note_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to save the note.', code: 'INTERNAL' } });
  }
});

// The leader's own status updates: in progress, or resolved with a note.
router.post('/:id/progress', authenticateToken, requireRole('cashier'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  if (!strictBodyKeys(req.body, ['status', 'note'])) return badBody(res);
  try {
    return sendOutcome(res, await escalation.leaderProgress({ user: req.user, complaintId: id, status: req.body.status, note: req.body.note }));
  } catch (err) {
    logger.error('complaint_progress_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to update the complaint. Nothing was saved.', code: 'INTERNAL' } });
  }
});

router.post('/:id/attachments', authenticateToken, requireRole(...MANAGEMENT_ROLES), upload.single('file'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
  if (!req.file) return res.status(400).json({ error: { message: 'A file (PDF, JPEG, or PNG, max 10MB) is required.', code: 'VALIDATION' } });
  // Content-sniffing validation (Future CR promoted to in-scope, Phase 10
  // Gap Audit) — see lib/fileSniff.js. diskStorage means the file is
  // already written by the time this handler runs; read it back to sniff.
  if (!sniffFileType(fs.readFileSync(req.file.path), req.file.mimetype)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: { message: 'File content does not match its claimed type.', code: 'VALIDATION' } });
  }
  if (await rejectIfInfected(req, res, { filePath: req.file.path, label: 'complaint_attachment' })) return;
  try {
    const complaintRes = await pool.query('SELECT id FROM complaints WHERE id = $1', [id]);
    if (complaintRes.rows.length === 0) return res.status(404).json({ error: { message: 'Complaint not found.', code: 'NOT_FOUND' } });
    const r = await pool.query(
      `INSERT INTO complaint_attachments (complaint_id, original_filename, storage_path, mime_type, file_size, uploaded_by_customer, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, FALSE, $6) RETURNING id, original_filename, mime_type, uploaded_at`,
      [id, req.file.originalname, req.file.path, req.file.mimetype, req.file.size, req.user.id]
    );
    return res.status(201).json({ data: r.rows[0] });
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to upload attachment.', code: 'INTERNAL' } });
  }
});

router.get('/:id/attachments/:attId', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const attId = parseStrictId(req.params.attId);
  if (id === null || attId === null) return res.status(404).json({ error: { message: 'Attachment not found.', code: 'NOT_FOUND' } });
  try {
    const scope = await escalation.resolveComplaintScope(req.user);
    const complaint = scope.denied ? null : await getComplaintDetailForStaff({ complaintId: id, zoneId: scope.zoneId, routeIds: scope.routeIds });
    if (!complaint) return res.status(404).json({ error: { message: 'Attachment not found.', code: 'NOT_FOUND' } });
    const attRes = await pool.query('SELECT * FROM complaint_attachments WHERE id = $1 AND complaint_id = $2', [attId, id]);
    if (attRes.rows.length === 0) return res.status(404).json({ error: { message: 'Attachment not found.', code: 'NOT_FOUND' } });
    return res.download(attRes.rows[0].storage_path, attRes.rows[0].original_filename);
  } catch (err) {
    return res.status(500).json({ error: { message: 'Failed to load attachment.', code: 'INTERNAL' } });
  }
});

module.exports = router;
