// Collector money chain, phase 6 — complaints escalation.
//
// Owner rule: the Cashier / Group leader handles the complaints of the
// customers in HIS Sub Zones and REPORTS (escalates) one to the district
// manager (gudoomiye), who is notified, then resolves it or returns it to
// the leader with a note.
//
// State machine (the legacy linear one plus 'escalated'):
//   pending ──▶ in_progress ──▶ resolved ──▶ closed          (management closes)
//        └──────────┴──▶ escalated ──▶ resolved               (manager resolves, note required)
//                              └──▶ back to where it was      (manager returns, note required)
// The leader may add notes, start progress, resolve (with a note) and
// escalate; he can NEVER close, and an escalated complaint is locked for
// him until the manager returns it (maker-checker: whoever escalates is not
// the one who decides it). Everything here is fail closed on scope and runs
// in ONE transaction: row lock, change, timeline event, audit, notifications.
const { pool } = require('../db');
const { resolveScopedZoneId } = require('./zoneScope');
const { resolveCashierScope } = require('./cashierScope');
const { createStaffNotification, bilingual } = require('./staffNotifications');
const { getTimezone, localParts } = require('./autoBilling');
const {
  NOTE_MIN, NOTE_MAX, STATUSES, scopeClauses, auditTx, addEvent, applyStatusTransition,
} = require('./complaintsService');

const roleOf = (u) => String((u && u.role) || '').toLowerCase();
const fail = (status, code, message) => ({ ok: false, status, error: { code, message } });
const GENERAL_NOTE_MIN = 3;
const GENERAL_NOTE_MAX = 1000;
const STALE_ESCALATION_HOURS = 48;
const ZONE_SCOPED_ROLES = ['gudoomiye', 'zone_accountant'];

// Which complaints may the caller read / act on:
//   { denied: true }                        any other role
//   { zoneId: null, routeIds: null }        admin / head_of_cashiers (company)
//   { zoneId: <id|-1>, routeIds: null }     gudoomiye / zone_accountant (district; -1 = no zone, matches nothing)
//   { zoneId: <id|null>, routeIds: [..] }   cashier: customers of his Sub Zones only ([] = nothing)
async function resolveComplaintScope(user) {
  const role = roleOf(user);
  if (role === 'admin' || role === 'head_of_cashiers') return { zoneId: null, routeIds: null, denied: false };
  if (ZONE_SCOPED_ROLES.includes(role)) return { zoneId: await resolveScopedZoneId(user, { scopedRoles: ZONE_SCOPED_ROLES }), routeIds: null, denied: false };
  if (role === 'cashier') {
    const s = await resolveCashierScope(user);
    return { zoneId: s.zoneId, routeIds: s.routeIds, denied: false };
  }
  return { zoneId: null, routeIds: null, denied: true };
}

// Validates a free-text note. Returns { value } or { error }.
function cleanNote(raw, { min = NOTE_MIN, max = NOTE_MAX } = {}) {
  if (typeof raw !== 'string') return { error: `A note of ${min}-${max} characters is required.` };
  const value = raw.trim();
  if (value.length < min || value.length > max) return { error: `A note of ${min}-${max} characters is required.` };
  return { value };
}

// Loads + row-locks one complaint inside the caller's transaction, applying
// the caller's scope. A complaint outside the scope is indistinguishable
// from a missing one (null -> 404).
async function lockInScope(conn, complaintId, scope) {
  const params = [complaintId];
  const clauses = ['c.id = $1', ...scopeClauses(params, scope)];
  const r = await conn.query(
    `SELECT c.*, cust.zone_id AS customer_zone_id, cust.name AS customer_name, cust.customer_number
     FROM complaints c JOIN customers cust ON cust.id = c.customer_id
     WHERE ${clauses.join(' AND ')} FOR UPDATE OF c`, params);
  return r.rows[0] || null;
}

