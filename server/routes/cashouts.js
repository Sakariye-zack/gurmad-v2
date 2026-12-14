const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { pool, logAudit } = require('../db');
const { resolveScopedZoneId, resolveZoneScope } = require('../lib/zoneScope');
const { sniffFileType } = require('../lib/fileSniff');
const { authenticateToken, requireRole } = require('../middleware/auth');
const {
  computeExpectedForPeriod, hasOverlappingCashout, EPSILON, DENOMINATIONS, CURRENCIES,
  getCashoutControls, getCurrentRate, computeBreakdownForPeriod, listElectronicPayments, normalizeCashCount,
  normalizeElectronicConfirm, resolveElectronicConfirm, buildBreakdown, classifyVariance, computeDepositStatus, requiredDeposit,
  listUncoveredPayments, listCollectorHoldings, unappliedScopeSql,
  UNAPPLIED_COVERED_SQL, listHandoverUnapplied, addUnappliedToExpected, needsStatement,
} = require('../lib/cashoutCalculations');
const { resolveCashierScope, resolveCollectorAccess } = require('../lib/cashierScope');
const { resolveAccessContext } = require('../lib/accessResolution');
const myCollectors = require('../lib/myCollectors');
const cashout2 = require('../lib/cashout2');
const financeLedger = require('../lib/financeLedger');
const { auditTx } = require('../lib/handover');
const { computeAssignment } = require('../lib/cashierAssignment');
const { getTimezone } = require('../lib/autoBilling');
const { buildCashoutDocx } = require('../lib/documentGenerators');
const { rejectIfInfected } = require('../lib/virusScan');
const { createStaffNotification, logNotificationFailure, bilingual } = require('../lib/staffNotifications');

const router = express.Router();

// Workflow clarification (this checkpoint): Cashier receives/records money
// (Module 6, already closed); Head of Cashiers performs/manages the Cashout
// & reconciliation. Create/manage authority sits with Head of Cashiers (+
// Admin), NOT the cashier — a deliberate narrowing from the original
// Discovery's carried-forward RBAC, per this turn's explicit business
// clarification, not silently invented.
const ZONE_SCOPED_ROLES = ['gudoomiye', 'zone_accountant'];
const VIEW_ROLES = ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'];
const CREATE_ROLES = ['admin', 'head_of_cashiers'];
const APPROVE_ROLES = ['admin', 'gudoomiye']; // frozen, unchanged from Discovery §12
const VOID_ROLES = ['admin'];
// Resolving a cashier shortage is a management action, same authority
// tier as creating the cashout itself — not an approval-tier action.
const RESOLVE_SHORTAGE_ROLES = ['admin', 'head_of_cashiers'];
// Cashout V2 deposit step: Head of Cashiers records where approved cash
// went; only an admin verifies it (and never their own deposit).
const DEPOSIT_RECORD_ROLES = ['admin', 'head_of_cashiers'];
const DEPOSIT_ACCOUNT_TYPES = ['safe', 'bank', 'mobile'];
const DEPOSIT_STATUSES = ['not_required', 'not_deposited', 'partial', 'deposited', 'verified', 'variance', 'not_applicable'];
// Collector money chain, phase 2 — cashout LEVEL 1 (collector -> cashier
// handover). A cashier (Cashier / Group leader) creates it for an active
// collector of his scope (lib/cashierScope.js); the collector acknowledges
// it in the collector app (routes/collectionSync.js). A cashier only ever
// sees the level-1 cashouts he RECEIVED (receiver_user_id = him), and can
// never approve / reject / void anything. Every other role keeps exactly
// its level-2 authority; gudoomiye / admin also resolve level-1 disputes.
const CASHIER = 'cashier';
const VIEW_ROLES_WITH_CASHIER = [...VIEW_ROLES, CASHIER];
const LEVEL1_CREATE_ROLES = ['admin', CASHIER];
const ACK_OVERRIDE_MIN = 10;
// A cashier never sees the tolerance / admin-threshold numbers (he and a
// collector could otherwise agree amounts just inside them): only pass/fail
// style hints (variance_status, needs_admin) remain. `hidden` tells the form.
const HIDDEN_CONTROLS = Object.freeze({ hidden: true });
function hideControls(row) {
  if (!row) return row;
  const { tolerance_usd: _t, admin_threshold_usd: _a, control_shortage_usd: _c, ...rest } = row;
  if (rest.breakdown && rest.breakdown.control) {
    const { control: _ctl, ...b } = rest.breakdown;
    rest.breakdown = b;
  }
  return rest;
}
const isCashier = (user) => String((user && user.role) || '').toLowerCase() === CASHIER;
// A cashier's view of one cashout: only a level-1 handover he received.
// Phase 3: also a dual-control level-2 cashout he is the SUBJECT of (the cash
// he hands to Finance) — never anyone else's.
const cashierMaySee = (user, cashout) => (Number(cashout.level) === 1 && Number(cashout.receiver_user_id) === Number(user.id))
  || (Number(cashout.level) === 2 && cashout.dual_control === true && Number(cashout.cashier_id) === Number(user.id));
// A cashier never sees deposit data (where finance put the money).
function stripDeposit(row) {
  if (!row) return row;
  const { deposits: _d, deposit_status: _s, deposit_required: _r, deposited: _p, deposit_exempt: _e, ...rest } = row;
  return rest;
}
// Finance-internal data a cashier must never read on his own level-2
// cashout: the second confirmation / override details, escalation and
// variance hints, and every free-text reason except his own dispute.
const L2_CASHIER_HIDDEN = ['second_confirm_note', 'dual_override_reason', 'dual_override_by', 'dual_override_by_name', 'dual_override_by_username',
  'ack_override_reason', 'ack_override_by', 'ack_override_by_name', 'ack_override_by_username', 'second_confirmer_name', 'second_confirmer_username',
  'needs_admin', 'variance_status', 'pending_reason', 'shortage_reason', 'rejection_reason', 'voided_reason', 'notes', 'shortage_record', 'debt'];
// Attachment types that stay finance-internal (the cashier may still see
// the documents about his own hand-over: signed form, receipts, evidence).
const CASHIER_TIMELINE_ACTIONS = ['cashout.create', 'cashout.acknowledged', 'cashout.disputed', 'cashout.dispute_withdrawn', 'cashout.second_confirmed',
  'cashout.completed_dual_control', 'cashout.approve', 'cashout.reject', 'cashout.void'];
const CASHIER_HIDDEN_DOC_TYPES = ['merchant_statement', 'deposit_slip', 'approval_document', 'other'];
function stripLevel2Internal(row) {
  const out = { ...row };
  for (const k of L2_CASHIER_HIDDEN) delete out[k];
  if (Array.isArray(out.attachments)) out.attachments = out.attachments.filter((a) => !CASHIER_HIDDEN_DOC_TYPES.includes(a.document_type));
  if (Array.isArray(out.timeline)) {
    // Whitelist: only the milestones of his own hand-over. Deposit, statement,
    // override and attachment rows are finance-internal. Own dispute text is
    // the only note a cashier keeps.
    out.timeline = out.timeline
      .filter((t) => t.entity_type === 'cashout' && CASHIER_TIMELINE_ACTIONS.includes(t.action))
      .map((t) => (t.action === 'cashout.disputed' ? t : { ...t, note: null }));
  }
  delete out.statement_required; delete out.statement_count;
  return out;
}
const forCashier = (row) => (row && Number(row.level) === 2 ? stripLevel2Internal(stripDeposit(hideControls(row))) : hideControls(row));
// A cashout may not cover time that has not happened yet (V2 body only —
// the legacy body keeps its original rules). One minute of clock skew.
const FUTURE_SKEW_MS = 60 * 1000;

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads', 'cashouts');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB — signed slips/photos, not a general DMS
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME.includes(file.mimetype)),
});
const DOCUMENT_TYPES = ['signed_cashout_form', 'deposit_slip', 'cash_handover_evidence', 'receipt', 'shortage_explanation', 'approval_document', 'other', 'merchant_statement'];
const kindOf = (documentType) => (documentType === 'merchant_statement' ? 'statement' : documentType === 'signed_cashout_form' ? 'signed' : 'other');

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

// One read-access rule for a single cashout (detail, document, transactions,
// attachments): a cashier only his own received level-1 handovers; every
// other viewing role its zone (fail closed). False = answer 404.
async function canViewCashout(user, cashout) {
  if (isCashier(user)) return cashierMaySee(user, cashout);
  const myZoneId = await resolveUserZoneId(user);
  return myZoneId === null || cashout.zone_id === myZoneId;
}

async function generateCashoutNumber(client) {
  const seq = await client.query(`SELECT nextval('cashout_number_seq') AS n`);
  const n = Number(seq.rows[0].n);
  return `CO-${String(n).padStart(6, '0')}`;
}

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s));

// Deposits of the given cashouts (with account + people names), grouped by cashout id.
async function loadDeposits(cashoutIds, client = pool) {
  const byId = new Map();
  if (!cashoutIds.length) return byId;
  const r = await client.query(
    `SELECT d.*, a.name AS account_name, a.type AS account_type,
            dep.full_name AS deposited_by_name, dep.username AS deposited_by_username,
            ver.full_name AS verified_by_name, ver.username AS verified_by_username
     FROM cashout_deposits d
     JOIN cashout_deposit_accounts a ON a.id = d.deposit_account_id
     LEFT JOIN v2_users dep ON dep.id = d.deposited_by
     LEFT JOIN v2_users ver ON ver.id = d.verified_by
     WHERE d.cashout_id = ANY($1::int[])
     ORDER BY d.deposited_at ASC, d.id ASC`,
    [cashoutIds]
  );
  for (const row of r.rows) {
    if (!byId.has(row.cashout_id)) byId.set(row.cashout_id, []);
    byId.get(row.cashout_id).push(row);
  }
  return byId;
}

// Exchange rate in force when each legacy cashout (no counted breakdown,
// legacy slsh_amount present) was created — values its SLSH cash to deposit.
async function loadLegacyRates(cashouts, client = pool) {
  const ids = cashouts.filter((c) => !(c.breakdown && c.breakdown.mode === 'counted') && Number(c.slsh_amount) > 0.004).map((c) => c.id);
  const out = new Map();
  if (!ids.length) return out;
  const r = await client.query(
    `SELECT co.id, (SELECT er.rate FROM exchange_rates er WHERE er.effective_from <= co.created_at ORDER BY er.effective_from DESC LIMIT 1) AS rate
     FROM cashouts co WHERE co.id = ANY($1::int[])`, [ids]);
  for (const row of r.rows) if (row.rate !== null) out.set(row.id, Number(row.rate));
  return out;
}

// Derived deposit fields. Only an APPROVED cashout has a deposit status.
function depositInfo(cashout, deposits = [], legacyRate = null) {
  if (Number(cashout.level) === 1) {
    return { deposit_status: 'not_applicable', deposit_required: { USD: 0, SLSH: 0 }, deposited: { USD: 0, SLSH: 0 } };
  }
  const required = requiredDeposit(cashout, legacyRate);
  const deposited = { USD: 0, SLSH: 0 };
  for (const d of deposits) if (!d.voided_at) deposited[d.currency] += Number(d.amount);
  return {
    deposit_status: cashout.status === 'approved' ? computeDepositStatus(required, deposits) : null,
    deposit_required: required,
    deposited: { USD: Number(deposited.USD.toFixed(2)), SLSH: Number(deposited.SLSH.toFixed(2)) },
  };
}

// Who did what, when — from the audit log for this cashout and its
// attachments / shortage / deposits. Action + actor + time only (never the
// before/after payloads, which can carry storage internals).
async function loadTimeline(cashoutId, client = pool) {
  const r = await client.query(
    `SELECT a.id, a.action, a.actor_username, a.created_at, a.entity_type, a.entity_id,
            a.after_data->>'reason' AS reason, a.after_data->>'rejection_reason' AS rejection_reason,
            a.after_data->>'voided_reason' AS voided_reason, a.after_data->>'document_type' AS document_type
     FROM v2_audit_log a
     WHERE (a.entity_type = 'cashout' AND a.entity_id = $1)
        OR (a.entity_type = 'cashout_attachment' AND a.entity_id IN (SELECT id FROM cashout_attachments WHERE cashout_id = $1))
        OR (a.entity_type = 'cashout_shortage' AND a.entity_id IN (SELECT id FROM cashout_shortages WHERE cashout_id = $1))
        OR (a.entity_type = 'cashout_deposit' AND a.entity_id IN (SELECT id FROM cashout_deposits WHERE cashout_id = $1))
     ORDER BY a.created_at ASC, a.id ASC`,
    [cashoutId]
  );
  return r.rows.map((x) => ({
    id: x.id, action: x.action, actor: x.actor_username, at: x.created_at, entity_type: x.entity_type,
    note: x.action === 'cashout.reject' ? x.rejection_reason : x.action === 'cashout.void' ? x.voided_reason : (x.document_type || x.reason || null),
  }));
}

const CASHOUT_DETAIL_SQL = `
  SELECT cashouts.*, zones.name AS zone_name,
         cashier.full_name AS cashier_name, cashier.username AS cashier_username,
         hoc.full_name AS head_of_cashiers_name, hoc.username AS head_of_cashiers_username,
         preparer.full_name AS created_by_name, preparer.username AS created_by_username,
         approver.full_name AS approved_by_name, approver.username AS approved_by_username,
         receiver.full_name AS receiver_name, receiver.username AS receiver_username,
         acker.full_name AS acknowledged_by_name, acker.username AS acknowledged_by_username,
         overrider.full_name AS ack_override_by_name, overrider.username AS ack_override_by_username,
         cashier.role AS subject_role,
         second.full_name AS second_confirmer_name, second.username AS second_confirmer_username,
         dual_by.full_name AS dual_override_by_name, dual_by.username AS dual_override_by_username,
         (SELECT s.cashout_number FROM cashouts s WHERE s.id = cashouts.settled_in_cashout_id) AS settled_in_number
  FROM cashouts
  LEFT JOIN zones ON cashouts.zone_id = zones.id
  LEFT JOIN v2_users cashier ON cashier.id = cashouts.cashier_id
  LEFT JOIN v2_users hoc ON hoc.id = cashouts.head_of_cashiers_id
  LEFT JOIN v2_users preparer ON preparer.id = cashouts.created_by
  LEFT JOIN v2_users approver ON approver.id = cashouts.approved_by
  LEFT JOIN v2_users receiver ON receiver.id = cashouts.receiver_user_id
  LEFT JOIN v2_users acker ON acker.id = cashouts.acknowledged_by
  LEFT JOIN v2_users overrider ON overrider.id = cashouts.ack_override_by
  LEFT JOIN v2_users second ON second.id = cashouts.second_confirmer_id
  LEFT JOIN v2_users dual_by ON dual_by.id = cashouts.dual_override_by
  WHERE cashouts.id = $1`;

