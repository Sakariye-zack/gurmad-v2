const express = require('express');
const { requireRole } = require('../middleware/auth');
const reg = require('../lib/customerRegistration');
const logger = require('../lib/logger');

// Collector money chain, phase 5 — collector-registered customers. Mounted
// inside routes/collectionSync.js (after its authenticateToken), so every
// path here is /api/v2/collection-sync/customers... Role collector ONLY: an
// admin does not register customers through the field endpoint (staff use
// POST /customers). The Sub Zone, district, type and price are never taken
// from the request — see lib/customerRegistration.js.
const router = express.Router();

const send = (res, e) => {
  if (e.retryAfterSec) res.set('Retry-After', String(e.retryAfterSec));
  return res.status(e.status).json({ error: { message: e.message, code: e.code } });
};

// POST /customers — register one customer (online). Idempotent on action_uuid:
// the same uuid again returns the original (200, meta.outcome 'already_applied').
router.post('/customers', requireRole('collector'), async (req, res) => {
  const v = reg.validateRegistrationInput(req.body);
  if (v.error) return res.status(400).json({ error: { message: v.error, code: 'VALIDATION' } });
  try {
    const out = await reg.registerCustomer({ user: req.user, input: v.value, source: 'online' });
    if (out.kind === 'ok') return res.status(201).json({ data: out.customer, meta: { outcome: 'accepted' } });
    if (out.kind === 'already_applied') return res.status(200).json({ data: out.customer, meta: { outcome: 'already_applied' } });
    return send(res, out);
  } catch (err) {
    logger.error('collector_customer_register_route_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to register the customer. Nothing was saved; it may be retried.', code: 'INTERNAL' } });
  }
});

// GET /customers/options — his Sub Zones, the type his profile allows, the daily allowance.
router.get('/customers/options', requireRole('collector'), async (req, res) => {
  try {
    return res.json({ data: await reg.registrationOptions(req.user) });
  } catch (err) {
    logger.error('collector_customer_options_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to load the registration form.', code: 'INTERNAL' } });
  }
});

// GET /customers — the collector's OWN registrations (status chips), paginated.
router.get('/customers', requireRole('collector'), async (req, res) => {
  try {
    const out = await reg.listOwn(req.user, req.query);
    if (out.kind !== 'ok') return send(res, out);
    return res.json({ data: out.rows, meta: out.meta });
  } catch (err) {
    logger.error('collector_customers_list_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to load your customers.', code: 'INTERNAL' } });
  }
});

// PUT /customers/:id — fix name / phone / address of his own pending or
// rejected registration (a rejected one goes back to the approvers).
router.put('/customers/:id', requireRole('collector'), async (req, res) => {
  if (!/^\d{1,10}$/.test(req.params.id)) return res.status(400).json({ error: { message: 'Invalid customer id.', code: 'VALIDATION' } });
  try {
    const out = await reg.editRegistration({ user: req.user, customerId: Number(req.params.id), body: req.body });
    if (out.kind !== 'ok') return send(res, out);
    return res.json({ data: out.customer });
  } catch (err) {
    logger.error('collector_customer_edit_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to update the customer.', code: 'INTERNAL' } });
  }
});

module.exports = router;
