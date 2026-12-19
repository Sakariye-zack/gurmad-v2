const express = require('express');
const { resolveScopedZoneId } = require('../lib/zoneScope');
const { authenticateToken, requirePermission } = require('../middleware/auth');
const {
  getHeadcountSummary, getAttendanceSummary, getLeaveSummary,
  getPayrollSummary, getPayrollByZone, getPayrollHistory,
} = require('../lib/hrCalculations');

const router = express.Router();

// Phase 1 HR & Payroll — Spec §17/§19. Thin routes only, zero
// calculation logic here — matches reports.js's own discipline exactly.
// No modification to reports.js/reportsCalculations.js anywhere.
// Gates are permission keys (db.js seeds the former role lists as defaults).
const ZONE_SCOPED_ROLES = ['gudoomiye', 'zone_accountant'];

function parseStrictId(raw) {
  if (!/^\d+$/.test(String(raw ?? ''))) return null;
  return parseInt(raw, 10);
}

// Shared fail-closed zone scope (lib/zoneScope.js): null = company-wide,
// a zone id, or NO_ZONE (-1) for a scoped role with no resolvable zone —
// which matches no row and fails every zone check.
async function resolveUserZoneId(user) {
  return resolveScopedZoneId(user, { scopedRoles: ZONE_SCOPED_ROLES });
}

router.get('/headcount', authenticateToken, requirePermission('hr_reports.view'), async (req, res) => {
  try {
    const myZoneId = await resolveUserZoneId(req.user);
    res.json({ data: await getHeadcountSummary({ zoneId: myZoneId }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load headcount summary.', code: 'INTERNAL' } });
  }
});

router.get('/attendance-summary', authenticateToken, requirePermission('hr_reports.view'), async (req, res) => {
  const { period_start, period_end } = req.query;
  if (!period_start || !period_end) return res.status(400).json({ error: { message: 'period_start and period_end are required.', code: 'VALIDATION' } });
  try {
    const myZoneId = await resolveUserZoneId(req.user);
    res.json({ data: await getAttendanceSummary({ zoneId: myZoneId, periodStart: period_start, periodEnd: period_end }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load attendance summary.', code: 'INTERNAL' } });
  }
});

router.get('/leave-summary', authenticateToken, requirePermission('hr_reports.view'), async (req, res) => {
  const { period_start, period_end } = req.query;
  if (!period_start || !period_end) return res.status(400).json({ error: { message: 'period_start and period_end are required.', code: 'VALIDATION' } });
  try {
    const myZoneId = await resolveUserZoneId(req.user);
    res.json({ data: await getLeaveSummary({ zoneId: myZoneId, periodStart: period_start, periodEnd: period_end }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load leave summary.', code: 'INTERNAL' } });
  }
});

router.get('/payroll-summary', authenticateToken, requirePermission('hr_reports.payroll_summary'), async (req, res) => {
  const payrollPeriodId = parseStrictId(req.query.payroll_period_id);
  if (payrollPeriodId === null) return res.status(400).json({ error: { message: 'payroll_period_id is required.', code: 'VALIDATION' } });
  try {
    const myZoneId = await resolveUserZoneId(req.user);
    res.json({ data: await getPayrollSummary({ payrollPeriodId, zoneId: myZoneId }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load payroll summary.', code: 'INTERNAL' } });
  }
});

router.get('/payroll-by-zone', authenticateToken, requirePermission('hr_reports.payroll_by_zone'), async (req, res) => {
  const payrollPeriodId = parseStrictId(req.query.payroll_period_id);
  if (payrollPeriodId === null) return res.status(400).json({ error: { message: 'payroll_period_id is required.', code: 'VALIDATION' } });
  try {
    res.json({ data: await getPayrollByZone({ payrollPeriodId }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load payroll by zone.', code: 'INTERNAL' } });
  }
});

router.get('/payroll-history', authenticateToken, requirePermission('hr_reports.view'), async (req, res) => {
  const employeeId = parseStrictId(req.query.employee_id);
  if (employeeId === null) return res.status(400).json({ error: { message: 'employee_id is required.', code: 'VALIDATION' } });
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    res.json({ data: await getPayrollHistory({ employeeId, limit, offset }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load payroll history.', code: 'INTERNAL' } });
  }
});

module.exports = router;