// ---------- List / Detail ----------

router.get('/', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), async (req, res) => {
  try {
    const myZoneId = await resolveUserZoneId(req.user);
    const where = [];
    const params = [];
    if (myZoneId !== null) { params.push(myZoneId); where.push(`cashouts.zone_id = $${params.length}`); }
    // A cashier lists only the level-1 handovers he received.
    if (isCashier(req.user)) {
      params.push(req.user.id);
      where.push(`((cashouts.level = 1 AND cashouts.receiver_user_id = $${params.length}) OR (cashouts.level = 2 AND cashouts.dual_control AND cashouts.cashier_id = $${params.length}))`);
    }
    // level=1|2|all (default all). ack_status filter (level-1 chips).
    if (req.query.level !== undefined && req.query.level !== 'all') {
      if (!['1', '2'].includes(String(req.query.level))) return res.status(400).json({ error: { message: 'level must be 1, 2 or all.', code: 'VALIDATION' } });
      params.push(Number(req.query.level)); where.push(`cashouts.level = $${params.length}`);
    }
    if (req.query.ack_status) {
      if (!['pending', 'acknowledged', 'disputed', 'not_required'].includes(String(req.query.ack_status))) return res.status(400).json({ error: { message: 'ack_status must be pending, acknowledged, disputed or not_required.', code: 'VALIDATION' } });
      params.push(String(req.query.ack_status)); where.push(`cashouts.ack_status = $${params.length}`);
    }
    // Phase 3: dual-control level 2 still waiting for the second finance officer.
    if (req.query.second_confirm !== undefined) {
      if (req.query.second_confirm !== 'pending') return res.status(400).json({ error: { message: 'second_confirm must be pending.', code: 'VALIDATION' } });
      where.push(`cashouts.dual_control AND cashouts.status = 'pending' AND cashouts.second_confirmer_id IS NULL AND cashouts.ack_status <> 'disputed'`);
    }
    if (req.query.status) { params.push(String(req.query.status)); where.push(`cashouts.status = $${params.length}`); }
    // V2 filters (all optional, additive): district, cashier, period range,
    // needs-admin, deposit status (derived, applied after the query).
    if (req.query.zone_id) {
      const z = parseStrictId(String(req.query.zone_id));
      if (z === null) return res.status(400).json({ error: { message: 'zone_id must be a numeric id.', code: 'VALIDATION' } });
      params.push(z); where.push(`cashouts.zone_id = $${params.length}`);
    }
    if (req.query.cashier_id) {
      const c = parseStrictId(String(req.query.cashier_id));
      if (c === null) return res.status(400).json({ error: { message: 'cashier_id must be a numeric id.', code: 'VALIDATION' } });
      params.push(c); where.push(`cashouts.cashier_id = $${params.length}`);
    }
    if (req.query.date_from) {
      if (!isDate(req.query.date_from)) return res.status(400).json({ error: { message: 'date_from must be YYYY-MM-DD.', code: 'VALIDATION' } });
      params.push(req.query.date_from); where.push(`cashouts.period_end > $${params.length}::date`);
    }
    if (req.query.date_to) {
      if (!isDate(req.query.date_to)) return res.status(400).json({ error: { message: 'date_to must be YYYY-MM-DD.', code: 'VALIDATION' } });
      params.push(req.query.date_to); where.push(`cashouts.period_start < ($${params.length}::date + 1)`);
    }
    if (req.query.needs_admin === '1') where.push('cashouts.needs_admin = TRUE');
    if (req.query.has_shortage === '1') where.push(`cashouts.shortage > 0 AND cashouts.status IN ('pending', 'approved')`);
    const depositFilter = req.query.deposit_status || null;
    if (depositFilter && !DEPOSIT_STATUSES.includes(depositFilter)) {
      return res.status(400).json({ error: { message: `deposit_status must be one of: ${DEPOSIT_STATUSES.join(', ')}.`, code: 'VALIDATION' } });
    }
    // P1 Functional Gaps — q search (2-char minimum, same ILIKE pattern as
    // every other module): cashout number, and (V2) the cashier's name.
    if (req.query.q) {
      const q = req.query.q.trim();
      if (q.length >= 2) {
        params.push(`%${q}%`);
        where.push(`(cashouts.cashout_number ILIKE $${params.length} OR cashier.full_name ILIKE $${params.length} OR cashier.username ILIKE $${params.length})`);
      }
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const result = await pool.query(
      `SELECT cashouts.*, zones.name AS zone_name, cashier.full_name AS cashier_name, cashier.username AS cashier_username,
        receiver.full_name AS receiver_name, receiver.username AS receiver_username,
        second.full_name AS second_confirmer_name,
        (SELECT s.cashout_number FROM cashouts s WHERE s.id = cashouts.settled_in_cashout_id) AS settled_in_number,
        (SELECT COUNT(*) FROM cashout_attachments ca WHERE ca.cashout_id = cashouts.id AND ca.voided_at IS NULL AND ca.document_type = 'signed_cashout_form') > 0 AS has_signed_document
       FROM cashouts LEFT JOIN zones ON cashouts.zone_id = zones.id
       LEFT JOIN v2_users cashier ON cashier.id = cashouts.cashier_id
       LEFT JOIN v2_users receiver ON receiver.id = cashouts.receiver_user_id
       LEFT JOIN v2_users second ON second.id = cashouts.second_confirmer_id
       ${whereSql} ORDER BY cashouts.created_at DESC`,
      params
    );
    const approved = result.rows.filter((r) => r.status === 'approved');
    const deposits = await loadDeposits(approved.map((r) => r.id));
    const rates = await loadLegacyRates(approved);
    let rows = result.rows.map(({ covered_payment_ids: ids, covered_unapplied_ids: uids, assignment_snapshot: _snap, ...r }) => ({
      ...r, covered_payment_count: ids ? ids.length : null, covered_unapplied_count: uids ? uids.length : 0, ...depositInfo(r, deposits.get(r.id) || [], rates.get(r.id)),
    }));
    if (depositFilter) rows = rows.filter((r) => r.deposit_status === depositFilter);
    if (isCashier(req.user)) rows = rows.map(forCashier);
    res.json({ data: rows });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to list cashouts.', code: 'INTERNAL' } });
  }
});

// GET /meta — what the New Cashout form needs: the denominations (single
// source: lib/cashoutCalculations.js), the current tolerance/threshold and
// the active deposit accounts. Registered BEFORE '/:id'.
router.get('/meta', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), async (req, res) => {
  try {
    const controls = await getCashoutControls();
    const accounts = await pool.query(`SELECT id, name, type, account_ref FROM cashout_deposit_accounts WHERE active = TRUE ORDER BY name`);
    const since = await require('../lib/cashoutCalculations').getCashoutV2Since();
    const cashierView = isCashier(req.user);
    res.json({ data: { denominations: DENOMINATIONS, currencies: CURRENCIES, controls: cashierView ? HIDDEN_CONTROLS : controls, deposit_accounts: cashierView ? [] : accounts.rows, cashout_v2_since: since } });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load cashout settings.', code: 'INTERNAL' } });
  }
});

// GET /summary — list-page cards: received this month per currency (live
// cashouts created this month), pending / needs-admin / with-shortage
// counts, and approved cashouts whose cash is not fully deposited.
router.get('/summary', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), async (req, res) => {
  try {
    if (isCashier(req.user)) return res.json({ data: await myCollectors.cashierHandoverSummary(req.user.id) });
    const myZoneId = await resolveUserZoneId(req.user);
    // Level-2 figures exactly as before (level-1 handovers are reported in
    // their own block, never mixed into the cashier-cashout cards).
    const zoneSql = myZoneId !== null ? 'AND zone_id = $1 AND level = 2' : 'AND level = 2';
    const l1Sql = myZoneId !== null ? 'AND zone_id = $1' : '';
    const params = myZoneId !== null ? [myZoneId] : [];
    const counts = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
              COUNT(*) FILTER (WHERE status = 'pending' AND needs_admin)::int AS needs_admin,
              COUNT(*) FILTER (WHERE status IN ('pending', 'approved') AND shortage > 0)::int AS with_shortage
       FROM cashouts WHERE TRUE ${zoneSql}`, params);
    const level1 = (await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'pending')::int AS awaiting_ack,
              COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'disputed')::int AS disputed,
              COUNT(*) FILTER (WHERE status = 'pending' AND ack_status = 'acknowledged')::int AS awaiting_approval
       FROM cashouts WHERE level = 1 ${l1Sql}`, params)).rows[0];
    // "This month" in the company's timezone.
    const tz = await getTimezone();
    const tzParam = `$${params.length + 1}`;
    const month = await pool.query(
      `SELECT breakdown, actual_amount FROM cashouts
       WHERE status IN ('pending', 'approved')
         AND created_at >= (date_trunc('month', NOW() AT TIME ZONE ${tzParam}) AT TIME ZONE ${tzParam}) ${zoneSql}`, [...params, tz]);
    const received = { USD: 0, SLSH: 0 };
    for (const r of month.rows) {
      const b = r.breakdown;
      if (b && b.mode === 'counted' && b.totals) { received.USD += Number(b.totals.USD.actual || 0); received.SLSH += Number(b.totals.SLSH.actual || 0); }
      else received.USD += Number(r.actual_amount || 0);
    }
    const approved = await pool.query(
      `SELECT id, status, breakdown, cash_amount, slsh_amount, deposit_exempt FROM cashouts WHERE status = 'approved' ${zoneSql}`, params);
    const deposits = await loadDeposits(approved.rows.map((r) => r.id));
    const rates = await loadLegacyRates(approved.rows);
    let notDeposited = 0;
    let unverified = 0;
    for (const r of approved.rows) {
      const ds = deposits.get(r.id) || [];
      const st = depositInfo(r, ds, rates.get(r.id)).deposit_status;
      if (st === 'not_deposited' || st === 'partial' || st === 'variance') notDeposited += 1;
      unverified += ds.filter((d) => !d.voided_at && !d.verified_at).length;
    }
    res.json({ data: {
      ...counts.rows[0], not_deposited: notDeposited, unverified_deposits: unverified,
      received_this_month: { USD: Number(received.USD.toFixed(2)), SLSH: Number(received.SLSH.toFixed(2)) },
      level1,
      level2: await cashout2.level2Summary(myZoneId),
    } });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load cashout summary.', code: 'INTERNAL' } });
  }
});

// GET /uncovered — "Not yet cashed out" panel (see listUncoveredPayments).
// Head of Cashiers / admin see every cashier; gudoomiye / zone accountant
// only cashiers of their own district (none when they have no district).
router.get('/uncovered', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    const zs = await resolveZoneScope(req.user, { scopedRoles: ZONE_SCOPED_ROLES });
    if (zs.mode === 'none') return res.json({ data: [] });
    const rows = await listUncoveredPayments({ zoneName: zs.mode === 'zone' ? req.user.zone : null });
    res.json({ data: rows });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load uncovered payments.', code: 'INTERNAL' } });
  }
});

// GET /collectors-holding — "Collectors holding cash" (collector money
// chain, phase 1): read-only, per collector, the field money not yet covered
// by any live cashout (lib/cashoutCalculations listCollectorHoldings).
// Scope, fail closed (lib/zoneScope):
//   admin / head_of_cashiers — every collector;
//   gudoomiye / zone_accountant — payments on customers of their district;
//   cashier — payments on customers of their district whose Sub Zone they
//     hold (routes.cashier_user_id) or whose Group they lead.
// A scoped role without a resolvable district sees an empty list.
const HOLDINGS_ROLES = ['admin', 'head_of_cashiers', 'gudoomiye', 'zone_accountant', 'cashier'];
router.get('/collectors-holding', authenticateToken, requireRole(...HOLDINGS_ROLES), async (req, res) => {
  try {
    const empty = { USD: 0, SLSH: 0 };
    const scope = await collectorMoneyScope(req.user);
    if (!scope) return res.json({ data: [], meta: { totals: empty, unapplied: empty, electronic_unconfirmed: empty, collectors: 0 } });
    const rows = await listCollectorHoldings(scope);
    const sum = (pick) => {
      const t = rows.reduce((a, r) => ({ USD: a.USD + pick(r).USD, SLSH: a.SLSH + pick(r).SLSH }), { USD: 0, SLSH: 0 });
      return { USD: Number(t.USD.toFixed(2)), SLSH: Number(t.SLSH.toFixed(2)) };
    };
    res.json({ data: rows, meta: {
      totals: sum((r) => r.amounts), unapplied: sum((r) => r.unapplied.amounts), electronic_unconfirmed: sum((r) => r.electronic_unconfirmed), collectors: rows.length,
    } });
  } catch (err) {
    console.error('collectors-holding failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to load collector holdings.', code: 'INTERNAL' } });
  }
});

// Shared scope of the collector-money lists for the caller (fail closed):
// null = sees nothing; else { zoneId } (district) or { collectorUserIds }
// (phase 2: a cashier sees exactly the collectors of his scope —
// lib/cashierScope.js — and every field-money row of theirs).
async function collectorMoneyScope(user) {
  const access = await resolveCollectorAccess(user);
  if (access.mode === 'none') return null;
  if (access.mode === 'collectors') return { collectorUserIds: access.collectorUserIds };
  return { zoneId: access.mode === 'zone' ? access.zoneId : null };
}

// GET /collector-unapplied?status=open|resolved|all — offline field
// collections the server could not apply (lib/collectorMoney storeUnapplied):
// money a collector still holds. Same roles and scope as "Collectors holding
// cash". Newest first, capped.
router.get('/collector-unapplied', authenticateToken, requireRole(...HOLDINGS_ROLES), async (req, res) => {
  const status = req.query.status || 'open';
  if (!['open', 'resolved', 'all'].includes(status)) return res.status(400).json({ error: { message: 'status must be open, resolved or all.', code: 'VALIDATION' } });
  try {
    const scope = await collectorMoneyScope(req.user);
    if (!scope) return res.json({ data: [] });
    const params = [];
    const where = [];
    if (status !== 'all') { params.push(status); where.push(`f.status = $${params.length}`); }
    const sc = unappliedScopeSql(params, scope);
    if (sc) where.push(sc);
    const r = await pool.query(
      `SELECT f.id, f.collector_user_id, COALESCE(cu.full_name, cu.username) AS collector_name, f.customer_id,
              COALESCE(fc.business_name, fc.name) AS customer_name, fc.customer_number, f.invoice_id, f.debt_id,
              f.amount, f.currency, f.method, f.reference_code, f.captured_at, f.reject_code, f.status,
              f.resolution_note, f.resolved_at, COALESCE(ru.full_name, ru.username) AS resolved_by_name, f.created_at,
              ${UNAPPLIED_COVERED_SQL('f')} AS in_handover
       FROM field_collections_unapplied f
       LEFT JOIN customers fc ON fc.id = f.customer_id
       LEFT JOIN v2_users cu ON cu.id = f.collector_user_id
       LEFT JOIN v2_users ru ON ru.id = f.resolved_by
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY f.created_at DESC, f.id DESC LIMIT 500`, params);
    res.json({ data: r.rows.map((x) => ({ ...x, amount: Number(x.amount) })) });
  } catch (err) {
    console.error('collector-unapplied list failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to load unapplied field collections.', code: 'INTERNAL' } });
  }
});

