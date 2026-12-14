// Collector money chain, phase 4 — /api/v2/finance: expenses, other income,
// adjustments, the append-only cash ledger and the owner reports.
//
// RBAC (enforced HERE, never by the UI):
//   admin, head_of_cashiers  read + write (the Head of Finance team)
//   gudoomiye                READ ONLY, rows of his own district only (fail closed)
//   cashier, collector, zone_accountant, everyone else: 403 before any query
//   admin only: categories, settings, adjustments, void of an effective
//   record, the ledger backfill.
const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { pool, logAudit } = require('../db');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { sniffFileType } = require('../lib/fileSniff');
const { rejectIfInfected } = require('../lib/virusScan');
const { createStaffNotification, logNotificationFailure, bilingual } = require('../lib/staffNotifications');
const { activeAdmins } = require('../lib/cashout2');
const { buildFinanceReportDocx } = require('../lib/documentGenerators');
const logger = require('../lib/logger');
const L = require('../lib/financeLedger');
const M = require('../lib/financeMovements');
const R = require('../lib/financeReports');

const router = express.Router();
router.use(authenticateToken);

const FIN = ['head_of_cashiers'];                 // + admin (requireRole always lets admin through)
const READ = ['head_of_cashiers', 'gudoomiye'];
const STATUSES = ['recorded', 'pending_second', 'confirmed', 'voided'];
const PAGE_MAX = 100;
const MAX_ATTACHMENTS = 10;

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads', 'finance');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    // Server-generated name only; the client's file name never touches the disk path.
    filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${{ 'application/pdf': '.pdf', 'image/png': '.png' }[file.mimetype] || '.jpg'}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME.includes(file.mimetype)),
});
// Wraps multer so a multipart error is a clean 400 instead of a 500.
const receiptUpload = (req, res, next) => upload.single('receipt')(req, res, (err) => {
  if (!err) return next();
  if (err.name === 'MulterError') {
    return res.status(400).json({ error: { message: err.code === 'LIMIT_FILE_SIZE' ? 'File exceeds the maximum allowed size (10MB).' : 'Upload one receipt file in the "receipt" field.', code: 'VALIDATION' } });
  }
  return next(err);
});

const apiFail = (res, r) => res.status(r.status).json({ error: r.error });
const internal = (res, err, what) => {
  logger.error('finance_route_failed', { what, message: err && err.message });
  return res.status(500).json({ error: { message: `Failed to ${what}.`, code: 'INTERNAL' } });
};
const parseId = (raw) => (typeof raw === 'string' && /^\d{1,9}$/.test(raw) ? parseInt(raw, 10) : null);
const dropFile = (file) => { if (file && file.path) fs.unlink(file.path, () => {}); };

// ---- query parsing ----

// null = none; false = present but malformed.
function idempotencyKey(req) {
  const v = req.get('Idempotency-Key');
  if (v === undefined || v === '') return null;
  return /^[A-Za-z0-9_-]{8,100}$/.test(v) ? v : false;
}

function parsePaging(q) {
  const page = q.page === undefined ? 1 : Number(q.page);
  const limit = q.limit === undefined ? 25 : Number(q.limit);
  if (!Number.isInteger(page) || page < 1 || page > 100000) return { error: 'page must be a positive whole number.' };
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return { error: `limit must be between 1 and ${PAGE_MAX}.` };
  return { page, limit };
}

