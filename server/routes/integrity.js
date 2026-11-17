const express = require('express');
const { logAudit } = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const integrity = require('../lib/moneyIntegrity');

// Risk fix 8 — money integrity checker (read-only), admin only.
//   GET  /api/v2/admin/integrity  -> the latest stored run (runs once if none)
//   POST /api/v2/admin/integrity  -> re-run now (stored as the latest run)
const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

// One run at a time; GET never waits more than GET_TIME_CAP_MS for a run.
const GET_TIME_CAP_MS = Number(process.env.INTEGRITY_GET_TIME_CAP_MS || 15000);
let inFlight = null;
function runOnce() {
  if (!inFlight) inFlight = integrity.runAndStore().finally(() => { inFlight = null; });
  return inFlight;
}

router.get('/', async (req, res) => {
  try {
    // The cached last run when there is one (the daily monitor / POST keep
    // it fresh); otherwise run now, but answer within the time cap — a run
    // still going keeps working and is stored when it finishes.
    const stored = await integrity.latestStored();
    if (stored) return res.json({ data: stored });
    const run = runOnce();
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), GET_TIME_CAP_MS).unref());
    const result = await Promise.race([run, timeout]);
    if (!result) return res.status(202).json({ data: null, meta: { running: true, message: 'The integrity checks are still running — try again shortly.' } });
    res.json({ data: result });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load the money integrity checks.', code: 'INTERNAL' } });
  }
});

router.post('/', async (req, res) => {
  try {
    const result = await runOnce();
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'money_integrity.run', entityType: 'money_integrity', entityId: null, before: null, after: { count: result.count, hash: result.hash } });
    res.json({ data: result });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to run the money integrity checks.', code: 'INTERNAL' } });
  }
});

module.exports = router;