// PUT /collector-unapplied/:id/resolve { note } — admin, or the gudoomiye of
// the item's district (customer-based scope, fail closed). A CASHIER cannot
// resolve: he is the person who receives that money, so closing an item
// would let one person both hold and clear it (maker-checker). He sees the
// open items and receives their cash through a level-1 handover instead
// ('received' lines at create). The collector and the district gudoomiye
// are notified of every resolution. A note is required ("applied
// manually to invoice INV-…", "returned to the customer", ...). One-shot,
// row-locked, audited. Resolving records nothing financial by itself: any
// manual application is a separate, normal Billing payment.
const RESOLVE_UNAPPLIED_ROLES = ['admin', 'gudoomiye'];
router.put('/collector-unapplied/:id/resolve', authenticateToken, requireRole(...RESOLVE_UNAPPLIED_ROLES), async (req, res) => {
  const id = parseStrictId(String(req.params.id));
  if (id === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (note.length < 5 || note.length > 500) return res.status(400).json({ error: { message: 'A note of 5-500 characters is required (what was done with this money).', code: 'VALIDATION' } });
  const client = await pool.connect();
  try {
    const scope = await collectorMoneyScope(req.user);
    await client.query('BEGIN');
    const params = [id];
    const where = ['f.id = $1'];
    if (scope) { const sc = unappliedScopeSql(params, scope); if (sc) where.push(sc); }
    const row = scope ? (await client.query(
      `SELECT f.* FROM field_collections_unapplied f LEFT JOIN customers fc ON fc.id = f.customer_id WHERE ${where.join(' AND ')} FOR UPDATE OF f`, params)).rows[0] : null;
    if (!row) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Not found.', code: 'NOT_FOUND' } }); }
    if (row.status !== 'open') { await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'This item is already resolved.', code: 'CONFLICT' } }); }
    // Phase 2: cash the cashier already received on a live handover is not
    // "unresolved" any more — resolving it would hide it from that handover.
    const taken = await client.query(`SELECT 1 FROM cashouts uco WHERE uco.status IN ('pending', 'approved') AND uco.covered_unapplied_ids @> ARRAY[$1::int] LIMIT 1`, [id]);
    if (taken.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'This item was received on a collector handover — it cannot be resolved separately.', code: 'IN_HANDOVER' } }); }
    const upd = (await client.query(
      `UPDATE field_collections_unapplied SET status = 'resolved', resolved_by = $2, resolved_at = NOW(), resolution_note = $3 WHERE id = $1 RETURNING *`,
      [id, req.user.id, note])).rows[0];
    const zr = (await client.query(
      `SELECT COALESCE(fc.zone_id, (SELECT e.zone_id FROM employees e WHERE e.user_id = f.collector_user_id ORDER BY e.id LIMIT 1)) AS zone_id
       FROM field_collections_unapplied f LEFT JOIN customers fc ON fc.id = f.customer_id WHERE f.id = $1`, [id])).rows[0];
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'collector.unapplied_resolved', entityType: 'field_collection_unapplied', entityId: id, before: row, after: upd })
      .catch((e) => console.error('unapplied resolve audit failed:', e && e.message));
    const who = new Set([row.collector_user_id, ...(zr && zr.zone_id ? await require('../lib/handover').districtApprovers(zr.zone_id) : [])]);
    who.delete(req.user.id);
    for (const recipientId of who) {
      try {
        await createStaffNotification({
          recipientId, eventType: 'collector.unapplied_resolved', entityType: 'field_collection_unapplied', entityId: id,
          title: bilingual(`Lacagta berrinka aan la dhejin #${id}: ${req.user.username} ayaa xalliyay`, `Unapplied field collection #${id} resolved by ${req.user.username}`),
          body: bilingual(`Qoraal: ${note.slice(0, 200)}`, `Note: ${note.slice(0, 200)}`),
        });
      } catch (e) {
        logNotificationFailure('collector.unapplied_resolved', e);
      }
    }
    res.json({ data: { ...upd, amount: Number(upd.amount) } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('collector-unapplied resolve failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to resolve the item.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

// ---------- Deposit accounts (admin-managed) ----------

router.get('/deposit-accounts', authenticateToken, requireRole(...VIEW_ROLES), async (req, res) => {
  try {
    const all = req.query.all === '1' && req.user.role === 'admin';
    const r = await pool.query(`SELECT * FROM cashout_deposit_accounts ${all ? '' : 'WHERE active = TRUE'} ORDER BY active DESC, name`);
    res.json({ data: r.rows });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to list deposit accounts.', code: 'INTERNAL' } });
  }
});

function validateDepositAccount(body, partial) {
  const out = {};
  if (body.name !== undefined || !partial) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 100) return { error: 'name is required (up to 100 characters).' };
    out.name = name;
  }
  if (body.type !== undefined || !partial) {
    if (!DEPOSIT_ACCOUNT_TYPES.includes(body.type)) return { error: `type must be one of: ${DEPOSIT_ACCOUNT_TYPES.join(', ')}.` };
    out.type = body.type;
  }
  if (body.account_ref !== undefined) {
    if (body.account_ref !== null && (typeof body.account_ref !== 'string' || body.account_ref.trim().length > 100)) return { error: 'account_ref must be up to 100 characters.' };
    out.account_ref = body.account_ref ? body.account_ref.trim() || null : null;
  }
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') return { error: 'active must be true or false.' };
    out.active = body.active;
  }
  return { data: out };
}

router.post('/deposit-accounts', authenticateToken, requireRole('admin'), async (req, res) => {
  const v = validateDepositAccount(req.body || {}, false);
  if (v.error) return res.status(400).json({ error: { message: v.error, code: 'VALIDATION' } });
  try {
    const r = await pool.query(
      `INSERT INTO cashout_deposit_accounts (name, type, account_ref, active, created_by) VALUES ($1, $2, $3, COALESCE($4, TRUE), $5) RETURNING *`,
      [v.data.name, v.data.type, v.data.account_ref ?? null, v.data.active ?? null, req.user.id]
    );
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout_deposit_account.create', entityType: 'cashout_deposit_account', entityId: r.rows[0].id, before: null, after: r.rows[0] });
    res.status(201).json({ data: r.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: { message: 'A deposit account with this name already exists.', code: 'CONFLICT' } });
    res.status(500).json({ error: { message: 'Failed to create deposit account.', code: 'INTERNAL' } });
  }
});

router.put('/deposit-accounts/:accountId', authenticateToken, requireRole('admin'), async (req, res) => {
  const id = parseStrictId(req.params.accountId);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid deposit account id.', code: 'VALIDATION' } });
  const v = validateDepositAccount(req.body || {}, true);
  if (v.error) return res.status(400).json({ error: { message: v.error, code: 'VALIDATION' } });
  const fields = Object.keys(v.data);
  if (!fields.length) return res.status(400).json({ error: { message: 'No valid fields provided to update.', code: 'VALIDATION' } });
  try {
    const before = await pool.query('SELECT * FROM cashout_deposit_accounts WHERE id = $1', [id]);
    if (!before.rows.length) return res.status(404).json({ error: { message: 'Deposit account not found.', code: 'NOT_FOUND' } });
    const sets = fields.map((f, i) => `${f} = $${i + 2}`).join(', ');
    const r = await pool.query(`UPDATE cashout_deposit_accounts SET ${sets}, updated_at = NOW() WHERE id = $1 RETURNING *`, [id, ...fields.map((f) => v.data[f])]);
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout_deposit_account.update', entityType: 'cashout_deposit_account', entityId: id, before: before.rows[0], after: r.rows[0] });
    res.json({ data: r.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: { message: 'A deposit account with this name already exists.', code: 'CONFLICT' } });
    res.status(500).json({ error: { message: 'Failed to update deposit account.', code: 'INTERNAL' } });
  }
});