function parseFilters(q, { withCategory = false, withKind = false } = {}) {
  const f = {};
  for (const k of ['date_from', 'date_to']) {
    if (q[k] === undefined || q[k] === '') continue;
    if (!L.isIsoDate(q[k])) return { error: `${k} must be a valid date (YYYY-MM-DD).` };
    f[k] = q[k];
  }
  if (f.date_from && f.date_to && f.date_from > f.date_to) return { error: 'date_from cannot be after date_to.' };
  if (q.status !== undefined && q.status !== '') {
    if (!STATUSES.includes(q.status)) return { error: `status must be one of ${STATUSES.join(', ')}.` };
    f.status = q.status;
  }
  if (q.currency !== undefined && q.currency !== '') {
    if (!L.CURRENCIES.includes(q.currency)) return { error: 'currency must be USD or SLSH.' };
    f.currency = q.currency;
  }
  for (const k of ['zone_id', ...(withCategory ? ['category_id'] : [])]) {
    if (q[k] === undefined || q[k] === '') continue;
    const id = parseId(String(q[k]));
    if (id === null) return { error: `${k} must be an id.` };
    f[k] = id;
  }
  if (q.q !== undefined && q.q !== '') {
    if (typeof q.q !== 'string' || q.q.length > 100) return { error: 'q must be text of at most 100 characters.' };
    f.q = q.q.trim();
  }
  if (withKind) {
    if (q.kind !== undefined && q.kind !== '') {
      if (!L.KINDS.includes(q.kind)) return { error: `kind must be one of ${L.KINDS.join(', ')}.` };
      f.kind = q.kind;
    }
    if (q.source_type !== undefined && q.source_type !== '') {
      if (!['cashout', 'expense', 'expense_void', 'other_income', 'other_income_void', 'adjustment'].includes(q.source_type)) return { error: 'source_type is not valid.' };
      f.source_type = q.source_type;
    }
  }
  return { f };
}

// What the CALLER may do with a row (UI hint only; the server re-checks).
function decorate(row, user) {
  const isAdmin = user.role === 'admin';
  const fin = isAdmin || user.role === 'head_of_cashiers';
  const own = Number(row.recorded_by) === Number(user.id);
  const pending = row.status === 'pending_second';
  return {
    ...row,
    // Above the admin tier only an admin may confirm, and there is no self-confirm override.
    can_second_confirm: pending && !own && (row.requires_admin ? isAdmin : fin),
    can_override_confirm: isAdmin && pending && own && !row.requires_admin,
    can_void: row.status !== 'voided' && (isAdmin || (fin && pending && own)),
  };
}

// ---------------------------------------------------------------- meta / settings

router.get('/meta', requireRole(...READ), async (req, res) => {
  try {
    const [threshold, adminThreshold, rate, cats] = await Promise.all([
      L.getDualThreshold(),
      L.getAdminThreshold(),
      L.rateNote(),
      pool.query('SELECT id, name_en, name_so, sort FROM finance_expense_categories WHERE active = TRUE ORDER BY sort, id'),
    ]);
    res.json({ data: { dual_threshold_usd: threshold, admin_threshold_usd: adminThreshold, currencies: L.CURRENCIES, rate, categories: cats.rows, can_write: ['admin', 'head_of_cashiers'].includes(req.user.role), is_admin: req.user.role === 'admin' } });
  } catch (err) { return internal(res, err, 'load finance meta'); }
});

router.get('/settings', requireRole(...READ), async (req, res) => {
  try {
    res.json({ data: { dual_threshold_usd: await L.getDualThreshold(), admin_threshold_usd: await L.getAdminThreshold(), default_threshold_usd: L.DEFAULT_THRESHOLD_USD, default_admin_threshold_usd: L.DEFAULT_ADMIN_THRESHOLD_USD } });
  } catch (err) { return internal(res, err, 'load finance settings'); }
});

const validTier = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000000 && Math.abs(v * 100 - Math.round(v * 100)) <= 1e-6;

