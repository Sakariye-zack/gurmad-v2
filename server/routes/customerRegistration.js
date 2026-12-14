const express = require('express');
const { authenticateToken, requireRole } = require('../middleware/auth');
const reg = require('../lib/customerRegistration');
const logger = require('../lib/logger');

// Collector money chain, phase 5 — the approvers' side. Mounted at
// /api/v2/customers BEFORE routes/customers.js (so /pending is not read as a
// customer id). RBAC: cashier (only his own Sub Zones / Groups), gudoomiye
// (his district), admin (everything, audited). Everyone else gets 403.
const router = express.Router();
const APPROVER_ROLES = ['admin', 'gudoomiye', 'cashier'];

const send = (res, e) => res.status(e.status).json({ error: { message: e.message, code: e.code, ...(e.current_status ? { current_status: e.current_status } : {}) } });
const idOf = (raw) => (/^\d{1,10}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null);

router.get('/pending/count', authenticateToken, requireRole(...APPROVER_ROLES), async (req, res) => {
  try {
    return res.json({ data: { pending: await reg.countPending(req.user) } });
  } catch (err) {
    logger.error('customer_pending_count_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to count pending customers.', code: 'INTERNAL' } });
  }
});

router.get('/pending', authenticateToken, requireRole(...APPROVER_ROLES), async (req, res) => {
  try {
    const out = await reg.listPending(req.user, req.query);
    if (out.kind !== 'ok') return send(res, out);
    return res.json({ data: out.rows, meta: out.meta });
  } catch (err) {
    logger.error('customer_pending_list_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to load pending customers.', code: 'INTERNAL' } });
  }
});

router.post('/:id/approve', authenticateToken, requireRole(...APPROVER_ROLES), async (req, res) => {
  const id = idOf(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid customer id.', code: 'VALIDATION' } });
  try {
    const out = await reg.approveRegistration({ user: req.user, customerId: id, body: req.body });
    if (out.kind !== 'ok') return send(res, out);
    return res.json({ data: out.customer });
  } catch (err) {
    logger.error('customer_approve_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to approve the customer. Nothing was changed.', code: 'INTERNAL' } });
  }
});

router.post('/:id/reject', authenticateToken, requireRole(...APPROVER_ROLES), async (req, res) => {
  const id = idOf(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid customer id.', code: 'VALIDATION' } });
  try {
    const out = await reg.rejectRegistration({ user: req.user, customerId: id, body: req.body });
    if (out.kind !== 'ok') return send(res, out);
    return res.json({ data: out.customer });
  } catch (err) {
    logger.error('customer_reject_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to reject the customer. Nothing was changed.', code: 'INTERNAL' } });
  }
});

module.exports = router;