// GET /cashiers — user-reported gap (Phase 10 Billing audit): the New
// Cashout form's 'Cashier' field was a raw numeric user-id text input —
// Head of Cashiers had to already know a cashier's internal database id
// by heart, the exact same class of bug already fixed once this session
// for Employees' "Linked user account ID" field. GET /v2/users (the
// obvious source) is admin-only, and employees.js's VIEW_ROLES doesn't
// include head_of_cashiers either — so this is a small, narrowly-scoped
// new endpoint rather than widening either of those admin-facing
// surfaces: id/username/full_name/zone only, role='cashier' only,
// same CREATE_ROLES as the cashout form itself. Registered BEFORE
// '/:id' for the same reason as reconciliation-preview below.
router.get('/cashiers', authenticateToken, requireRole(...CREATE_ROLES), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, username, full_name, zone FROM v2_users WHERE role = 'cashier' AND is_active = TRUE ORDER BY full_name, username`
    );
    res.json({ data: result.rows });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to list cashiers.', code: 'INTERNAL' } });
  }
});

// Read-only helper for the Cashout Form's own reconciliation preview
// (Head of Cashiers picks a cashier + period, sees server-computed expected
// amount before submitting) — same computation the create route itself
// uses, never a second independently-derived copy. Registered BEFORE
// '/:id' — Express matches routes in declaration order, and ':id' would
// otherwise swallow this literal path.
// GET /assignment-preview — the cashier's assignment panel: his Sub Zones
// and what was "sent" to him (open invoices of those customers) vs what he
// and other channels collected in the period. INFORMATION ONLY — never part
// of the expected/actual/shortage figures. Same roles as the preview.
router.get('/assignment-preview', authenticateToken, requireRole(...CREATE_ROLES, CASHIER), async (req, res) => {
  const cashierId = parseStrictId(String(req.query.cashier_id || ''));
  if (cashierId === null) return res.status(400).json({ error: { message: 'cashier_id is required.', code: 'VALIDATION' } });
  const periodStart = new Date(req.query.period_start);
  const periodEnd = new Date(req.query.period_end);
  if (isNaN(periodStart) || isNaN(periodEnd) || periodStart >= periodEnd) {
    return res.status(400).json({ error: { message: 'A valid period_start before period_end is required.', code: 'VALIDATION' } });
  }
  try {
    const sub = await resolvePreviewSubject(req);
    if (sub.error) return res.status(sub.status).json({ error: sub.error });
    res.json({ data: await computeAssignment(cashierId, periodStart, periodEnd, pool, { subject: sub.level === 1 ? 'collector' : 'cashier' }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to compute the assignment panel.', code: 'INTERNAL' } });
  }
});

// Level of a preview request and, for level 1, the subject check: a cashier
// previews only a collector of his scope (level forced to 1); an admin may
// name the receiving cashier (receiver_user_id) to check against that scope,
// else any collector. head_of_cashiers keeps level 2 only.
async function resolvePreviewSubject(req) {
  const level = isCashier(req.user) ? 1 : (String(req.query.level || '2') === '1' ? 1 : 2);
  if (level === 2) return { level };
  const role = String(req.user.role || '').toLowerCase();
  if (!LEVEL1_CREATE_ROLES.includes(role)) return { status: 403, error: { message: 'You do not have permission to perform this action.', code: 'FORBIDDEN' } };
  const subjectId = parseStrictId(String(req.query.cashier_id || ''));
  let receiver = null;
  if (isCashier(req.user)) receiver = req.user;
  else if (req.query.receiver_user_id) {
    const rid = parseStrictId(String(req.query.receiver_user_id));
    const ctx = rid === null ? null : await resolveAccessContext(rid);
    if (!ctx || String(ctx.role).toLowerCase() !== CASHIER) return { status: 400, error: { message: 'receiver_user_id must be a cashier.', code: 'INVALID_RECEIVER' } };
    receiver = { id: ctx.userId, role: ctx.role, zone: ctx.zoneName };
  }
  // Scope first: a cashier learns nothing about a user outside his scope
  // (not even whether that user is a collector).
  if (receiver) {
    const scope = await resolveCashierScope(receiver);
    if (!scope.collectorUserIds.includes(subjectId)) return { status: 403, error: { message: 'This collector is not in the cashier\'s scope.', code: 'OUT_OF_SCOPE' } };
  }
  const subj = (await pool.query('SELECT id, role FROM v2_users WHERE id = $1', [subjectId])).rows[0];
  if (!subj || subj.role !== 'collector') return { status: 400, error: { message: 'cashier_id must be a collector for a level-1 handover.', code: 'INVALID_COLLECTOR' } };
  return { level, subjectId };
}

router.get('/reconciliation-preview', authenticateToken, requireRole(...CREATE_ROLES, CASHIER), async (req, res) => {
  const cashierId = parseStrictId(String(req.query.cashier_id || ''));
  if (cashierId === null) return res.status(400).json({ error: { message: 'cashier_id is required.', code: 'VALIDATION' } });
  const periodStart = new Date(req.query.period_start);
  const periodEnd = new Date(req.query.period_end);
  if (isNaN(periodStart) || isNaN(periodEnd) || periodStart >= periodEnd) {
    return res.status(400).json({ error: { message: 'A valid period_start before period_end is required.', code: 'VALIDATION' } });
  }
  try {
    const sub = await resolvePreviewSubject(req);
    if (sub.error) return res.status(sub.status).json({ error: sub.error });
    const recon = await computeExpectedForPeriod(cashierId, periodStart, periodEnd);
    const overlap = await hasOverlappingCashout(cashierId, periodStart, periodEnd, pool);
    // V2 (additive): expected per currency + method, the auto-verified
    // electronic payments with their transaction codes, and the controls
    // the create route will apply.
    const expected = await computeBreakdownForPeriod(cashierId, periodStart, periodEnd);
    // Level 2 (phase 3): the approved level-1 cash this cashier holds joins
    // the expected lines — the same figures the create route will use.
    const handedIn = sub.level === 2 ? cashout2.addHandedInToExpected(expected, await cashout2.listHeldLevel1(cashierId)) : null;
    const { breakdown } = buildBreakdown(expected);
    if (handedIn) cashout2.annotateHandedIn(breakdown, handedIn);
    const electronic = await listElectronicPayments(cashierId, periodStart, periodEnd);
    const controls = await getCashoutControls();
    const rate = await getCurrentRate();
    // Level 1: the collector's open unapplied field collections (cash items
    // may be marked "received in cash" on the handover).
    const unapplied = sub.level === 1 ? await listHandoverUnapplied(cashierId) : [];
    res.json({ data: { ...recon, level: sub.level, handed_in: handedIn, overlapsExistingCashout: overlap, breakdown, electronic, controls: isCashier(req.user) ? HIDDEN_CONTROLS : controls, rate, unapplied, periodInFuture: periodEnd.getTime() > Date.now() + FUTURE_SKEW_MS } });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to compute reconciliation preview.', code: 'INTERNAL' } });
  }
});

// GET /level1-subjects[?receiver_user_id=] — the collectors a level-1
// handover can be made for: a cashier's own scope; an admin names the
// receiving cashier (that cashier's scope). Active collectors only.
router.get('/level1-subjects', authenticateToken, requireRole(...LEVEL1_CREATE_ROLES), async (req, res) => {
  try {
    let receiver = req.user;
    if (!isCashier(req.user)) {
      const rid = parseStrictId(String(req.query.receiver_user_id || ''));
      if (rid === null) return res.status(400).json({ error: { message: 'receiver_user_id is required.', code: 'VALIDATION' } });
      const ctx = await resolveAccessContext(rid);
      if (!ctx || String(ctx.role).toLowerCase() !== CASHIER || !ctx.isActive) return res.status(400).json({ error: { message: 'receiver_user_id must be an active cashier.', code: 'INVALID_RECEIVER' } });
      receiver = { id: ctx.userId, role: ctx.role, zone: ctx.zoneName };
    }
    const scope = await resolveCashierScope(receiver);
    if (!scope.collectorUserIds.length) return res.json({ data: [], meta: { zone_id: scope.zoneId } });
    const r = await pool.query(
      `SELECT id, username, full_name FROM v2_users WHERE id = ANY($1::int[]) AND role = 'collector' AND is_active = TRUE ORDER BY full_name, username`,
      [scope.collectorUserIds]);
    res.json({ data: r.rows, meta: { zone_id: scope.zoneId } });
  } catch (err) {
    console.error('level1-subjects failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to list collectors.', code: 'INTERNAL' } });
  }
});

// Phase 6: the leader's read-only audit of one collector (collections,
// reconciliation, debts, customers, shortages, flags, CSV) — see routes/leaderAudit.js.
router.use('/my-collectors/:collectorId/audit', require('./leaderAudit'));

// GET /my-collectors?date_from&date_to — the cashier's "My collectors"
// page (lib/myCollectors.js): per collector of HIS scope, read-only. An
// admin passes cashier_user_id to see one cashier's view. No write power.
router.get('/my-collectors', authenticateToken, requireRole(...LEVEL1_CREATE_ROLES), async (req, res) => {
  const { date_from: from, date_to: to } = req.query;
  if ((from !== undefined && !isDate(from)) || (to !== undefined && !isDate(to))) {
    return res.status(400).json({ error: { message: 'date_from / date_to must be YYYY-MM-DD.', code: 'VALIDATION' } });
  }
  if (from && to && from > to) return res.status(400).json({ error: { message: 'date_from must not be after date_to.', code: 'VALIDATION' } });
  try {
    let viewer = req.user;
    if (!isCashier(req.user)) {
      const rid = parseStrictId(String(req.query.cashier_user_id || ''));
      if (rid === null) return res.status(400).json({ error: { message: 'cashier_user_id is required.', code: 'VALIDATION' } });
      const ctx = await resolveAccessContext(rid);
      if (!ctx || String(ctx.role).toLowerCase() !== CASHIER) return res.status(400).json({ error: { message: 'cashier_user_id must be a cashier.', code: 'INVALID_RECEIVER' } });
      viewer = { id: ctx.userId, role: ctx.role, zone: ctx.zoneName };
    }
    const scope = await resolveCashierScope(viewer);
    res.json({ data: await myCollectors.buildMyCollectors(scope, { dateFrom: from || null, dateTo: to || null, receiverId: viewer.id }) });
  } catch (err) {
    console.error('my-collectors failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to load your collectors.', code: 'INTERNAL' } });
  }
});

// GET /cashiers-holding — "Cashiers holding cash" (phase 3): per active
// cashier, the approved level-1 receipts he still holds (per currency and
// method; what he can hand to Finance) and his own recorded payments no live
// cashout covers. Head of Finance / admin only; read-only.
router.get('/cashiers-holding', authenticateToken, requireRole(...CREATE_ROLES), async (req, res) => {
  try {
    const rows = await cashout2.cashiersHolding();
    res.json({ data: rows });
  } catch (err) {
    console.error('cashiers-holding failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to load cashiers holding cash.', code: 'INTERNAL' } });
  }
});

// GET /my-cash — the cashier's own "Cash I hold": the approved, unsettled
// level-1 receipts (the money he can hand to Finance), each with its
// collector and counted amounts. Scoped to the caller; an admin passes
// cashier_user_id.
router.get('/my-cash', authenticateToken, requireRole(...LEVEL1_CREATE_ROLES), async (req, res) => {
  try {
    let cashierId = req.user.id;
    if (!isCashier(req.user)) {
      cashierId = parseStrictId(String(req.query.cashier_user_id || ''));
      if (cashierId === null) return res.status(400).json({ error: { message: 'cashier_user_id is required.', code: 'VALIDATION' } });
    }
    res.json({ data: await cashout2.cashHeld(cashierId) });
  } catch (err) {
    console.error('my-cash failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to load the cash you hold.', code: 'INTERNAL' } });
  }
});

router.get('/:id', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    // User-reported gap (Phase 10 Billing audit, continued sweep): the
    // 'Accountability' section previously showed raw numeric ids ('#33',
    // '#13') for all four roles — additive-only name joins (4 separate
    // LEFT JOINs since each references v2_users for a different column),
    // no existing field changed.
    const coRes = await pool.query(CASHOUT_DETAIL_SQL, [id]);
    if (coRes.rows.length === 0) return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    const cashout = coRes.rows[0];
    if (!(await canViewCashout(req.user, cashout))) {
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    // debt: a genuine CUSTOMER-owed Debt independently linked to this
    // cashout (legitimate, unrelated use of debts.cashout_id) — kept
    // entirely separate from the cashier's own shortage below. A cashier
    // shortage is NEVER represented as a row in this table.
    const debt = await pool.query('SELECT * FROM debts WHERE cashout_id = $1', [id]);
    // shortage: the cashier accountability/reconciliation-liability record
    // (new model, this pass) — the correct place a shortage lives.
    const shortage = await pool.query('SELECT * FROM cashout_shortages WHERE cashout_id = $1', [id]);
    // Review round P2-9: who uploaded each attachment (statements especially) is shown.
    const attachments = await pool.query(
      `SELECT a.*, COALESCE(u.full_name, u.username) AS uploaded_by_name, u.role AS uploaded_by_role
       FROM cashout_attachments a LEFT JOIN v2_users u ON u.id = a.uploaded_by
       WHERE a.cashout_id = $1 AND a.voided_at IS NULL ORDER BY a.uploaded_at ASC`, [id]);
    // asOf = cashout.created_at: a historical document must show the exact
    // figures true when it was created, never drift as later payments land
    // inside the same time window (see cashoutCalculations.js's own comment).
    // V2 rows recompute from their exact covered payment ids (never drift);
    // older rows from their period up to their creation time.
    const scope = { paymentIds: cashout.covered_payment_ids || null };
    const recon = await computeExpectedForPeriod(cashout.cashier_id, cashout.period_start, cashout.period_end, pool, cashout.created_at, scope);
    // shortage_record (not `shortage`) — cashouts.shortage is the numeric
    // amount column already spread in from ...cashout; naming the record
    // object the same key would silently shadow that number in the
    // response (a real bug caught during this pass's own verification).
    // V2 (additive): deposits + derived status, the auto-verified electronic
    // payments (same asOf snapshot), and the action timeline.
    const deposits = (await loadDeposits([id])).get(id) || [];
    const electronic = await listElectronicPayments(cashout.cashier_id, cashout.period_start, cashout.period_end, pool, cashout.created_at, scope);
    const timeline = await loadTimeline(id);
    const rates = await loadLegacyRates([cashout]);
    const { covered_payment_ids: coveredIds, covered_unapplied_ids: coveredUnapplied, ...rest } = cashout;
    res.json({ data: (isCashier(req.user) ? forCashier : (x) => x)({
      ...rest, covered_payment_count: coveredIds ? coveredIds.length : null, covered_unapplied_count: coveredUnapplied ? coveredUnapplied.length : 0,
      statement_required: needsStatement(cashout), statement_count: attachments.rows.filter((a) => a.kind === 'statement').length,
      debt: debt.rows[0] || null, shortage_record: shortage.rows[0] || null, attachments: attachments.rows, reconciliation: recon,
      deposits, ...depositInfo(cashout, deposits, rates.get(id)), electronic, timeline,
    }) });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load cashout.', code: 'INTERNAL' } });
  }
});

// Real, downloadable .docx of the same official document rendered on
// screen — same authorization boundary as the JSON detail route (zone-
// scoped, VIEW_ROLES). Additive to this module only, no change to any
// other route's shape.
router.get('/:id/document.docx', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    // Same name-join fix as the JSON detail route above — the printed
    // document had the identical raw-id gap.
    const coRes = await pool.query(CASHOUT_DETAIL_SQL, [id]);
    if (coRes.rows.length === 0) return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    const cashout = coRes.rows[0];
    if (!(await canViewCashout(req.user, cashout))) {
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    const scope = { paymentIds: cashout.covered_payment_ids || null };
    const recon = await computeExpectedForPeriod(cashout.cashier_id, cashout.period_start, cashout.period_end, pool, cashout.created_at, scope);
    const shortageRes = await pool.query('SELECT * FROM cashout_shortages WHERE cashout_id = $1', [id]);
    // A cashier's copy never carries deposit data (where finance put the money).
    const deposits = isCashier(req.user) ? [] : ((await loadDeposits([id])).get(id) || []);
    const electronic = await listElectronicPayments(cashout.cashier_id, cashout.period_start, cashout.period_end, pool, cashout.created_at, scope);
    const rates = await loadLegacyRates([cashout]);
    const st = await pool.query(`SELECT COUNT(*)::int AS n FROM cashout_attachments WHERE cashout_id = $1 AND kind = 'statement' AND voided_at IS NULL`, [id]);
    const buffer = await buildCashoutDocx(cashout, recon, shortageRes.rows[0] || null, {
      deposits, ...(isCashier(req.user) ? { deposit_status: null } : depositInfo(cashout, deposits, rates.get(id))), electronic, statement_count: st.rows[0].n, statement_required: needsStatement(cashout),
      hide_controls: isCashier(req.user), hide_deposit: isCashier(req.user),
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="${cashout.cashout_number}.docx"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to generate document.', code: 'INTERNAL' } });
  }
});

// GET /:id/transactions — user-requested (Phase 10, 'link garee' the
// Collection Summary / breakdown sections): those numbers previously had
// no way to drill into what actually backs them — this returns the real
// underlying payment rows. Same zone-scope + asOf snapshot rule as the
// reconciliation figures themselves (computeExpectedForPeriod) — a
// cashout's document is a frozen historical view, so a payment recorded
// AFTER this cashout was created must never silently appear here even if
// its own timestamp falls inside the period.
router.get('/:id/transactions', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    const coRes = await pool.query('SELECT * FROM cashouts WHERE id = $1', [id]);
    if (coRes.rows.length === 0) return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    const cashout = coRes.rows[0];
    if (!(await canViewCashout(req.user, cashout))) {
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    // V2 rows: exactly the covered payment ids; older rows: the period up to creation.
    const byIds = Array.isArray(cashout.covered_payment_ids);
    const result = await pool.query(
      `SELECT payments.id, payments.amount, payments.currency, payments.method, payments.amount_usd, payments.created_at,
              payments.reference_code, payments.channel, payments.status,
              invoices.invoice_number, payments.debt_id, customers.name AS customer_name, COALESCE(invoices.customer_number_snapshot, customers.customer_number) AS customer_number
       FROM payments
       LEFT JOIN invoices ON payments.invoice_id = invoices.id
       LEFT JOIN debts ON debts.id = payments.debt_id
       JOIN customers ON customers.id = COALESCE(invoices.customer_id, debts.customer_id)
       WHERE ${byIds ? 'payments.id = ANY($1::int[])' : `payments.cashier_id = $1 AND (payments.status = 'recorded' OR (payments.converted_by_payment_id IS NOT NULL AND payments.reversed_at >= $4))
         AND payments.created_at >= $2 AND payments.created_at < $3 AND payments.created_at < $4`}
       ORDER BY payments.created_at ASC`,
      byIds ? [cashout.covered_payment_ids] : [cashout.cashier_id, cashout.period_start, cashout.period_end, cashout.created_at]
    );
    res.json({ data: result.rows });
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load transactions.', code: 'INTERNAL' } });
  }
});

// ---------- Create (atomic: cashout + shortage-debt, one transaction) ----------

// POST / — level 2 (default; Head of Cashiers / admin, subject = an active
// cashier) exactly as before, or level 1 (body.level = 1; cashier in scope /
// admin, subject = an active collector of the receiving cashier's scope).
// Both levels share every rule below: period / overlap guard under the
// subject's advisory lock, PERIOD_IN_FUTURE, the denomination count, the
// per-payment statement confirmation of manual ZAAD / eDahab, the
// per-currency/method breakdown, tolerance + cumulative admin threshold +
// needs_admin, the shortage register (for the SUBJECT) and the assignment
// snapshot. Level 1 adds: the receiver, the collector's open unapplied cash
// items the cashier received (unapplied_received_ids), ack_status 'pending'
// and a notification to the collector.
function parseUnappliedIds(raw) {
  if (raw === undefined || raw === null) return { ids: [] };
  if (!Array.isArray(raw) || raw.length > 500) return { error: 'unapplied_received_ids must be a list of at most 500 ids.' };
  const ids = [];
  for (const x of raw) {
    const id = parseStrictId(String(x));
    if (id === null || id > 2147483647) return { error: 'unapplied_received_ids must contain item ids.' };
    if (ids.includes(id)) return { error: `Unapplied item ${id} is listed twice.` };
    ids.push(id);
  }
  return { ids };
}

// handed_in_ids (level 2): optional explicit subset of the level-1 cashouts
// the cashier holds; absent = everything he holds. Returns { ids: null | [...] }.
function parseHandedInIds(raw) {
  if (raw === undefined || raw === null) return { ids: null };
  if (!Array.isArray(raw) || raw.length > 500) return { error: 'handed_in_ids must be a list of at most 500 handover ids.' };
  const ids = [];
  for (const x of raw) {
    const id = parseStrictId(String(x));
    if (id === null || id > 2147483647) return { error: 'handed_in_ids must contain handover ids.' };
    if (ids.includes(id)) return { error: `Handover ${id} is listed twice.` };
    ids.push(id);
  }
  return { ids };
}

// The receiving cashier of a level-1 handover: the creating cashier himself,
// or (admin) body.receiver_user_id — an active, authorized cashier.
async function resolveReceiver(req) {
  if (isCashier(req.user)) return { receiver: { id: req.user.id, role: req.user.role, zone: req.user.zone } };
  const rid = parseStrictId(String(req.body.receiver_user_id ?? ''));
  if (rid === null) return { status: 400, error: { message: 'receiver_user_id (the receiving cashier) is required for a level-1 handover.', code: 'VALIDATION' } };
  const ctx = await resolveAccessContext(rid);
  if (!ctx || String(ctx.role).toLowerCase() !== CASHIER || !ctx.authorized) return { status: 400, error: { message: 'receiver_user_id must be an active cashier.', code: 'INVALID_RECEIVER' } };
  return { receiver: { id: ctx.userId, role: ctx.role, zone: ctx.zoneName } };
}

router.post('/', authenticateToken, requireRole(...CREATE_ROLES, CASHIER), async (req, res) => {
  const { zone_id, cashier_id, period_start, period_end, shortage_reason, remarks } = req.body || {};
  const levelRaw = req.body ? req.body.level : undefined;
  // Strict: an integer 1 / 2 (or the strings '1' / '2') — never 1.5, '', true, [1]...
  const level = levelRaw === undefined || levelRaw === null ? 2 : (levelRaw === 1 || levelRaw === '1' ? 1 : levelRaw === 2 || levelRaw === '2' ? 2 : NaN);
  if (![1, 2].includes(level)) return res.status(400).json({ error: { message: 'level must be 1 (collector handover) or 2 (cashier cashout).', code: 'VALIDATION' } });
  const role = String(req.user.role || '').toLowerCase();
  // A cashier creates level-1 handovers only; Head of Cashiers level 2 only.
  if ((level === 2 && !CREATE_ROLES.includes(role)) || (level === 1 && !LEVEL1_CREATE_ROLES.includes(role))) {
    return res.status(403).json({ error: { message: 'You do not have permission to perform this action.', code: 'FORBIDDEN' } });
  }
  // Cashout V2 only: the old "type the actual amount" body is gone — the
  // cash must be counted (cash_count) and manually recorded electronic
  // payments confirmed (electronic_confirm).
  if (!req.body || req.body.cash_count === undefined) {
    return res.status(400).json({ error: { message: 'This request format is no longer accepted — count the cash (cash_count) instead of typing an actual amount.', code: 'LEGACY_FORMAT_REMOVED' } });
  }
  const zoneId = parseStrictId(String(zone_id ?? ''));
  const cashierId = parseStrictId(String(cashier_id ?? ''));
  if (zoneId === null || cashierId === null) return res.status(400).json({ error: { message: 'zone_id and cashier_id are required.', code: 'VALIDATION' } });
  const periodStart = new Date(period_start);
  const periodEnd = new Date(period_end);
  if (isNaN(periodStart) || isNaN(periodEnd) || periodStart >= periodEnd) {
    return res.status(400).json({ error: { message: 'A valid period_start before period_end is required.', code: 'VALIDATION' } });
  }
  if (periodEnd.getTime() > Date.now() + FUTURE_SKEW_MS) {
    return res.status(400).json({ error: { message: 'The period cannot end in the future — payments recorded later would fall outside this cashout.', code: 'PERIOD_IN_FUTURE' } });
  }
  const cashCount = normalizeCashCount(req.body.cash_count);
  if (cashCount.error) return res.status(400).json({ error: { message: cashCount.error, code: 'VALIDATION' } });
  const confirm = normalizeElectronicConfirm(req.body.electronic_confirm);
  if (confirm.error) return res.status(400).json({ error: { message: confirm.error, code: confirm.code || 'VALIDATION' } });
  const reasonText = typeof shortage_reason === 'string' ? shortage_reason.trim() : '';
  if (reasonText.length > 1000) return res.status(400).json({ error: { message: 'shortage_reason can be at most 1000 characters.', code: 'VALIDATION' } });
  const remarksText = typeof remarks === 'string' ? remarks.trim() : '';
  if (remarksText.length > 1000) return res.status(400).json({ error: { message: 'remarks can be at most 1000 characters.', code: 'VALIDATION' } });
  const unappliedIn = level === 1 ? parseUnappliedIds(req.body.unapplied_received_ids) : { ids: [] };
  if (unappliedIn.error) return res.status(400).json({ error: { message: unappliedIn.error, code: 'VALIDATION' } });
  if (level === 2 && req.body.unapplied_received_ids !== undefined) {
    return res.status(400).json({ error: { message: 'unapplied_received_ids only applies to a level-1 collector handover.', code: 'VALIDATION' } });
  }
  if (level === 1 && req.body.handed_in_ids !== undefined) {
    return res.status(400).json({ error: { message: 'handed_in_ids only applies to a level-2 cashier cashout.', code: 'VALIDATION' } });
  }
  const handedInIn = level === 2 ? parseHandedInIds(req.body.handed_in_ids) : { ids: null };
  if (handedInIn.error) return res.status(400).json({ error: { message: handedInIn.error, code: 'VALIDATION' } });

  let receiver = null;
  if (level === 1) {
    const rr = await resolveReceiver(req);
    if (rr.error) return res.status(rr.status).json({ error: rr.error });
    receiver = rr.receiver;
  } else {
    const myZoneId = await resolveUserZoneId(req.user);
    if (myZoneId !== null && zoneId !== myZoneId) {
      return res.status(403).json({ error: { message: 'You cannot create a cashout outside your zone.', code: 'FORBIDDEN' } });
    }
  }
  // The actor performing the count is server-resolved — never trusted from
  // the client (head_of_cashiers_id = the preparer at both levels).
  const headOfCashiersId = req.user.id;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Advisory lock keyed on the subject user id, held for the rest of this
    // transaction: serialises creates (and approvals / acknowledgements) for
    // one subject so two cannot both pass the overlap check.
    await client.query('SELECT pg_advisory_xact_lock($1)', [cashierId]);
    const zoneRes = await client.query('SELECT id, name FROM zones WHERE id = $1', [zoneId]);
    if (zoneRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { message: 'Zone not found.', code: 'NOT_FOUND' } });
    }
    const subjectRes = await client.query(`SELECT id, role, is_active, zone FROM v2_users WHERE id = $1`, [cashierId]);
    const subject = subjectRes.rows[0];
    if (level === 2) {
      // The cashier must be an active cashier, and the cashout is filed
      // under the cashier's own district.
      if (!subject || subject.role !== 'cashier' || !subject.is_active) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { message: 'cashier_id must be an active cashier.', code: 'INVALID_CASHIER' } });
      }
      if (subject.zone !== zoneRes.rows[0].name) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { message: "zone_id must be the cashier's own district.", code: 'ZONE_MISMATCH' } });
      }
    } else {
      // Level 1: the subject is an ACTIVE COLLECTOR of the receiving
      // cashier's scope; the handover is filed under that cashier's district.
      // Scope first for a cashier creator: he learns nothing about a user
      // outside his scope (not even whether that user is a collector).
      const scope = await resolveCashierScope(receiver, client);
      const inScope = scope.collectorUserIds.includes(cashierId);
      const outOfScope = () => res.status(403).json({ error: { message: 'This collector is not in the receiving cashier\'s scope.', code: 'OUT_OF_SCOPE' } });
      if (!inScope && isCashier(req.user)) { await client.query('ROLLBACK'); return outOfScope(); }
      if (!subject || subject.role !== 'collector' || !subject.is_active) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { message: 'cashier_id must be an active collector for a level-1 handover.', code: 'INVALID_COLLECTOR' } });
      }
      if (!inScope) { await client.query('ROLLBACK'); return outOfScope(); }
      if (scope.zoneId !== zoneId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { message: "zone_id must be the receiving cashier's own district.", code: 'ZONE_MISMATCH' } });
      }
    }
    // Double-counting guard — no two live cashouts for the same subject may
    // cover overlapping time.
    const overlap = await hasOverlappingCashout(cashierId, periodStart, periodEnd, client);
    if (overlap) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: level === 1 ? 'This collector already has a handover covering an overlapping period.' : 'This cashier already has a cashout covering an overlapping period.', code: 'PERIOD_OVERLAP' } });
    }

    // Server-authoritative figures from real recorded payments. One
    // statement gives the per-currency/per-method lines, the exact legacy
    // grand total (expected_amount) and the covered payment ids; every
    // other figure is then derived from exactly those ids.
    const expectedLines = await computeBreakdownForPeriod(cashierId, periodStart, periodEnd, client);
    const coveredIds = expectedLines.paymentIds;
    const recon = await computeExpectedForPeriod(cashierId, periodStart, periodEnd, client, null, { paymentIds: coveredIds });
    const controls = await getCashoutControls(client);
    const rate = await getCurrentRate(client);
    // Level 1: the open unapplied CASH items the cashier received join the
    // expected cash (money the collector held). Row-locked; an item already
    // taken over by another live handover, resolved, foreign or electronic
    // is refused.
    let unappliedSnap = null;
    if (level === 1) {
      const open = await listHandoverUnapplied(cashierId, client, { forUpdate: true });
      const byId = new Map(open.map((u) => [u.id, u]));
      for (const id of unappliedIn.ids) {
        const it = byId.get(id);
        if (!it) { await client.query('ROLLBACK'); return res.status(400).json({ error: { message: `Unapplied item ${id} is not an open item of this collector.`, code: 'FOREIGN_UNAPPLIED' } }); }
        if (!it.receivable) { await client.query('ROLLBACK'); return res.status(400).json({ error: { message: `Unapplied item ${id} is ${it.method.toUpperCase()} money — only cash can be received; resolve it in the unapplied register.`, code: 'UNAPPLIED_NOT_RECEIVABLE' } }); }
      }
      const snap = addUnappliedToExpected(expectedLines, unappliedIn.ids.map((id) => byId.get(id)), rate);
      if (snap.error) { await client.query('ROLLBACK'); return res.status(409).json({ error: snap.error }); }
      unappliedSnap = snap;
    }
    // Level 2 (phase 3): the approved level-1 cash this cashier holds is
    // row-locked here (under his advisory lock) and joins the expected
    // lines; a second creation racing for the same items waits and then
    // finds them settled.
    let handedInSnap = null;
    let handedRows = [];
    if (level === 2) {
      const locked = await cashout2.lockHandedIn(client, cashierId, handedInIn.ids);
      if (locked.error) { await client.query('ROLLBACK'); return res.status(locked.status || 400).json({ error: locked.error }); }
      handedRows = locked.rows;
      handedInSnap = cashout2.addHandedInToExpected(expectedLines, handedRows);
    }
    const expected = expectedLines.expectedAmount;
    // Manually recorded electronic payments of exactly the covered set: the
    // preparer ticks each one found on the merchant statement (level 1: the
    // collector's unconfirmed field eDahab / ZAAD is cleared exactly here).
    const electronicRows = await listElectronicPayments(cashierId, periodStart, periodEnd, client, null, { paymentIds: coveredIds });
    const manual = {};
    for (const row of electronicRows) {
      if (row.gateway_verified) continue;
      const cur = row.currency === 'SLSH' ? 'SLSH' : 'USD';
      manual[cur] = manual[cur] || {};
      (manual[cur][row.method] = manual[cur][row.method] || []).push({ id: row.id, amount: row.amount });
    }
    const resolved = resolveElectronicConfirm(confirm.entries, manual);
    if (resolved.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { message: resolved.error, code: resolved.code || 'VALIDATION' } });
    }
    const built = buildBreakdown(expectedLines, { cashTotals: cashCount.totals, electronicTotals: resolved.totals, electronicDetail: resolved.detail, rate });
    if (built.error) {
      await client.query('ROLLBACK');
      return res.status(built.error.code === 'NO_EXCHANGE_RATE' ? 409 : 400).json({ error: built.error });
    }
    const { actual_amount: actual, cash_amount: cash, zaad_amount: zaad, edahab_amount: edahab, slsh_amount: slsh } = built.legacy;
    // Cumulative escalation: the subject's other unpaid shortages of live cashouts.
    const prior = await client.query(
      `SELECT COALESCE(SUM(cs.shortage_amount), 0) AS total FROM cashout_shortages cs JOIN cashouts co ON co.id = cs.cashout_id
       WHERE cs.cashier_id = $1 AND cs.status = 'unpaid' AND co.status IN ('pending', 'approved')`, [cashierId]);
    const priorUnpaid = Number(prior.rows[0].total);
    const variance = classifyVariance({ expectedAmount: expected, actualAmount: actual, grossShortageUsd: built.breakdown.gross_shortage_usd, priorUnpaidUsd: priorUnpaid, controls });
    const { shortage, surplus } = variance;

    // Tolerance rule: a shortage above the tolerance needs a reason; within
    // it the cashout is "balanced" and the reason optional. When the whole
    // shortage comes from electronic payments not found on the statement
    // (no cash short) and the preparer explained every one of them, those
    // notes are the reason.
    let effectiveReason = reasonText;
    if (variance.reasonRequired && !effectiveReason) {
      const cashShort = ['USD', 'SLSH'].some((cur) => Number(built.breakdown.currencies[cur].cash.diff) < 0);
      const lines = [];
      let allExplained = true;
      for (const cur of ['USD', 'SLSH']) for (const m of ['zaad', 'edahab']) {
        const d = resolved.detail[cur] && resolved.detail[cur][m];
        if (!d || !d.unconfirmed_ids.length) continue;
        if (d.unexplained_ids.length) allExplained = false;
        lines.push(`${m.toUpperCase()} ${cur}: ${[d.note, ...d.unconfirmed_ids.map((id) => d.notes[id] && `#${id} ${d.notes[id]}`)].filter(Boolean).join('; ')}`);
      }
      if (!cashShort && allExplained && lines.length) effectiveReason = `Not found on the merchant statement — ${lines.join(' | ')}`.slice(0, 1000);
    }
    if (variance.reasonRequired && !effectiveReason) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { message: 'A shortage_reason is required when there is a shortage.', code: 'VALIDATION' } });
    }
    // Assignment panel snapshot (information only) — the collector's Sub
    // Zones at level 1, the cashier's at level 2.
    const assignment = await computeAssignment(cashierId, periodStart, periodEnd, client, { subject: level === 1 ? 'collector' : 'cashier' });
    const breakdown = {
      ...built.breakdown,
      ...(level === 1 ? { level: 1, unapplied: unappliedSnap } : {}),
      control: {
        net_shortage_usd: Number(shortage.toFixed(6)), surplus_usd: Number(surplus.toFixed(6)),
        control_shortage_usd: variance.controlShortage, prior_unpaid_shortage_usd: Number(priorUnpaid.toFixed(6)),
        cumulative_shortage_usd: variance.cumulativeShortage, status: variance.status, needs_admin: variance.needsAdmin, ...controls,
      },
    };
    if (level === 2) cashout2.annotateHandedIn(breakdown, handedInSnap);

    const cashoutNumber = await generateCashoutNumber(client);
    const inserted = await client.query(
      `INSERT INTO cashouts (cashout_number, zone_id, cashier_id, head_of_cashiers_id, period_start, period_end,
        expected_amount, actual_amount, cash_amount, zaad_amount, edahab_amount, slsh_amount, shortage, surplus,
        shortage_reason, remarks, status, created_by,
        breakdown, count_detail, needs_admin, variance_status, control_shortage_usd, tolerance_usd, admin_threshold_usd, covered_payment_ids, assignment_snapshot,
        level, receiver_user_id, ack_status, covered_unapplied_ids, dual_control)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'pending',$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31) RETURNING *`,
      [cashoutNumber, zoneId, cashierId, headOfCashiersId, periodStart, periodEnd, expected, actual, cash, zaad, edahab, slsh,
        shortage, surplus, effectiveReason || null, remarksText || null, req.user.id,
        JSON.stringify(breakdown), JSON.stringify(cashCount.detail), variance.needsAdmin, variance.status,
        variance.controlShortage, controls.tolerance_usd, controls.admin_threshold_usd, coveredIds, JSON.stringify(assignment),
        level, level === 1 ? receiver.id : null, 'pending', level === 1 ? unappliedSnap.ids : null, level === 2]
    );
    const { covered_payment_ids: storedIds, covered_unapplied_ids: _storedUnapplied, ...cashout } = inserted.rows[0];

    // Atomic shortage -> cashout_shortages, in the SAME transaction (the
    // subject's accountability, never a customer Debt). A shortage inside
    // the tolerance is still recorded — with an explicit system reason.
    let shortageRecord = null;
    if (shortage > 0) {
      const reasonForRecord = (effectiveReason || `Within tolerance ($${controls.tolerance_usd.toFixed(2)}) — no reason required.`) + (level === 2 ? cashout2.handedInTrace(handedInSnap) : '');
      const shortageInsert = await client.query(
        `INSERT INTO cashout_shortages (cashout_id, cashier_id, expected_amount, actual_amount, shortage_amount, currency, reason, status, created_by)
         VALUES ($1,$2,$3,$4,$5,'USD',$6,'unpaid',$7) RETURNING *`,
        [cashout.id, cashierId, expected, actual, shortage, reasonForRecord, req.user.id]
      );
      shortageRecord = shortageInsert.rows[0];
    }

    // The included level-1 cashouts are taken over in the SAME transaction
    // (conditional UPDATE + DB trigger): if any was lost meanwhile nothing
    // is created.
    if (level === 2 && handedRows.length) {
      const ids = handedRows.map((h) => h.id);
      if (!(await cashout2.settleHandedIn(client, cashout.id, cashierId, ids))) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: 'A handover this cashier holds was settled by another cashout meanwhile — reload and try again.', code: 'HANDED_IN_CHANGED' } });
      }
      await auditTx(client, { actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.handed_in_settled', entityId: cashout.id,
        before: null, after: { cashout_number: cashout.cashout_number, settled_ids: ids, settled: handedRows.map((h) => h.cashout_number), usd_total: handedInSnap.usd_total } });
    }
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.create', entityType: 'cashout', entityId: cashout.id, before: null,
      after: { ...cashout, covered_payment_count: storedIds.length, ...(level === 1 ? { covered_unapplied_ids: unappliedSnap.ids } : {}) } });
    if (shortageRecord) {
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout_shortage.create', entityType: 'cashout_shortage', entityId: shortageRecord.id, before: null, after: shortageRecord });
    }
    // Manually recorded electronic money and (necessarily, at creation) no
    // merchant statement file yet: audited, never blocking. The statement is
    // uploaded right after creation (kind 'statement').
    if (needsStatement(cashout)) {
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.statement_missing', entityType: 'cashout', entityId: cashout.id, before: null,
        after: { stage: 'create', manual_electronic_payments: Object.values(manual).reduce((a, byM) => a + Object.values(byM).reduce((b, l) => b + l.length, 0), 0) } });
    }
    // Escalation: tell every active admin. Best-effort: a notification
    // failure never undoes the cashout.
    if (cashout.needs_admin) {
      try {
        const admins = await pool.query(`SELECT id FROM v2_users WHERE role = 'admin' AND is_active = TRUE`);
        for (const a of admins.rows) {
          if (a.id === req.user.id) continue;
          await createStaffNotification({
            recipientId: a.id, eventType: 'cashout.needs_admin', entityType: 'cashout', entityId: cashout.id,
            title: `Cashout ${cashout.cashout_number} needs admin approval`,
            body: `Cumulative unresolved shortage of $${variance.cumulativeShortage.toFixed(2)} is above the $${controls.admin_threshold_usd.toFixed(2)} admin-approval threshold.`,
          });
        }
      } catch (e) {
        logNotificationFailure('cashout.needs_admin', e);
      }
    }
    // Level 1: the collector confirms (or disputes) the counted amounts in
    // the collector app — his bell shows this staff notification.
    if (level === 1) {
      try {
        await createStaffNotification({
          recipientId: cashierId, eventType: 'cashout.handover_created', entityType: 'cashout', entityId: cashout.id,
          title: bilingual(`Wareejinta ${cashout.cashout_number}: fadlan xaqiiji lacagaha`, `Handover ${cashout.cashout_number}: please confirm the amounts`),
          body: bilingual(`Qaybiyahaagu wuxuu tiriyay ${fmtTotals(built.breakdown.totals)}. Fur Wareejinta app-ka ururiyaha si aad u xaqiijiso ama u diido.`, `Your cashier counted ${fmtTotals(built.breakdown.totals)}. Open Handovers in the collector app to confirm or dispute.`),
        });
      } catch (e) {
        logNotificationFailure('cashout.handover_created', e);
      }
    }
    if (level === 2) {
      await cashout2.notifyCreated(cashout, req.user).catch((e) => logNotificationFailure('cashout2.created', e));
    }
    res.status(201).json({ data: (isCashier(req.user) ? hideControls : (x) => x)({ ...cashout, covered_payment_count: storedIds.length, shortage_record: shortageRecord, reconciliation: recon }) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ error: { message: 'Duplicate cashout number — retry.', code: 'CONFLICT' } });
    console.error('cashout create failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to create cashout.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

// "$12.00 + 30,000 SLSH" from breakdown totals (actual side).
function fmtTotals(totals) {
  const parts = [];
  if (totals && Number(totals.USD && totals.USD.actual) > 0) parts.push(`$${Number(totals.USD.actual).toFixed(2)}`);
  if (totals && Number(totals.SLSH && totals.SLSH.actual) > 0) parts.push(`${Math.round(Number(totals.SLSH.actual)).toLocaleString('en-US')} SLSH`);
  return parts.length ? parts.join(' + ') : 'nothing';
}

// ---------- Cashout Shortage resolution ----------
// Manual, audited resolution only — NO automatic recovery mechanism.
// Cashout V2 rules: only on a live (pending/approved) cashout; never by
// whoever prepared it; an escalated (needs_admin) cashout's shortage is
// resolved by an admin; the recovered amount cannot exceed the shortage.
router.put('/:id/shortage/resolve', authenticateToken, requireRole(...RESOLVE_SHORTAGE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  const resolvedAmount = Number(req.body?.resolved_amount);
  const notes = (req.body?.resolution_notes || '').trim();
  if (!Number.isFinite(resolvedAmount) || resolvedAmount <= 0) {
    return res.status(400).json({ error: { message: 'resolved_amount must be a positive number.', code: 'VALIDATION' } });
  }
  if (Math.abs(resolvedAmount * 100 - Math.round(resolvedAmount * 100)) > 1e-6) {
    return res.status(400).json({ error: { message: 'resolved_amount can have at most 2 decimals.', code: 'VALIDATION' } });
  }
  if (!notes) return res.status(400).json({ error: { message: 'resolution_notes is required.', code: 'VALIDATION' } });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const coRes = await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id]);
    if (!coRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } }); }
    const cashout = coRes.rows[0];
    const myZoneId = await resolveUserZoneId(req.user);
    if (myZoneId !== null && cashout.zone_id !== myZoneId) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    if (!['pending', 'approved'].includes(cashout.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: 'Only the shortage of a pending or approved cashout can be resolved.', code: 'NOT_LIVE' } });
    }
    if (cashout.created_by === req.user.id || cashout.head_of_cashiers_id === req.user.id || cashout.receiver_user_id === req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'The preparer of a cashout cannot resolve its shortage.', code: 'FORBIDDEN' } });
    }
    if (cashout.needs_admin && req.user.role !== 'admin') {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'This shortage is above the admin threshold — only an admin can resolve it.', code: 'NEEDS_ADMIN_APPROVAL' } });
    }
    const shortageRes = await client.query('SELECT * FROM cashout_shortages WHERE cashout_id = $1 FOR UPDATE', [id]);
    if (shortageRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { message: 'No shortage record exists for this cashout.', code: 'NOT_FOUND' } });
    }
    const shortage = shortageRes.rows[0];
    if (shortage.status !== 'unpaid') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: shortage.status === 'paid' ? 'This shortage is already resolved.' : 'This shortage was cancelled.', code: 'CONFLICT' } });
    }
    if (resolvedAmount > Number(shortage.shortage_amount) + EPSILON) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { message: `resolved_amount cannot exceed the shortage ($${Number(shortage.shortage_amount).toFixed(2)}).`, code: 'VALIDATION' } });
    }
    const updated = await client.query(
      `UPDATE cashout_shortages SET status = 'paid', resolved_amount = $1, resolved_at = NOW(), resolved_by = $2, resolution_notes = $3, updated_at = NOW() WHERE id = $4 RETURNING *`,
      [resolvedAmount, req.user.id, notes, shortage.id]
    );
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout_shortage.resolve', entityType: 'cashout_shortage', entityId: shortage.id, before: shortage, after: updated.rows[0] });
    res.json({ data: updated.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: { message: 'Failed to resolve shortage.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

// A rejected or voided cashout's shortage is cancelled in the same
// transaction: it is no longer a cashier liability and can never be
// deducted from pay. Returns the cancelled row (or null).
async function cancelShortage(client, cashoutId, user, reason) {
  const r = await client.query(
    `UPDATE cashout_shortages SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = $2, cancelled_reason = $3, updated_at = NOW()
     WHERE cashout_id = $1 AND status = 'unpaid' RETURNING *`, [cashoutId, user.id, reason]);
  return r.rows[0] || null;
}
async function auditCancelledShortage(user, row) {
  if (!row) return;
  await logAudit({ actorId: user.id, actorUsername: user.username, action: 'cashout_shortage.cancel', entityType: 'cashout_shortage', entityId: row.id, before: { status: 'unpaid' }, after: row });
}

// Locks a cashout for a state change: the cashier advisory lock FIRST (the
// same lock create takes — consistent order, so approve and a concurrent
// create for the same cashier serialise), then the row.
async function lockCashoutForChange(client, id) {
  const peek = await client.query('SELECT cashier_id FROM cashouts WHERE id = $1', [id]);
  if (!peek.rows.length) return null;
  await client.query('SELECT pg_advisory_xact_lock($1)', [peek.rows[0].cashier_id]);
  const r = await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id]);
  return r.rows[0] || null;
}

// Level-1 decision by gudoomiye / admin: tell the collector and the
// receiving cashier. Best effort (never undoes the decision).
const SO_DECISION = { approved: 'la ansixiyay', rejected: 'la diiday', voided: 'la baabi\'iyay' };
async function notifyHandoverDecision(cashout, decision, actor) {
  const recipients = [...new Set([cashout.cashier_id, cashout.receiver_user_id].filter((x) => x && x !== actor.id))];
  for (const recipientId of recipients) {
    try {
      await createStaffNotification({
        recipientId, eventType: `cashout.handover_${decision}`, entityType: 'cashout', entityId: cashout.id,
        title: bilingual(`Wareejinta ${cashout.cashout_number}: ${SO_DECISION[decision] || decision}`, `Handover ${cashout.cashout_number} ${decision}`),
        body: bilingual(`Wareejinta ${cashout.cashout_number} waxaa ${SO_DECISION[decision] || decision} ${actor.username}.`, `Handover ${cashout.cashout_number} was ${decision} by ${actor.username}.`),
      });
    } catch (e) {
      logNotificationFailure(`cashout.handover_${decision}`, e);
    }
  }
}

// ---------- Level 2 dual control (phase 3) ----------
// The subject cashier confirms / disputes what he handed to Finance; the
// SECOND finance officer confirms the receipt. All three are audited inside
// their transaction (lib/cashout2.js). The service answers 404 for anything
// that is not the caller's own dual-control cashout (cashier) or not a
// dual-control level 2 (finance).
const sendResult = (res, r, shape) => (r.ok ? res.json({ data: shape(r.data) }) : res.status(r.status).json({ error: r.error }));
const shapeAfterChange = (data) => {
  const { covered_payment_ids: _p, covered_unapplied_ids: _u, ...row } = data.row;
  return { ...row, auto_approved: data.auto_approved, pending_reason: data.pending_reason };
};
router.post('/:id/acknowledge-level2', authenticateToken, requireRole(CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    const r = await cashout2.acknowledge(req.user, id, req.body || {});
    sendResult(res, r, (d) => forCashier(shapeAfterChange(d)));
  } catch (err) {
    console.error('level-2 acknowledge failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to confirm the cashout.', code: 'INTERNAL' } });
  }
});
router.post('/:id/dispute-level2', authenticateToken, requireRole(CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    const r = await cashout2.dispute(req.user, id, req.body || {});
    sendResult(res, r, (d) => forCashier(shapeAfterChange({ ...d, auto_approved: false, pending_reason: null })));
  } catch (err) {
    console.error('level-2 dispute failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to dispute the cashout.', code: 'INTERNAL' } });
  }
});
// Admin-only: move an approved, not-yet-handed-on level-1 hand-over to another
// active cashier (e.g. the receiver was deactivated). Reason mandatory, audited.
router.put('/:id/reassign-receiver', authenticateToken, requireRole('admin'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    const r = await cashout2.reassignReceiver(req.user, id, req.body || {});
    sendResult(res, r, (d) => { const { covered_payment_ids: _p, covered_unapplied_ids: _u, ...row } = d; return row; });
  } catch (err) {
    console.error('reassign receiver failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to reassign the receiver.', code: 'INTERNAL' } });
  }
});
router.post('/:id/withdraw-dispute-level2', authenticateToken, requireRole(CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    const r = await cashout2.withdrawDispute(req.user, id);
    sendResult(res, r, (d) => forCashier(shapeAfterChange({ row: d.row, auto_approved: false, pending_reason: null })));
  } catch (err) {
    console.error('level-2 withdraw dispute failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to withdraw the dispute.', code: 'INTERNAL' } });
  }
});
router.post('/:id/second-confirm', authenticateToken, requireRole(...CREATE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  try {
    const r = await cashout2.secondConfirm(req.user, id, req.body || {});
    sendResult(res, r, shapeAfterChange);
  } catch (err) {
    console.error('second confirmation failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to record the second confirmation.', code: 'INTERNAL' } });
  }
});

// ---------- Approve / Reject / Void ----------

// head_of_cashiers passes the role gate ONLY so it gets a clear answer
// (NEEDS_ADMIN_APPROVAL for an escalated cashout, FORBIDDEN otherwise) —
// Head of Cashiers prepares cashouts and can never approve one; approval
// authority stays exactly APPROVE_ROLES.
router.put('/:id/approve', authenticateToken, requireRole(...APPROVE_ROLES, 'head_of_cashiers'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  const role = (req.user.role || '').toLowerCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cashout = await lockCashoutForChange(client, id);
    if (!cashout) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } }); }
    if (!APPROVE_ROLES.includes(role)) {
      await client.query('ROLLBACK');
      if (cashout.needs_admin) return res.status(403).json({ error: { message: 'This cashout\'s shortage is above the admin-approval threshold — only an admin can approve it.', code: 'NEEDS_ADMIN_APPROVAL' } });
      return res.status(403).json({ error: { message: 'You do not have permission to perform this action.', code: 'FORBIDDEN' } });
    }
    if (role === 'gudoomiye' && cashout.zone_id !== await resolveUserZoneId(req.user)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'This cashout is outside your zone.', code: 'FORBIDDEN' } });
    }
    // Only a pending cashout can be approved (approved = final; rejected /
    // voided were sent back or cancelled and must be redone).
    if (cashout.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: cashout.status === 'approved' ? 'This cashout was already approved.' : `A ${cashout.status} cashout cannot be approved.`, code: 'CONFLICT' } });
    }
    // Self-approval prevention (Phase 7) + Cashout V2 maker-checker: the
    // approver is never the creator, the cashier whose money this is, nor
    // the Head of Cashiers who reconciled it.
    if (cashout.created_by === req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'You cannot approve a cashout you created yourself — a second admin or a gudoomiye must approve it.', code: 'FORBIDDEN' } });
    }
    if (cashout.second_confirmer_id != null && Number(cashout.second_confirmer_id) === Number(req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'You gave the second finance confirmation of this cashout and cannot also approve it — a different admin or a gudoomiye must approve it.', code: 'FORBIDDEN' } });
    }
    if (cashout.cashier_id === req.user.id || cashout.head_of_cashiers_id === req.user.id || cashout.receiver_user_id === req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'The cashier or the preparer of a cashout cannot approve it.', code: 'FORBIDDEN' } });
    }
    if (cashout.needs_admin && role !== 'admin') {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'This cashout\'s shortage is above the admin-approval threshold — only an admin can approve it.', code: 'NEEDS_ADMIN_APPROVAL' } });
    }
    // Level 1: the collector's digital acknowledgement takes the place of
    // the signed paper form. Approving one that is NOT acknowledged (still
    // waiting, or disputed) is an audited override with a reason.
    let ackOverride = null;
    let dualOverride = null;
    if (Number(cashout.level) === 2 && cashout.dual_control) {
      // Phase 3 dual control: the cashier's acknowledgement and the second
      // finance officer's confirmation take the place of the signed paper
      // form; either can only be skipped with an audited reason (the second
      // confirmation by an admin only).
      const chk = cashout2.checkApproval(cashout, role, req.body);
      if (chk.error) {
        await client.query('ROLLBACK');
        return res.status(chk.error.status).json({ error: { message: chk.error.message, code: chk.error.code } });
      }
      ackOverride = chk.ackOverride;
      dualOverride = chk.dualOverride;
    } else if (Number(cashout.level) === 1) {
      if (cashout.ack_status !== 'acknowledged') {
        const why = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (!why) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: { message: cashout.ack_status === 'disputed' ? 'The collector disputed this handover — give a reason to approve it anyway.' : 'The collector has not acknowledged this handover yet — give a reason to approve it anyway.', code: 'ACK_REQUIRED' } });
        }
        if (why.length < ACK_OVERRIDE_MIN) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: { message: `reason must be at least ${ACK_OVERRIDE_MIN} characters.`, code: 'VALIDATION' } });
        }
        ackOverride = why.slice(0, 1000);
      }
    } else {
      const signedRes = await client.query(`SELECT 1 FROM cashout_attachments WHERE cashout_id = $1 AND document_type = 'signed_cashout_form' AND voided_at IS NULL LIMIT 1`, [id]);
      if (signedRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { message: 'Upload the signed cashout document before approving.', code: 'SIGNED_DOCUMENT_REQUIRED' } });
      }
    }
    // Statement gate (risk fix 7): a cashout containing MANUALLY recorded
    // ZAAD/eDahab payments (gateway-confirmed ZAAD excluded) needs a
    // merchant statement file attached before approval. Only an admin may
    // approve without one, with an audited override_reason (>= 10 chars).
    // Creation is never blocked by this; cashouts without manual electronic
    // payments (and legacy rows without a breakdown) are unaffected.
    let statementOverride = null;
    if (needsStatement(cashout)) {
      const st = await client.query(`SELECT 1 FROM cashout_attachments WHERE cashout_id = $1 AND kind = 'statement' AND voided_at IS NULL LIMIT 1`, [id]);
      if (st.rows.length === 0) {
        const overrideReason = typeof req.body?.override_reason === 'string' ? req.body.override_reason.trim() : '';
        if (!overrideReason) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: { message: 'This cashout contains manually recorded ZAAD/eDahab payments — attach the merchant statement before approving.', code: 'STATEMENT_REQUIRED' } });
        }
        if (role !== 'admin') {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: { message: 'Only an admin can approve a cashout without its merchant statement.', code: 'STATEMENT_OVERRIDE_ADMIN_ONLY' } });
        }
        if (overrideReason.length < 10) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: { message: 'override_reason must be at least 10 characters.', code: 'VALIDATION' } });
        }
        statementOverride = overrideReason.slice(0, 1000);
      }
    }
    // Re-check the double-counting guard under the cashier lock.
    if (await hasOverlappingCashout(cashout.cashier_id, cashout.period_start, cashout.period_end, client, id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: 'Another live cashout of this cashier overlaps this period.', code: 'PERIOD_OVERLAP' } });
    }
    const updated = await client.query(
      `UPDATE cashouts SET status = 'approved', approved_by = $1, approved_at = NOW(), rejection_reason = NULL, updated_at = NOW(),
              ack_override_reason = COALESCE($3, ack_override_reason), ack_override_by = CASE WHEN $3::text IS NULL THEN ack_override_by ELSE $1 END
       WHERE id = $2 RETURNING *`,
      [req.user.id, id, ackOverride]
    );
    await cashout2.recordApprovalOverrides(client, req.user, cashout, { dualOverride });
    // Phase 4: an approved level-2 cashout is income in the finance ledger,
    // posted in the SAME transaction (idempotent), never after the fact.
    await financeLedger.postCashoutIncome(client, updated.rows[0], req.user);
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.approve', entityType: 'cashout', entityId: id, before: cashout, after: updated.rows[0] });
    if (ackOverride) {
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.ack_override', entityType: 'cashout', entityId: id, before: { ack_status: cashout.ack_status },
        after: { reason: ackOverride, ack_status: cashout.ack_status, cashout_number: cashout.cashout_number } });
    }
    if (Number(cashout.level) === 1) await notifyHandoverDecision(updated.rows[0], 'approved', req.user);
    if (cashout.dual_control) {
      await cashout2.notifyDecision(updated.rows[0], 'approved', req.user);
      if (dualOverride) await cashout2.notifyDualOverride(cashout, req.user, dualOverride);
    }
    if (statementOverride) {
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.statement_override', entityType: 'cashout', entityId: id, before: null,
        after: { stage: 'approve', override_reason: statementOverride, cashout_number: cashout.cashout_number } });
    }
    const { covered_payment_ids: _ids, covered_unapplied_ids: _u, ...out } = updated.rows[0];
    res.json({ data: out });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('cashout approve failed:', err && err.message);
    res.status(500).json({ error: { message: 'Failed to approve cashout.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

router.put('/:id/reject', authenticateToken, requireRole(...APPROVE_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  const reason = (req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: { message: 'A reason is required to reject a cashout.', code: 'VALIDATION' } });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cashout = await lockCashoutForChange(client, id);
    if (!cashout) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } }); }
    if ((req.user.role || '').toLowerCase() === 'gudoomiye' && cashout.zone_id !== await resolveUserZoneId(req.user)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'This cashout is outside your zone.', code: 'FORBIDDEN' } });
    }
    if (cashout.created_by === req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'You cannot reject a cashout you created yourself.', code: 'FORBIDDEN' } });
    }
    if (cashout.second_confirmer_id != null && Number(cashout.second_confirmer_id) === Number(req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'You gave the second finance confirmation of this cashout and cannot also reject it — a different admin or a gudoomiye must decide.', code: 'FORBIDDEN' } });
    }
    if (cashout.cashier_id === req.user.id || cashout.head_of_cashiers_id === req.user.id || cashout.receiver_user_id === req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'The cashier or the preparer of a cashout cannot reject it.', code: 'FORBIDDEN' } });
    }
    // Only a pending cashout can be rejected (a voided one must never flip to rejected).
    if (cashout.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: `A ${cashout.status} cashout cannot be rejected.`, code: 'CONFLICT' } });
    }
    if (cashout.needs_admin && req.user.role !== 'admin') {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'This cashout\'s shortage is above the admin threshold — only an admin can reject it.', code: 'NEEDS_ADMIN_APPROVAL' } });
    }
    if (cashout.dual_control && cashout.ack_status === 'disputed' && req.user.role !== 'admin') {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: { message: 'The cashier disputed this cashout — only an admin can resolve it.', code: 'DISPUTE_ADMIN_ONLY' } });
    }
    const updated = await client.query(
      `UPDATE cashouts SET status = 'rejected', approved_by = $1, approved_at = NOW(), rejection_reason = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
      [req.user.id, reason, id]
    );
    const cancelled = await cancelShortage(client, id, req.user, `Cashout rejected: ${reason}`);
    // Phase 3: the level-1 cash a rejected level 2 took over is free again.
    if (Number(cashout.level) === 2) await cashout2.releaseHandedIn(client, cashout, req.user);
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.reject', entityType: 'cashout', entityId: id, before: cashout, after: updated.rows[0] });
    await auditCancelledShortage(req.user, cancelled);
    if (Number(cashout.level) === 1) await notifyHandoverDecision(updated.rows[0], 'rejected', req.user);
    if (cashout.dual_control) await cashout2.notifyDecision(updated.rows[0], 'rejected', req.user);
    const { covered_payment_ids: _ids, covered_unapplied_ids: _u, ...out } = updated.rows[0];
    res.json({ data: out });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: { message: 'Failed to reject cashout.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

// Void, not delete (OD-1) — allowed only pre-approval (pending or rejected).
// Row + audit trail always preserved; its shortage is cancelled.
router.put('/:id/void', authenticateToken, requireRole(...VOID_ROLES, CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  const reason = (req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: { message: 'A reason is required to void a cashout.', code: 'VALIDATION' } });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cashout = await lockCashoutForChange(client, id);
    if (!cashout) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } }); }
    // A cashier may void ONLY a level-1 handover he received that is still
    // pending and not yet answered by the collector (a mistaken count).
    if (isCashier(req.user) && !(Number(cashout.level) === 1 && Number(cashout.receiver_user_id) === Number(req.user.id))) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    if (isCashier(req.user) && !(cashout.status === 'pending' && cashout.ack_status === 'pending')) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: 'You can only void a handover the collector has not answered yet.', code: 'NOT_VOIDABLE' } });
    }
    if (cashout.status === 'approved') { await client.query('ROLLBACK'); return res.status(400).json({ error: { message: 'Cannot void an approved cashout — it is a finalized financial record.', code: 'VALIDATION' } }); }
    if (cashout.status === 'voided') { await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'This cashout is already voided.', code: 'CONFLICT' } }); }
    const updated = await client.query(
      `UPDATE cashouts SET status = 'voided', voided_at = NOW(), voided_by = $1, voided_reason = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
      [req.user.id, reason, id]
    );
    const cancelled = await cancelShortage(client, id, req.user, `Cashout voided: ${reason}`);
    if (Number(cashout.level) === 2) await cashout2.releaseHandedIn(client, cashout, req.user);
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.void', entityType: 'cashout', entityId: id, before: cashout, after: updated.rows[0] });
    await auditCancelledShortage(req.user, cancelled);
    if (Number(cashout.level) === 1) await notifyHandoverDecision(updated.rows[0], 'voided', req.user);
    if (cashout.dual_control) await cashout2.notifyDecision(updated.rows[0], 'voided', req.user);
    const { covered_payment_ids: _ids, covered_unapplied_ids: _u, ...out } = updated.rows[0];
    res.json({ data: out });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: { message: 'Failed to void cashout.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

// ---------- Attachments ----------

router.post('/:id/attachments', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), upload.single('file'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  if (!req.file) return res.status(400).json({ error: { message: 'No file uploaded, or the file type is not allowed (PDF/JPG/JPEG/PNG only).', code: 'VALIDATION' } });
  // Content-sniffing validation (Future CR promoted to in-scope, Phase 10
  // Gap Audit) — see lib/fileSniff.js. diskStorage means the file is
  // already written by the time this handler runs; read it back to sniff.
  if (!sniffFileType(fs.readFileSync(req.file.path), req.file.mimetype)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: { message: 'File content does not match its claimed type.', code: 'VALIDATION' } });
  }
  if (await rejectIfInfected(req, res, { filePath: req.file.path, label: 'cashout_attachment' })) return;
  const documentType = req.body.document_type;
  if (!DOCUMENT_TYPES.includes(documentType)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: { message: `document_type must be one of: ${DOCUMENT_TYPES.join(', ')}.`, code: 'VALIDATION' } });
  }
  try {
    const coRes = await pool.query('SELECT zone_id, status, cashier_id, head_of_cashiers_id, level, receiver_user_id, created_by, dual_control FROM cashouts WHERE id = $1', [id]);
    if (coRes.rows.length === 0) {
      fs.unlink(req.file.path, () => {});
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    if (!(await canViewCashout(req.user, coRes.rows[0]))) {
      fs.unlink(req.file.path, () => {});
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    // Review round P2-9: a merchant statement is independent evidence — never
    // uploaded by the person whose money it is. Level 2: not by the cashier
    // (subject) nor the Head of Cashiers who prepared it. Level 1: the
    // money's owner is the COLLECTOR (subject) — the receiving cashier who
    // counted it MAY upload the statement he checked the codes against.
    const co = coRes.rows[0];
    // Phase 3: the subject cashier of a level-2 cashout only reads it and
    // confirms / disputes it — he attaches nothing to his own cashout.
    if (isCashier(req.user) && Number(co.level) === 2) {
      fs.unlink(req.file.path, () => {});
      return res.status(403).json({ error: { message: 'You do not have permission to perform this action.', code: 'FORBIDDEN' } });
    }
    // Level 1: the statement must be independent of the collector (subject),
    // the receiving cashier and whoever prepared / counted it. gudoomiye /
    // admin / a Head of Cashiers not involved may upload it.
    const l1Parties = Number(co.level) === 1 ? [co.cashier_id, co.receiver_user_id, co.created_by, co.head_of_cashiers_id] : null;
    const conflicted = l1Parties || [co.cashier_id, co.head_of_cashiers_id, co.created_by];
    if (documentType === 'merchant_statement' && conflicted.includes(req.user.id)) {
      fs.unlink(req.file.path, () => {});
      return res.status(403).json({ error: { message: Number(co.level) === 1 ? 'The collector, the receiving cashier and the person who prepared this handover cannot upload its merchant statement — it must come from someone independent.' : 'The cashier or the Head of Cashiers who prepared this cashout cannot upload its merchant statement.', code: 'STATEMENT_UPLOADER_CONFLICT' } });
    }
    const inserted = await pool.query(
      `INSERT INTO cashout_attachments (cashout_id, document_type, original_filename, storage_path, mime_type, file_size, uploaded_by, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [id, documentType, req.file.originalname, req.file.filename, req.file.mimetype, req.file.size, req.user.id, kindOf(documentType)]
    );
    const attachment = inserted.rows[0];
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.attachment_upload', entityType: 'cashout_attachment', entityId: attachment.id, before: null, after: { ...attachment, storage_path: '(redacted from audit log)' } });
    // A statement may have been the last missing piece for an acknowledged
    // (and, at level 2, second-confirmed) cashout — re-check it under its lock.
    let completed = false;
    if (documentType === 'merchant_statement') {
      try { const r = await cashout2.completeAfterStatement(id, req.user); completed = !!(r && r.completed); }
      catch (e) { console.error('post-statement completion check failed:', e && e.message); }
    }
    res.status(201).json({ data: { ...attachment, cashout_completed: completed } });
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: { message: 'Failed to upload attachment.', code: 'INTERNAL' } });
  }
});