// Both tiers are admin-editable; the admin tier can never be below the first tier.
router.put('/settings', requireRole(), async (req, res) => {
  const b = req.body || {};
  const hasDual = b.dual_threshold_usd !== undefined;
  const hasAdmin = b.admin_threshold_usd !== undefined;
  if (!hasDual && !hasAdmin) return res.status(400).json({ error: { message: 'dual_threshold_usd or admin_threshold_usd is required.', code: 'VALIDATION' } });
  for (const [k, has] of [['dual_threshold_usd', hasDual], ['admin_threshold_usd', hasAdmin]]) {
    if (has && !validTier(b[k])) return res.status(400).json({ error: { message: `${k} must be a number from 0 to 1000000 with at most 2 decimals.`, code: 'VALIDATION' } });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM company_settings WHERE id = 1 FOR UPDATE');
    const before = { dual_threshold_usd: await L.getDualThreshold(client), admin_threshold_usd: await L.getAdminThreshold(client) };
    const next = { dual_threshold_usd: hasDual ? b.dual_threshold_usd : before.dual_threshold_usd, admin_threshold_usd: hasAdmin ? b.admin_threshold_usd : before.admin_threshold_usd };
    if (next.admin_threshold_usd < next.dual_threshold_usd) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: { message: 'admin_threshold_usd cannot be below dual_threshold_usd.', code: 'VALIDATION' } });
    }
    await client.query(
      `INSERT INTO company_settings (id, finance_expense_dual_threshold_usd, finance_expense_admin_threshold_usd, updated_by) VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET finance_expense_dual_threshold_usd = EXCLUDED.finance_expense_dual_threshold_usd,
         finance_expense_admin_threshold_usd = EXCLUDED.finance_expense_admin_threshold_usd, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP`,
      [next.dual_threshold_usd, next.admin_threshold_usd, req.user.id]);
    await L.auditFin(client, { actorId: req.user.id, actorUsername: req.user.username, action: 'finance.threshold_changed', entityType: 'company_settings', entityId: 1, before, after: next });
    await client.query('COMMIT');
    const line = (o) => `$${o.dual_threshold_usd.toFixed(2)} / $${o.admin_threshold_usd.toFixed(2)}`;
    for (const id of (await activeAdmins()).filter((x) => x !== req.user.id)) {
      try {
        await createStaffNotification({ recipientId: id, eventType: 'finance.threshold_changed', entityType: 'company_settings', entityId: 1,
          title: bilingual('Xadka xaqiijinta kharashka waa la beddelay', 'The expense confirmation limits changed'),
          body: bilingual(`${req.user.username}: ${line(before)} -> ${line(next)}`, `${req.user.username}: ${line(before)} -> ${line(next)}`) });
      } catch (e) { logNotificationFailure('finance.threshold_changed', e); }
    }
    res.json({ data: { ...next, default_threshold_usd: L.DEFAULT_THRESHOLD_USD, default_admin_threshold_usd: L.DEFAULT_ADMIN_THRESHOLD_USD } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return internal(res, err, 'save the finance settings');
  } finally { client.release(); }
});

// ---------------------------------------------------------------- categories

router.get('/categories', requireRole(...READ), async (req, res) => {
  try {
    const all = req.query.all === '1' && (req.user.role === 'admin' || req.user.role === 'head_of_cashiers');
    const r = await pool.query(`SELECT id, name_en, name_so, active, sort FROM finance_expense_categories ${all ? '' : 'WHERE active = TRUE'} ORDER BY sort, id`);
    res.json({ data: r.rows });
  } catch (err) { return internal(res, err, 'load categories'); }
});

function parseCategory(body, { partial }) {
  const out = {};
  const b = body || {};
  for (const k of ['name_en', 'name_so']) {
    if (b[k] === undefined) { if (!partial) return { error: `${k} is required.` }; continue; }
    const s = M.textOf(b[k]);
    if (!s || s.length < 2 || s.length > 100) return { error: `${k} must be 2-100 characters.` };
    out[k] = s;
  }
  if (b.sort !== undefined) {
    if (!Number.isInteger(b.sort) || b.sort < 0 || b.sort > 9999) return { error: 'sort must be a whole number from 0 to 9999.' };
    out.sort = b.sort;
  }
  if (b.active !== undefined) {
    if (typeof b.active !== 'boolean') return { error: 'active must be true or false.' };
    out.active = b.active;
  }
  if (partial && Object.keys(out).length === 0) return { error: 'No valid fields provided.' };
  return { out };
}

