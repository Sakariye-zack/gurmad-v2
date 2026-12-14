const express = require('express');
const { logAudit } = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { resolveCashierScope } = require('../lib/cashierScope');
const { resolveAccessContext } = require('../lib/accessResolution');
const { toCsv } = require('../lib/csvImportExport');
const audit = require('../lib/leaderAudit');
const logger = require('../lib/logger');

// Collector money chain, phase 6 — the Cashier / Group leader's READ-ONLY
// audit of one of his collectors. Mounted by routes/cashouts.js at
//   /api/v2/cashouts/my-collectors/:collectorId/audit
// Role: cashier (his own scope) or admin (passes cashier_user_id, like the
// "My collectors" page). A collector, or a cashier whose scope does not
// include :collectorId, gets 403 / 404 and learns nothing. No write route
// exists here. All the logic lives in lib/leaderAudit.js.
const router = express.Router({ mergeParams: true });

const notFound = (res) => res.status(404).json({ error: { message: 'Collector not found.', code: 'NOT_FOUND' } });
const bad = (res, message) => res.status(400).json({ error: { message, code: 'VALIDATION' } });

// Money and customer data of one collector: never cached by a browser or proxy.
router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
router.use(authenticateToken, requireRole('cashier'));

// Resolves the viewing cashier (the caller, or the cashier an admin names)
// and his scope. Sets req.audit = { scope, collectorId, receiverId } or
// answers and returns false.
async function prepare(req, res) {
  if (!/^\d+$/.test(String(req.params.collectorId))) { notFound(res); return false; }
  let viewer = req.user;
  if (String(req.user.role).toLowerCase() !== 'cashier') {
    if (!/^\d+$/.test(String(req.query.cashier_user_id || ''))) { bad(res, 'cashier_user_id is required.'); return false; }
    const ctx = await resolveAccessContext(parseInt(req.query.cashier_user_id, 10));
    if (!ctx || String(ctx.role).toLowerCase() !== 'cashier') { bad(res, 'cashier_user_id must be a cashier.'); return false; }
    viewer = { id: ctx.userId, role: ctx.role, zone: ctx.zoneName };
  }
  const scope = await resolveCashierScope(viewer);
  req.audit = { scope, collectorId: parseInt(req.params.collectorId, 10), receiverId: viewer.id };
  return true;
}

function respond(res, out) {
  if (out.notFound) return notFound(res);
  if (out.error) return bad(res, out.error);
  return res.json({ data: out.data });
}

router.get('/', async (req, res) => {
  try {
    if (!(await prepare(req, res))) return undefined;
    const { scope, collectorId, receiverId } = req.audit;
    return respond(res, await audit.summary(scope, collectorId, receiverId, req.query));
  } catch (err) {
    logger.error('leader_audit_summary_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to load the audit.', code: 'INTERNAL' } });
  }
});

for (const name of ['payments', 'reconciliation', 'debts', 'shortages', 'customers']) {
  router.get(`/${name}`, async (req, res) => {
    try {
      if (!(await prepare(req, res))) return undefined;
      const { scope, collectorId, receiverId } = req.audit;
      return respond(res, await audit.dataset(name, scope, collectorId, receiverId, req.query));
    } catch (err) {
      logger.error('leader_audit_dataset_failed', { dataset: name, message: err && err.message });
      return res.status(500).json({ error: { message: 'Failed to load the audit.', code: 'INTERNAL' } });
    }
  });
}

