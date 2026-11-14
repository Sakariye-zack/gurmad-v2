const express = require('express');
const { logAudit } = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const integrity = require('../lib/moneyIntegrity');

// Risk fix 8 — money integrity checker (read-only), admin only.
//   GET  /api/v2/admin/integrity  -> the latest stored run (runs once if none)
//   POST /api/v2/admin/integrity  -> re-run now (stored as the latest run)
const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

router.get('/', async (req, res) => {
  try {
    const stored = await integrity.latestStored();
    res.json({ data: stored || (await integrity.runAndStore()) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load the money integrity checks.', code: 'INTERNAL' } });
  }
});

router.post('/', async (req, res) => {
  try {
    const result = await integrity.runAndStore();
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'money_integrity.run', entityType: 'money_integrity', entityId: null, before: null, after: { count: result.count, hash: result.hash } });
    res.json({ data: result });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to run the money integrity checks.', code: 'INTERNAL' } });
  }
});

module.exports = router;