router.post('/categories', requireRole(), async (req, res) => {
  const p = parseCategory(req.body, { partial: false });
  if (p.error) return res.status(400).json({ error: { message: p.error, code: 'VALIDATION' } });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dup = await client.query('SELECT 1 FROM finance_expense_categories WHERE LOWER(name_en) = LOWER($1)', [p.out.name_en]);
    if (dup.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'A category with this English name already exists.', code: 'DUPLICATE' } }); }
    const row = (await client.query(
      `INSERT INTO finance_expense_categories (name_en, name_so, sort, active, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, name_en, name_so, active, sort`,
      [p.out.name_en, p.out.name_so, p.out.sort ?? 100, p.out.active ?? true, req.user.id])).rows[0];
    await L.auditFin(client, { actorId: req.user.id, actorUsername: req.user.username, action: 'finance.category_created', entityType: 'finance_category', entityId: row.id, after: row });
    await client.query('COMMIT');
    res.status(201).json({ data: row });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err && err.code === '23505') return res.status(409).json({ error: { message: 'A category with this English name already exists.', code: 'DUPLICATE' } });
    return internal(res, err, 'create the category');
  } finally { client.release(); }
});

router.put('/categories/:id', requireRole(), async (req, res) => {
  const id = parseId(req.params.id);
  if (id === null) return res.status(400).json({ error: { message: 'Invalid category id.', code: 'VALIDATION' } });
  const p = parseCategory(req.body, { partial: true });
  if (p.error) return res.status(400).json({ error: { message: p.error, code: 'VALIDATION' } });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = (await client.query('SELECT id, name_en, name_so, active, sort FROM finance_expense_categories WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) { await client.query('ROLLBACK'); return res.status(404).json({ error: { message: 'Category not found.', code: 'NOT_FOUND' } }); }
    if (p.out.name_en && p.out.name_en.toLowerCase() !== before.name_en.toLowerCase()
      && (await client.query('SELECT 1 FROM finance_expense_categories WHERE LOWER(name_en) = LOWER($1) AND id <> $2', [p.out.name_en, id])).rows.length) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: { message: 'A category with this English name already exists.', code: 'DUPLICATE' } });
    }
    const keys = Object.keys(p.out);
    const row = (await client.query(
      `UPDATE finance_expense_categories SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING id, name_en, name_so, active, sort`,
      [id, ...keys.map((k) => p.out[k])])).rows[0];
    await L.auditFin(client, { actorId: req.user.id, actorUsername: req.user.username, action: 'finance.category_updated', entityType: 'finance_category', entityId: id, before, after: row });
    await client.query('COMMIT');
    res.json({ data: row });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return internal(res, err, 'update the category');
  } finally { client.release(); }
});

// ---------------------------------------------------------------- expenses + other income (shared handlers)

function mountMovement(kind, base) {
  const cfg = M.CFG[kind];

  router.get(base, requireRole(...READ), async (req, res) => {
    const pg = parsePaging(req.query);
    if (pg.error) return res.status(400).json({ error: { message: pg.error, code: 'VALIDATION' } });
    const pf = parseFilters(req.query, { withCategory: kind === 'expense' });
    if (pf.error) return res.status(400).json({ error: { message: pf.error, code: 'VALIDATION' } });
    try {
      const scope = await L.resolveScope(req.user);
      const { rows, total } = await M.listMovements(kind, scope, pf.f, pg);
      res.json({ data: rows.map((r) => decorate(r, req.user)), meta: { page: pg.page, limit: pg.limit, total, total_pages: Math.max(1, Math.ceil(total / pg.limit)) } });
    } catch (err) { return internal(res, err, `load ${cfg.en.toLowerCase()} list`); }
  });

  router.get(`${base}/:id`, requireRole(...READ), async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
    try {
      const row = await M.getMovement(kind, await L.resolveScope(req.user), id);
      if (!row) return res.status(404).json({ error: { message: `${cfg.en} not found.`, code: 'NOT_FOUND' } });
      res.json({ data: decorate(row, req.user) });
    } catch (err) { return internal(res, err, `load the ${cfg.en.toLowerCase()}`); }
  });

  router.post(`${base}/:id/second-confirm`, requireRole(...FIN), async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
    try {
      const r = await M.secondConfirm(kind, req.user, id, req.body);
      if (!r.ok) return apiFail(res, r);
      res.json({ data: decorate(r.data, req.user), warnings: r.warnings || [] });
    } catch (err) { return internal(res, err, 'confirm'); }
  });

  router.post(`${base}/:id/void`, requireRole(...FIN), async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
    try {
      const r = await M.voidMovement(kind, req.user, id, req.body);
      if (!r.ok) return apiFail(res, r);
      res.json({ data: decorate(r.data, req.user) });
    } catch (err) { return internal(res, err, 'void'); }
  });
}