// File contents — server-side authorized only (never a public/static path),
// per the explicit document-security instruction.
router.get('/:id/attachments/:attachmentId/file', authenticateToken, requireRole(...VIEW_ROLES_WITH_CASHIER), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const attachmentId = parseStrictId(req.params.attachmentId);
  if (id === null || attachmentId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  try {
    const coRes = await pool.query('SELECT zone_id, level, receiver_user_id, cashier_id, dual_control FROM cashouts WHERE id = $1', [id]);
    if (coRes.rows.length === 0) return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    if (!(await canViewCashout(req.user, coRes.rows[0]))) {
      return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } });
    }
    const attRes = await pool.query('SELECT * FROM cashout_attachments WHERE id = $1 AND cashout_id = $2 AND voided_at IS NULL', [attachmentId, id]);
    if (attRes.rows.length === 0) return res.status(404).json({ error: { message: 'Attachment not found.', code: 'NOT_FOUND' } });
    // Finance-internal documents of a level-2 cashout are invisible to the cashier.
    if (isCashier(req.user) && Number(coRes.rows[0].level) === 2 && CASHIER_HIDDEN_DOC_TYPES.includes(attRes.rows[0].document_type)) {
      return res.status(404).json({ error: { message: 'Attachment not found.', code: 'NOT_FOUND' } });
    }
    const filePath = path.join(UPLOAD_DIR, attRes.rows[0].storage_path);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: { message: 'File no longer exists on disk.', code: 'NOT_FOUND' } });
    res.sendFile(filePath);
  } catch (err) {
    res.status(500).json({ error: { message: 'Failed to load attachment.', code: 'INTERNAL' } });
  }
});