async function withTx(fn) {
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    const out = await fn(conn);
    if (out && out.ok === false) { await conn.query('ROLLBACK'); return out; }
    await conn.query('COMMIT');
    return out;
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

const actorOf = (user) => ({ id: user.id, username: user.username, role: roleOf(user) });

async function districtManagersAndAdmins(conn, zoneId, exceptUserId) {
  const r = await conn.query(
    `SELECT DISTINCT u.id FROM v2_users u
     WHERE u.is_active = TRUE AND (
       u.role = 'admin'
       OR (u.role = 'gudoomiye' AND $1::int IS NOT NULL AND u.zone IN (SELECT z.name FROM zones z WHERE z.id = $1)))
     ORDER BY u.id`, [zoneId]);
  return r.rows.map((x) => x.id).filter((id) => Number(id) !== Number(exceptUserId));
}

// ---------------------------------------------------------------------
// Escalate: cashier (in scope) or admin. Only from pending / in_progress.
// ---------------------------------------------------------------------
async function escalateComplaint({ user, complaintId, note }) {
  const n = cleanNote(note);
  if (n.error) return fail(400, 'VALIDATION', n.error);
  const scope = await resolveComplaintScope(user);
  if (scope.denied) return fail(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  return withTx(async (conn) => {
    const row = await lockInScope(conn, complaintId, scope);
    if (!row) return fail(404, 'NOT_FOUND', 'Complaint not found.');
    if (row.status === 'escalated') return fail(409, 'ALREADY_ESCALATED', 'This complaint has already been escalated.');
    if (!['pending', 'in_progress'].includes(row.status)) return fail(409, 'INVALID_STATE', `A ${row.status} complaint cannot be escalated.`);
    const updated = (await conn.query(
      `UPDATE complaints SET status = 'escalated', status_before_escalation = $2, escalated_by = $3, escalated_at = NOW(),
         escalation_note = $4, escalation_count = escalation_count + 1,
         returned_by = NULL, returned_at = NULL, return_note = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`, [row.id, row.status, user.id, n.value])).rows[0];
    const actor = actorOf(user);
    await addEvent(conn, { complaintId: row.id, type: 'escalated', actor, from: row.status, to: 'escalated', note: n.value });
    await auditTx(conn, {
      actor, action: 'complaint.escalated', entityId: row.id,
      before: { status: row.status }, after: { status: 'escalated', escalation_note: n.value, escalated_by: user.id },
    });
    const who = user.username || `#${user.id}`;
    for (const rid of await districtManagersAndAdmins(conn, row.customer_zone_id, user.id)) {
      await createStaffNotification({
        recipientId: rid, eventType: 'complaint.escalated', entityType: 'complaint', entityId: row.id,
        title: bilingual(`Cabasho la gudbiyay: ${row.title}`, `Complaint escalated: ${row.title}`),
        body: bilingual(
          `${who} ayaa kuu gudbiyay cabashada ${row.customer_name} (${row.customer_number}). Fiiri oo xalli ama dib ugu celi.`,
          `${who} escalated the complaint of ${row.customer_name} (${row.customer_number}) to you. Resolve it or return it to the leader.`),
      }, conn);
    }
    return { ok: true, data: updated };
  });
}

// ---------------------------------------------------------------------
// Return to the leader: gudoomiye (own district) or admin. Only from escalated.
// ---------------------------------------------------------------------
async function returnComplaint({ user, complaintId, note }) {
  const n = cleanNote(note);
  if (n.error) return fail(400, 'VALIDATION', n.error);
  const scope = await resolveComplaintScope(user);
  if (scope.denied || scope.routeIds !== null) return fail(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  return withTx(async (conn) => {
    const row = await lockInScope(conn, complaintId, scope);
    if (!row) return fail(404, 'NOT_FOUND', 'Complaint not found.');
    if (row.status !== 'escalated') return fail(409, 'NOT_ESCALATED', 'Only an escalated complaint can be returned to the leader.');
    const back = ['pending', 'in_progress'].includes(row.status_before_escalation) ? row.status_before_escalation : 'in_progress';
    const updated = (await conn.query(
      `UPDATE complaints SET status = $2, returned_by = $3, returned_at = NOW(), return_note = $4, updated_at = NOW()
       WHERE id = $1 RETURNING *`, [row.id, back, user.id, n.value])).rows[0];
    const actor = actorOf(user);
    await addEvent(conn, { complaintId: row.id, type: 'returned', actor, from: 'escalated', to: back, note: n.value });
    await auditTx(conn, {
      actor, action: 'complaint.returned', entityId: row.id,
      before: { status: 'escalated' }, after: { status: back, return_note: n.value, returned_by: user.id },
    });
    if (row.escalated_by) {
      const leader = (await conn.query('SELECT id FROM v2_users WHERE id = $1 AND is_active = TRUE', [row.escalated_by])).rows[0];
      if (leader && Number(leader.id) !== Number(user.id)) {
        await createStaffNotification({
          recipientId: leader.id, eventType: 'complaint.returned', entityType: 'complaint', entityId: row.id,
          title: bilingual(`Cabasho dib laguugu celiyay: ${row.title}`, `Complaint returned to you: ${row.title}`),
          body: bilingual(`Maareyuhu wuxuu dib kuugu celiyay cabashada ${row.customer_name}: ${n.value}`, `The manager returned the complaint of ${row.customer_name}: ${n.value}`),
        }, conn);
      }
    }
    return { ok: true, data: updated };
  });
}

// ---------------------------------------------------------------------
// Notes: any staff role that may act on the complaint (cashier in scope,
// gudoomiye in district, admin). Not on a resolved / closed complaint.
// ---------------------------------------------------------------------
async function addComplaintNote({ user, complaintId, note }) {
  const n = cleanNote(note, { min: GENERAL_NOTE_MIN, max: GENERAL_NOTE_MAX });
  if (n.error) return fail(400, 'VALIDATION', n.error);
  const scope = await resolveComplaintScope(user);
  if (scope.denied || !['admin', 'gudoomiye', 'cashier'].includes(roleOf(user))) return fail(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  return withTx(async (conn) => {
    const row = await lockInScope(conn, complaintId, scope);
    if (!row) return fail(404, 'NOT_FOUND', 'Complaint not found.');
    if (['resolved', 'closed'].includes(row.status)) return fail(409, 'INVALID_STATE', `A ${row.status} complaint cannot take new notes.`);
    const actor = actorOf(user);
    await addEvent(conn, { complaintId: row.id, type: 'note', actor, from: row.status, to: row.status, note: n.value });
    await conn.query('UPDATE complaints SET updated_at = NOW() WHERE id = $1', [row.id]);
    await auditTx(conn, { actor, action: 'complaint.note_added', entityId: row.id, after: { note: n.value } });
    return { ok: true, data: { complaint_id: row.id, status: row.status } };
  });
}

// ---------------------------------------------------------------------
// The leader's own status updates: pending -> in_progress, in_progress ->
// resolved (resolution note required). Never closed, never on an escalated
// complaint. Cashier in scope or admin.
// ---------------------------------------------------------------------
async function leaderProgress({ user, complaintId, status, note }) {
  if (!['in_progress', 'resolved'].includes(status)) return fail(400, 'VALIDATION', 'status must be in_progress or resolved.');
  let cleaned = null;
  if (status === 'resolved' || note !== undefined && note !== null && note !== '') {
    const n = cleanNote(note);
    if (n.error) return fail(400, 'VALIDATION', n.error);
    cleaned = n.value;
  }
  const scope = await resolveComplaintScope(user);
  if (scope.denied || !['admin', 'cashier'].includes(roleOf(user))) return fail(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
  return withTx(async (conn) => {
    const row = await lockInScope(conn, complaintId, scope);
    if (!row) return fail(404, 'NOT_FOUND', 'Complaint not found.');
    if (row.status === 'escalated') return fail(409, 'ESCALATED_LOCKED', 'This complaint was escalated to the manager; only he can resolve it or return it.');
    const legal = status === 'in_progress' ? row.status === 'pending' : row.status === 'in_progress';
    if (!legal) return fail(409, 'INVALID_STATE', `Cannot move a ${row.status} complaint to ${status}.`);
    const out = await applyStatusTransition(conn, { complaint: row, newStatus: status, actor: actorOf(user), note: cleaned });
    return { ok: true, data: out.data };
  });
}

// Open items waiting on the caller, for the sidebar badge:
//   gudoomiye / admin / zone_accountant / head: escalated complaints in scope
//   cashier: complaints of his Sub Zones still open (pending / in progress)
async function complaintCounts(user) {
  const scope = await resolveComplaintScope(user);
  if (scope.denied) return { kind: 'none', count: 0 };
  const params = [];
  const clauses = scopeClauses(params, scope);
  const isLeader = roleOf(user) === 'cashier';
  params.push(isLeader ? ['pending', 'in_progress'] : ['escalated']);
  clauses.push(`c.status = ANY($${params.length}::text[])`);
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n FROM complaints c JOIN customers cust ON cust.id = c.customer_id WHERE ${clauses.join(' AND ')}`, params);
  return { kind: isLeader ? 'open' : 'escalated', count: r.rows[0].n };
}

// ---------------------------------------------------------------------
// Monitor: an escalated complaint untouched for STALE_ESCALATION_HOURS
// alerts every active admin, once per company-local day per complaint.
// ---------------------------------------------------------------------
async function checkStaleEscalations(now = new Date()) {
  const today = localParts(now, await getTimezone()).date;
  await pool.query('DELETE FROM complaint_alerts_sent WHERE for_date < $1::date - 60', [today]);
  const stale = (await pool.query(
    `SELECT c.id, c.title, c.updated_at, cust.name AS customer_name, cust.customer_number
     FROM complaints c JOIN customers cust ON cust.id = c.customer_id
     WHERE c.status = 'escalated' AND c.updated_at < $1::timestamptz - make_interval(hours => $2)
     ORDER BY c.id`, [now.toISOString(), STALE_ESCALATION_HOURS])).rows;
  const admins = (await pool.query(`SELECT id FROM v2_users WHERE is_active = TRUE AND role = 'admin' ORDER BY id`)).rows.map((x) => x.id);
  let sent = 0;
  for (const c of stale) {
    const claimed = await pool.query(
      `INSERT INTO complaint_alerts_sent (kind, ref_id, for_date) VALUES ('escalation_stale', $1, $2)
       ON CONFLICT (kind, ref_id, for_date) DO NOTHING RETURNING id`, [c.id, today]);
    if (!claimed.rows.length) continue;
    let delivered = 0;
    for (const id of admins) {
      try {
        await createStaffNotification({
          recipientId: id, eventType: 'complaint.escalation_stale', entityType: 'complaint', entityId: c.id,
          title: bilingual(`Cabasho la gudbiyay oo aan la taaban in ka badan ${STALE_ESCALATION_HOURS} saac: ${c.title}`, `Escalated complaint untouched for over ${STALE_ESCALATION_HOURS} h: ${c.title}`),
          body: bilingual(`Cabashada ${c.customer_name} (${c.customer_number}) weli waxay sugaysaa go'aanka maareeyaha.`, `The complaint of ${c.customer_name} (${c.customer_number}) is still waiting for the manager's decision.`),
        });
        delivered += 1;
      } catch (e) { console.error('complaint escalation alert failed:', e && e.message); }
    }
    // Nothing delivered: free the slot so the next hourly run retries.
    if (admins.length > 0 && delivered === 0) {
      await pool.query(`DELETE FROM complaint_alerts_sent WHERE kind = 'escalation_stale' AND ref_id = $1 AND for_date = $2`, [c.id, today]);
      continue;
    }
    sent += 1;
  }
  return { stale: stale.length, sent };
}

function startMonitor() {
  if (process.env.COMPLAINT_MONITOR === 'off') return null;
  const safe = () => checkStaleEscalations().catch((e) => console.error('complaint monitor tick failed:', e && e.message));
  const first = setTimeout(safe, 3 * 60 * 1000);
  const timer = setInterval(safe, 60 * 60 * 1000);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return { first, timer };
}

module.exports = {
  STATUSES, GENERAL_NOTE_MIN, GENERAL_NOTE_MAX, STALE_ESCALATION_HOURS,
  resolveComplaintScope, cleanNote, escalateComplaint, returnComplaint, addComplaintNote, leaderProgress,
  complaintCounts, checkStaleEscalations, startMonitor,
};