// Expenses: multipart with the receipt in the same request.
router.post('/expenses', requireRole(...FIN), receiptUpload, async (req, res) => {
  const file = req.file || null;
  try {
    if (file) {
      // Content sniffing + antivirus BEFORE anything is stored in the DB.
      if (!sniffFileType(fs.readFileSync(file.path), file.mimetype)) {
        dropFile(file);
        return res.status(400).json({ error: { message: 'File content does not match its claimed type.', code: 'VALIDATION' } });
      }
      if (await rejectIfInfected(req, res, { filePath: file.path, label: 'finance_expense_receipt' })) return;
    }
    const key = idempotencyKey(req);
    if (key === false) { dropFile(file); return res.status(400).json({ error: { message: 'Idempotency-Key must be 8-100 letters, digits, - or _.', code: 'VALIDATION' } }); }
    const r = await M.createMovement('expense', req.user, req.body, file, { idempotencyKey: key });
    if (!r.ok) { dropFile(file); return apiFail(res, r); }
    if (r.replay) { dropFile(file); return res.status(200).json({ data: decorate(r.data, req.user), replay: true }); }
    res.status(201).json({ data: decorate(r.data, req.user), warnings: r.warnings || [] });
  } catch (err) {
    dropFile(file);
    return internal(res, err, 'record the expense');
  }
});
mountMovement('expense', '/expenses');

// Another receipt for an existing (not voided) expense.
router.post('/expenses/:id/attachments', requireRole(...FIN), receiptUpload, async (req, res) => {
  const file = req.file || null;
  const id = parseId(req.params.id);
  if (id === null) { dropFile(file); return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } }); }
  if (!file) return res.status(400).json({ error: { message: 'No file uploaded, or the file type is not allowed (PDF/JPG/JPEG/PNG only).', code: 'VALIDATION' } });
  try {
    if (!sniffFileType(fs.readFileSync(file.path), file.mimetype)) {
      dropFile(file);
      return res.status(400).json({ error: { message: 'File content does not match its claimed type.', code: 'VALIDATION' } });
    }
    if (await rejectIfInfected(req, res, { filePath: file.path, label: 'finance_expense_receipt' })) return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ex = (await client.query('SELECT id, status, ref_number FROM finance_expenses WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!ex) { await client.query('ROLLBACK'); dropFile(file); return res.status(404).json({ error: { message: 'Expense not found.', code: 'NOT_FOUND' } }); }
      if (ex.status === 'voided') { await client.query('ROLLBACK'); dropFile(file); return res.status(409).json({ error: { message: 'A voided expense cannot take new documents.', code: 'ALREADY_VOIDED' } }); }
      const cnt = (await client.query('SELECT COUNT(*)::int AS n FROM finance_expense_attachments WHERE expense_id = $1', [id])).rows[0].n;
      if (cnt >= MAX_ATTACHMENTS) { await client.query('ROLLBACK'); dropFile(file); return res.status(409).json({ error: { message: `An expense can hold at most ${MAX_ATTACHMENTS} documents.`, code: 'TOO_MANY_ATTACHMENTS' } }); }
      const att = (await client.query(
        `INSERT INTO finance_expense_attachments (expense_id, original_filename, storage_path, mime_type, file_size, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id, original_filename, mime_type, file_size, uploaded_at`,
        [id, String(file.originalname || 'receipt').slice(0, 255), file.filename, file.mimetype, file.size, req.user.id])).rows[0];
      await L.auditFin(client, { actorId: req.user.id, actorUsername: req.user.username, action: 'finance.expense_attachment_added', entityType: 'finance_expense', entityId: id,
        after: { ref_number: ex.ref_number, attachment_id: att.id, file: att.original_filename } });
      await client.query('COMMIT');
      res.status(201).json({ data: att });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { client.release(); }
  } catch (err) {
    dropFile(file);
    return internal(res, err, 'attach the receipt');
  }
});