router.get('/flags', async (req, res) => {
  try {
    if (!(await prepare(req, res))) return undefined;
    const { scope, collectorId, receiverId } = req.audit;
    const collector = await audit.loadCollector(scope, collectorId);
    if (!collector) return notFound(res);
    const ctx = await audit.context(scope, collectorId, receiverId, require('../db').pool);
    return res.json({ data: { flags: await audit.flags(ctx), thresholds: audit.FLAG_THRESHOLDS } });
  } catch (err) {
    logger.error('leader_audit_flags_failed', { message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to load the audit.', code: 'INTERNAL' } });
  }
});

// ---- CSV export (same scope as the screens; formula-injection safe) ----
const money = (v) => (v === null || v === undefined ? '' : Number(v));
const iso = (v) => (v ? new Date(v).toISOString() : '');
const day = (v) => (v ? String(v).slice(0, 10) : '');
const COLUMNS = {
  payments: {
    columns: [
      { key: 'id', label: 'Payment ID' }, { key: 'created_at', label: 'Recorded at' }, { key: 'customer_number', label: 'Customer number' },
      { key: 'customer_name', label: 'Customer' }, { key: 'invoice_number', label: 'Invoice' }, { key: 'debt_id', label: 'Debt ID' },
      { key: 'method', label: 'Method' }, { key: 'currency', label: 'Currency' }, { key: 'amount', label: 'Amount' }, { key: 'amount_usd', label: 'Amount USD' },
      { key: 'status', label: 'Status' }, { key: 'reference_code', label: 'Reference' }, { key: 'electronic_unconfirmed', label: 'Electronic unconfirmed' },
      { key: 'covered_by_cashout', label: 'Handed over in cashout' },
    ],
    rows: (d) => d.rows.map((r) => ({ ...r, created_at: iso(r.created_at), amount: money(r.amount), amount_usd: money(r.amount_usd), electronic_unconfirmed: r.electronic_unconfirmed ? 'yes' : 'no' })),
  },
  reconciliation: {
    columns: [
      { key: 'date', label: 'Date' }, { key: 'collected_usd', label: 'Collected USD' }, { key: 'collected_slsh', label: 'Collected SLSH' },
      { key: 'handed_usd', label: 'Handed over USD' }, { key: 'handed_slsh', label: 'Handed over SLSH' },
      { key: 'outstanding_usd', label: 'Outstanding USD' }, { key: 'outstanding_slsh', label: 'Outstanding SLSH' },
    ],
    rows: (d) => d.days.map((x) => ({
      date: x.date, collected_usd: x.collected.USD, collected_slsh: x.collected.SLSH, handed_usd: x.handed_over.USD, handed_slsh: x.handed_over.SLSH,
      outstanding_usd: x.outstanding.USD, outstanding_slsh: x.outstanding.SLSH,
    })),
  },
  debts: {
    columns: [
      { key: 'customer_number', label: 'Customer number' }, { key: 'customer_name', label: 'Customer' }, { key: 'currency', label: 'Currency' },
      { key: 'remaining', label: 'Remaining' }, { key: 'state', label: 'State' }, { key: 'age_days', label: 'Age (days)' }, { key: 'age_bucket', label: 'Age bucket' },
      { key: 'promise_date', label: 'Promise date' }, { key: 'last_followup_at', label: 'Last follow-up' },
    ],
    rows: (d) => d.rows.map((r) => ({ ...r, promise_date: day(r.promise_date), last_followup_at: iso(r.last_followup_at), remaining: money(r.remaining) })),
  },
  shortages: {
    columns: [
      { key: 'cashout_number', label: 'Handover' }, { key: 'created_at', label: 'Date' }, { key: 'currency', label: 'Currency' },
      { key: 'shortage_amount', label: 'Shortage' }, { key: 'status', label: 'Status' }, { key: 'reason', label: 'Reason' }, { key: 'resolved_amount', label: 'Resolved amount' },
    ],
    rows: (d) => d.rows.map((r) => ({ ...r, created_at: iso(r.created_at), shortage_amount: money(r.shortage_amount), resolved_amount: money(r.resolved_amount) })),
  },
  customers: {
    columns: [
      { key: 'customer_number', label: 'Customer number' }, { key: 'name', label: 'Customer' }, { key: 'status', label: 'Status' },
      { key: 'created_at', label: 'Registered at' }, { key: 'approved_at', label: 'Approved at' }, { key: 'rejected_at', label: 'Rejected at' }, { key: 'rejection_reason', label: 'Rejection reason' },
    ],
    rows: (d) => d.rows.map((r) => ({ ...r, created_at: iso(r.created_at), approved_at: iso(r.approved_at), rejected_at: iso(r.rejected_at) })),
  },
};

router.get('/export', async (req, res) => {
  const name = String(req.query.dataset || '');
  if (!audit.DATASETS.includes(name)) return bad(res, `dataset must be one of: ${audit.DATASETS.join(', ')}.`);
  try {
    if (!(await prepare(req, res))) return undefined;
    const { scope, collectorId, receiverId } = req.audit;
    const out = await audit.dataset(name, scope, collectorId, receiverId, req.query, require('../db').pool, { all: true });
    if (out.notFound) return notFound(res);
    if (out.error) return bad(res, out.error);
    const def = COLUMNS[name];
    let rows = def.rows(out.data);
    const truncated = rows.length > audit.EXPORT_MAX_ROWS;
    if (truncated) rows = rows.slice(0, audit.EXPORT_MAX_ROWS);
    const csv = toCsv(rows, def.columns);
    await logAudit({
      actorId: req.user.id, actorUsername: req.user.username, action: 'report.export', entityType: 'leader_audit', entityId: collectorId,
      before: null, after: { dataset: name, rowCount: rows.length, truncated, period: out.data.period, cashier_scope_viewer: receiverId },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="collector-${collectorId}-${name}-${out.data.period.from}_${out.data.period.to}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    if (truncated) res.setHeader('X-Export-Truncated', 'true');
    return res.send(csv);
  } catch (err) {
    logger.error('leader_audit_export_failed', { dataset: name, message: err && err.message });
    return res.status(500).json({ error: { message: 'Failed to export.', code: 'INTERNAL' } });
  }
});

module.exports = router;