// Soft-void an attachment (preserve audit history, never a hard delete of
// financial evidence, per the explicit document-security instruction).
router.delete('/:id/attachments/:attachmentId', authenticateToken, requireRole('admin'), async (req, res) => {
  const id = parseStrictId(req.params.id);
  const attachmentId = parseStrictId(req.params.attachmentId);
  if (id === null || attachmentId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const reason = (req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: { message: 'A reason is required to remove an attachment.', code: 'VALIDATION' } });
  // Review round P2-10: the cashout row is locked FOR UPDATE so a void can
  // never race an approval; the LAST merchant statement of an approved
  // cashout that needed one (manual ZAAD/eDahab) cannot be voided unless
  // the admin also gives override_reason (>= 10 chars), audited as
  // cashout.statement_void_override.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const coRes = await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id]);
    if (!coRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Cashout not found.', code: 'NOT_FOUND' } }); }
    const cashout = coRes.rows[0];
    const existing = await client.query('SELECT * FROM cashout_attachments WHERE id = $1 AND cashout_id = $2 FOR UPDATE', [attachmentId, id]);
    if (existing.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Attachment not found.', code: 'NOT_FOUND' } }); }
    const att = existing.rows[0];
    // A slip that backs a live deposit cannot be removed (void the deposit first).
    const inUse = await client.query('SELECT 1 FROM cashout_deposits WHERE attachment_id = $1 AND voided_at IS NULL LIMIT 1', [attachmentId]);
    if (inUse.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'This slip backs a recorded deposit — void that deposit first.', code: 'ATTACHMENT_IN_USE' } }); }
    let override = null;
    if (att.kind === 'statement' && !att.voided_at && cashout.status === 'approved' && needsStatement(cashout)) {
      const others = await client.query(`SELECT COUNT(*)::int AS n FROM cashout_attachments WHERE cashout_id = $1 AND kind = 'statement' AND voided_at IS NULL AND id <> $2`, [id, attachmentId]);
      if (others.rows[0].n === 0) {
        const o = typeof req.body?.override_reason === 'string' ? req.body.override_reason.trim() : '';
        if (o.length < 10) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: { message: 'This is the only merchant statement of an approved cashout with manually recorded ZAAD/eDahab payments. Upload a replacement first, or give an override_reason (at least 10 characters).', code: 'STATEMENT_REQUIRED' } });
        }
        override = o.slice(0, 1000);
      }
    }
    const updated = await client.query(
      `UPDATE cashout_attachments SET voided_at = NOW(), voided_by = $1, voided_reason = $2 WHERE id = $3 RETURNING *`,
      [req.user.id, reason, attachmentId]
    );
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.attachment_void', entityType: 'cashout_attachment', entityId: attachmentId, before: existing.rows[0], after: updated.rows[0] });
    if (override) {
      await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.statement_void_override', entityType: 'cashout', entityId: id, before: null,
        after: { attachment_id: attachmentId, override_reason: override, cashout_number: cashout.cashout_number } });
    }
    res.json({ data: { success: true } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: { message: 'Failed to remove attachment.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

// ---------- Deposits (Cashout V2) ----------
// Only an APPROVED cashout's cash can be deposited. A bank / mobile-money
// deposit needs its slip (a 'deposit_slip' attachment of this cashout,
// uploaded first through POST /:id/attachments); a safe drop may omit it.
// Over- or under-depositing is allowed and shows as 'variance' / 'partial'
// — the system records what happened, it never forces numbers to match.

async function lockCashoutForDeposit(client, id, user) {
  const coRes = await client.query('SELECT * FROM cashouts WHERE id = $1 FOR UPDATE', [id]);
  if (!coRes.rows.length) return { status: 404, error: { message: 'Cashout not found.', code: 'NOT_FOUND' } };
  const cashout = coRes.rows[0];
  const myZoneId = await resolveUserZoneId(user);
  if (myZoneId !== null && cashout.zone_id !== myZoneId) return { status: 404, error: { message: 'Cashout not found.', code: 'NOT_FOUND' } };
  return { cashout };
}

router.post('/:id/deposits', authenticateToken, requireRole(...DEPOSIT_RECORD_ROLES), async (req, res) => {
  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid cashout id.', code: 'VALIDATION' } });
  const body = req.body || {};
  const accountId = parseStrictId(String(body.deposit_account_id ?? ''));
  if (accountId === null) return res.status(400).json({ error: { message: 'deposit_account_id is required.', code: 'VALIDATION' } });
  const currency = body.currency;
  if (!CURRENCIES.includes(currency)) return res.status(400).json({ error: { message: 'currency must be USD or SLSH.', code: 'VALIDATION' } });
  const amount = Number(body.amount);
  if (typeof body.amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: { message: 'amount must be a positive number.', code: 'VALIDATION' } });
  if (currency === 'SLSH' && !Number.isInteger(amount)) return res.status(400).json({ error: { message: 'SLSH amounts must be whole numbers.', code: 'VALIDATION' } });
  if (currency === 'USD' && Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) return res.status(400).json({ error: { message: 'USD amounts can have at most 2 decimals.', code: 'VALIDATION' } });
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > 1000) return res.status(400).json({ error: { message: 'note can be at most 1000 characters.', code: 'VALIDATION' } });
  let attachmentId = null;
  if (body.attachment_id !== undefined && body.attachment_id !== null) {
    attachmentId = parseStrictId(String(body.attachment_id));
    if (attachmentId === null) return res.status(400).json({ error: { message: 'attachment_id must be a numeric id.', code: 'VALIDATION' } });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await lockCashoutForDeposit(client, id, req.user);
    if (locked.error) { await client.query('ROLLBACK'); return res.status(locked.status).json({ error: locked.error }); }
    if (Number(locked.cashout.level) === 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: 'A collector handover (level 1) is never deposited — its cash stays with the receiving cashier.', code: 'DEPOSIT_NOT_APPLICABLE' } });
    }
    if (locked.cashout.status !== 'approved') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: { message: 'Only an approved cashout can be deposited.', code: 'NOT_APPROVED' } });
    }
    const acc = await client.query('SELECT * FROM cashout_deposit_accounts WHERE id = $1', [accountId]);
    if (!acc.rows.length || !acc.rows[0].active) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { message: 'Choose an active deposit account.', code: 'VALIDATION' } });
    }
    if (attachmentId !== null) {
      const att = await client.query(
        `SELECT id FROM cashout_attachments WHERE id = $1 AND cashout_id = $2 AND document_type = 'deposit_slip' AND voided_at IS NULL`, [attachmentId, id]);
      if (!att.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: { message: 'attachment_id must be a deposit slip uploaded to this cashout.', code: 'VALIDATION' } });
      }
      const used = await client.query('SELECT 1 FROM cashout_deposits WHERE attachment_id = $1 AND voided_at IS NULL LIMIT 1', [attachmentId]);
      if (used.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: { message: 'This slip already backs another deposit.', code: 'SLIP_ALREADY_USED' } });
      }
    } else if (acc.rows[0].type !== 'safe') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { message: 'A deposit slip is required for a bank or mobile-money deposit.', code: 'SLIP_REQUIRED' } });
    }
    const ins = await client.query(
      `INSERT INTO cashout_deposits (cashout_id, deposit_account_id, currency, amount, attachment_id, note, deposited_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [id, accountId, currency, amount, attachmentId, note || null, req.user.id]
    );
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'cashout.deposit_create', entityType: 'cashout_deposit', entityId: ins.rows[0].id, before: null, after: ins.rows[0] });
    res.status(201).json({ data: ins.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') return res.status(409).json({ error: { message: 'This slip already backs another deposit.', code: 'SLIP_ALREADY_USED' } });
    res.status(500).json({ error: { message: 'Failed to record deposit.', code: 'INTERNAL' } });
  } finally {
    client.release();
  }
});

async function changeDeposit(req, res, kind) {
  const id = parseStrictId(req.params.id);
  const depositId = parseStrictId(req.params.depositId);
  if (id === null || depositId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  const reason = (req.body?.reason || '').trim();
  if (kind === 'void' && !reason) return res.status(400).json({ error: { message: 'A reason is required to void a deposit.', code: 'VALIDATION' } });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await lockCashoutForDeposit(client, id, req.user);
    if (locked.error) { await client.query('ROLLBACK'); return res.status(locked.status).json({ error: locked.error }); }
    const dRes = await client.query('SELECT * FROM cashout_deposits WHERE id = $1 AND cashout_id = $2 FOR UPDATE', [depositId, id]);
    if (!dRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Deposit not found.', code: 'NOT_FOUND' } }); }
    const dep = dRes.rows[0];
    if (dep.voided_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'This deposit was voided.', code: 'CONFLICT' } }); }
    if (dep.verified_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'This deposit is already verified.', code: 'CONFLICT' } }); }
    let updated;
    if (kind === 'verify') {
      // Maker-checker: whoever recorded a deposit never verifies it.
      if (dep.deposited_by === req.user.id) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: { message: 'You cannot verify a deposit you recorded yourself.', code: 'FORBIDDEN' } });
      }
      updated = await client.query('UPDATE cashout_deposits SET verified_by = $1, verified_at = NOW() WHERE id = $2 RETURNING *', [req.user.id, depositId]);
    } else {
      updated = await client.query('UPDATE cashout_deposits SET voided_at = NOW(), voided_by = $1, voided_reason = $2 WHERE id = $3 RETURNING *', [req.user.id, reason, depositId]);
    }
    await client.query('COMMIT');
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: `cashout.deposit_${kind}`, entityType: 'cashout_deposit', entityId: depositId, before: dep, after: updated.rows[0] });
    res.json({ data: updated.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: { message: `Failed to ${kind} deposit.`, code: 'INTERNAL' } });
  } finally {
    client.release();
  }
}

router.put('/:id/deposits/:depositId/verify', authenticateToken, requireRole('admin'), (req, res) => changeDeposit(req, res, 'verify'));
router.put('/:id/deposits/:depositId/void', authenticateToken, requireRole('admin'), (req, res) => changeDeposit(req, res, 'void'));

module.exports = router;