// Authorised download (never a static path); same district scope as the expense.
router.get('/expenses/:id/attachments/:attId/file', requireRole(...READ), async (req, res) => {
  const id = parseId(req.params.id);
  const attId = parseId(req.params.attId);
  if (id === null || attId === null) return res.status(400).json({ error: { message: 'Invalid id.', code: 'VALIDATION' } });
  try {
    const scope = await L.resolveScope(req.user);
    const params = [id, attId];
    const sw = L.scopeWhere(scope, 'm', params);
    const r = await pool.query(
      `SELECT a.storage_path, a.mime_type, a.original_filename FROM finance_expense_attachments a JOIN finance_expenses m ON m.id = a.expense_id
       WHERE m.id = $1 AND a.id = $2${sw ? ` AND ${sw}` : ''}`, params);
    if (!r.rows.length) return res.status(404).json({ error: { message: 'Attachment not found.', code: 'NOT_FOUND' } });
    const filePath = path.join(UPLOAD_DIR, path.basename(r.rows[0].storage_path));
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: { message: 'File no longer exists on disk.', code: 'NOT_FOUND' } });
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'finance.expense_receipt_downloaded', entityType: 'finance_expense', entityId: id, before: null, after: { attachment_id: attId } });
    res.setHeader('Content-Type', r.rows[0].mime_type || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Content-Disposition', 'inline');
    res.sendFile(filePath);
  } catch (err) { return internal(res, err, 'load the receipt'); }
});

// Other income: plain JSON (a reason replaces the receipt).
router.post('/other-income', requireRole(...FIN), async (req, res) => {
  try {
    const key = idempotencyKey(req);
    if (key === false) return res.status(400).json({ error: { message: 'Idempotency-Key must be 8-100 letters, digits, - or _.', code: 'VALIDATION' } });
    const r = await M.createMovement('income', req.user, req.body, null, { idempotencyKey: key });
    if (!r.ok) return apiFail(res, r);
    if (r.replay) return res.status(200).json({ data: decorate(r.data, req.user), replay: true });
    res.status(201).json({ data: decorate(r.data, req.user), warnings: r.warnings || [] });
  } catch (err) { return internal(res, err, 'record the income'); }
});
mountMovement('income', '/other-income');

// ---------------------------------------------------------------- adjustments (admin only)

router.post('/adjustments', requireRole(), async (req, res) => {
  try {
    const r = await M.createAdjustment(req.user, req.body);
    if (!r.ok) return apiFail(res, r);
    res.status(201).json({ data: r.data });
  } catch (err) { return internal(res, err, 'post the adjustment'); }
});

// ---------------------------------------------------------------- ledger

router.get('/ledger', requireRole(...READ), async (req, res) => {
  const pg = parsePaging(req.query);
  if (pg.error) return res.status(400).json({ error: { message: pg.error, code: 'VALIDATION' } });
  const pf = parseFilters(req.query, { withKind: true });
  if (pf.error) return res.status(400).json({ error: { message: pf.error, code: 'VALIDATION' } });
  try {
    const scope = await L.resolveScope(req.user);
    const { rows, total } = await L.listLedger(scope, pf.f, pg);
    res.json({ data: rows, meta: { page: pg.page, limit: pg.limit, total, total_pages: Math.max(1, Math.ceil(total / pg.limit)), balances: await L.balances(scope) } });
  } catch (err) { return internal(res, err, 'load the ledger'); }
});

router.get('/ledger/summary', requireRole(...READ), async (req, res) => {
  const rg = await R.resolveRange(req.query);
  if (rg.error) return res.status(400).json({ error: { message: rg.error, code: 'VALIDATION' } });
  try {
    res.json({ data: await L.ledgerSummary(await L.resolveScope(req.user), rg) });
  } catch (err) { return internal(res, err, 'load the ledger summary'); }
});

router.post('/ledger/backfill', requireRole(), async (req, res) => {
  try { res.json({ data: await L.backfillCashoutIncome(req.user) }); } catch (err) { return internal(res, err, 'backfill the ledger'); }
});

// Overview cards + 30-day trend (finance overview page and dashboard).
router.get('/overview', requireRole(...READ), async (req, res) => {
  try {
    const scope = await L.resolveScope(req.user);
    const today = await L.localToday();
    const ct = require('../lib/companyTime');
    const monthFrom = `${today.slice(0, 7)}-01`;
    const [month, trend, balances, pendE, pendI] = await Promise.all([
      L.ledgerSummary(scope, { from: monthFrom, to: today }),
      R.buildFinanceReport(scope, { from: ct.addDays(today, -29), to: today, group: 'day' }),
      L.balances(scope),
      pendingCount('finance_expenses', scope),
      pendingCount('finance_other_income', scope),
    ]);
    res.json({ data: {
      today, month_from: monthFrom, balances, month: month.currencies, month_converted_usd: month.converted_usd, rate_note: month.rate_note,
      awaiting_second: { expenses: pendE, other_income: pendI },
      trend: trend.periods.map((p) => ({ date: p.period_start, USD: p.currencies.USD, SLSH: p.currencies.SLSH })),
      dual_threshold_usd: await L.getDualThreshold(),
    } });
  } catch (err) { return internal(res, err, 'load the finance overview'); }
});

async function pendingCount(table, scope) {
  const params = [];
  const sw = L.scopeWhere(scope, 'm', params);
  const r = await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(m.amount_usd), 0) AS usd FROM ${table} m WHERE m.status = 'pending_second'${sw ? ` AND ${sw}` : ''}`, params);
  return { count: r.rows[0].n, amount_usd: L.r2(r.rows[0].usd) };
}

// ---------------------------------------------------------------- owner reports

async function loadReport(req, res) {
  const rg = await R.resolveRange(req.query);
  if (rg.error) { res.status(400).json({ error: { message: rg.error, code: 'VALIDATION' } }); return null; }
  const scope = await L.resolveScope(req.user);
  // The per-district breakdown is the owner's view (a district manager only
  // sees his own district anyway).
  const report = await R.buildFinanceReport(scope, rg, { withDistricts: req.user.role === 'admin' });
  return report;
}

router.get('/reports/finance', requireRole(...READ), async (req, res) => {
  try {
    const report = await loadReport(req, res);
    if (report) res.json({ data: report });
  } catch (err) { return internal(res, err, 'build the finance report'); }
});

router.get('/reports/finance/export.csv', requireRole(...READ), async (req, res) => {
  try {
    const report = await loadReport(req, res);
    if (!report) return;
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'report.export', entityType: 'report', entityId: null, before: null, after: { category: 'finance', format: 'csv', from: report.from, to: report.to, group: report.group } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="finance-${report.from}_${report.to}.csv"`);
    res.send(R.reportToCsv(report));
  } catch (err) { return internal(res, err, 'export the finance report'); }
});

router.get('/reports/finance/document.docx', requireRole(...READ), async (req, res) => {
  try {
    const report = await loadReport(req, res);
    if (!report) return;
    const buffer = await buildFinanceReportDocx(report, { generatedBy: req.user.username });
    await logAudit({ actorId: req.user.id, actorUsername: req.user.username, action: 'report.export', entityType: 'report', entityId: null, before: null, after: { category: 'finance', format: 'docx', from: report.from, to: report.to, group: report.group } });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="finance-${report.from}_${report.to}.docx"`);
    res.send(buffer);
  } catch (err) { return internal(res, err, 'generate the finance document'); }
});

module.exports = router;
