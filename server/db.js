const { Pool, types } = require('pg');

// pg's default DATE (OID 1082) parser returns a JS Date object at
// local-timezone midnight, which then serializes to a UTC ISO string that
// is off by a day whenever the server's local timezone is ahead of UTC
// (this host runs EAT, UTC+3) — a real date field (e.g. "2026-12-31")
// silently became "2026-12-30T21:00:00.000Z" in every API response. Found
// during Phase 3 Module 4 QA (trucks' insurance/registration/road_tax
// expiry dates), but this is a driver-level fix — it also silently
// affected Employees' join_date and any future DATE column, not just
// Trucks. Returning the raw "YYYY-MM-DD" string instead of a Date object
// is correct for every current use (no time-of-day is ever stored) and
// matches what the frontend's plain <input type="date"> already expects.
types.setTypeParser(1082, (val) => val);

// Timezone robustness (risk fix 9). Every naive TIMESTAMP column in this
// schema (created_at DEFAULT CURRENT_TIMESTAMP, NOW() writes, ...) is
// written in the DB SESSION timezone, and a lot of SQL reads them back as
// UTC ("col AT TIME ZONE 'UTC' AT TIME ZONE <company tz>"). Production
// already runs UTC sessions; a dev/QA host whose Postgres default is e.g.
// Africa/Nairobi silently stored local wall time instead, so date maths
// drifted by the UTC offset (late-evening "today" and per-day reports).
// Every pool session is therefore forced to UTC (startup option + a
// connect hook as a second guard), and the Node side is made to agree
// regardless of the process TZ: JS Date parameters are serialized as UTC
// and naive TIMESTAMP values (OID 1114) are parsed as UTC instants. On a
// host whose Node TZ is already UTC (production) both are no-ops.
const SESSION_TIMEZONE = 'UTC';
require('pg').defaults.parseInputDatesAsUTC = true;
types.setTypeParser(1114, (val) => {
  const d = new Date(val.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? val : d;
});

// Production Readiness (T) — O-6, Implementation Spec §4. V2 previously had
// NO SSL/TLS support at all, unlike the reference backend (whose own
// db.js has a conditional SSL block keyed on the host string containing
// "supabase" — real evidence production/staging is managed-PostgreSQL-
// hosted). Deliberately NOT copying the reference backend's own default:
// its `rejectUnauthorized: false` is a silent, always-on verification
// weakening; DB_SSL_REJECT_UNAUTHORIZED here defaults to true (verified
// certificates) — an explicit, visible, per-environment opt-out is
// required to weaken it, never a blanket default. DB_SSL is opt-in
// (default false) so local dev/QA (`gurmad_v2_db`/`gurmad_v2_qa_ref`,
// local Postgres, no TLS) are completely unaffected — zero behavior
// change there, confirmed by this flag defaulting off.
//
// Hardening fix: DB_SSL was previously parsed as a strict `=== 'true'`
// check — any operator typo (DB_SSL=TRUE, DB_SSL=1, DB_SSL=yes) silently
// evaluated to false, disabling SSL with zero warning. That is exactly
// the "no silent downgrade" principle this whole feature exists to
// enforce, now applied to the env var itself, not just the connection
// behavior: an unrecognized non-empty DB_SSL value now refuses to start
// (fail loudly) rather than silently proceeding unencrypted. Only the
// canonical values "true"/"false" (case-insensitive) or an unset/empty
// var are accepted silently.
const rawDbSsl = (process.env.DB_SSL || '').trim().toLowerCase();
if (rawDbSsl && rawDbSsl !== 'true' && rawDbSsl !== 'false') {
  console.error(`FATAL: DB_SSL is set to an unrecognized value ("${process.env.DB_SSL}"). Use "true" or "false" explicitly — refusing to guess and silently disable SSL.`);
  process.exit(1);
}
const useSsl = rawDbSsl === 'true';
const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: useSsl
    ? {
        rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
        ca: process.env.DB_SSL_CA || undefined,
      }
    : false,
  options: `-c timezone=${SESSION_TIMEZONE}`,
});

// Second guard, checked once at boot (index.js): a pooler that drops startup
// options (e.g. pgbouncer in transaction mode) would leave sessions in the
// server default — logged loudly. (A per-connection `SET TIME ZONE` hook was
// dropped: issuing a query from pg's 'connect' event races the caller's
// first query, which pg deprecates.)
async function verifySessionTimezone() {
  const tz = (await pool.query('SHOW timezone')).rows[0].TimeZone;
  if (tz !== SESSION_TIMEZONE) console.error(`FATAL: DB sessions run in "${tz}", expected ${SESSION_TIMEZONE} — the startup option was not applied (connection pooler?).`);
  return tz;
}

// Boot-time notice (read-only): if the server's own default timezone is not
// UTC, timestamps written by a version before risk fix 9 were stored in that
// timezone. Logged once so an operator can tell; nothing is rewritten.
async function checkServerDefaultTimezone() {
  const { Client } = require('pg');
  const c = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432), database: process.env.DB_NAME,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    ssl: useSsl ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false', ca: process.env.DB_SSL_CA || undefined } : false,
  });
  try {
    await c.connect();
    const tz = (await c.query('SHOW timezone')).rows[0].TimeZone;
    if (!['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Zulu', 'UCT', 'Universal'].includes(tz)) {
      console.warn(`[db] NOTE: the database server default timezone is "${tz}". All V2 sessions now run in UTC; naive timestamps written by older builds on this database were stored as ${tz} wall time.`);
    }
    return tz;
  } catch (e) {
    return null;
  } finally {
    await c.end().catch(() => {});
  }
}

// Fail loudly on a real connection error (bad certificate, unreachable
// host, handshake failure) rather than letting it surface only as a
// mysterious query-time failure later — matches the existing
// JWT_SECRET-missing pattern (middleware/auth.js): refuse to run in a
// broken state rather than silently degrading. This does NOT retry or
// fall back to an unencrypted connection under any circumstance — `pg`
// itself does not silently downgrade a configured SSL connection, and
// this handler does not introduce one.
pool.on('error', (err) => {
  console.error('FATAL: unexpected database pool error.', err.message);
});

// V2 database rule: do not blindly copy the current schema. This is the
// V2 implementation target, designed fresh per Database_Architecture_AsBuilt.md
// V2 Required Additions. Idempotent, same style as the reference backend's
// own runMigrations() convention.
async function runMigrations() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS zones (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      zone_code VARCHAR(50) UNIQUE NOT NULL,
      sub_zone VARCHAR(100),
      area VARCHAR(100),
      coordinates JSONB,
      collection_days JSONB,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS v2_audit_log (
      id SERIAL PRIMARY KEY,
      actor_id INTEGER,
      actor_username VARCHAR(50),
      action VARCHAR(50) NOT NULL,
      entity_type VARCHAR(50) NOT NULL,
      entity_id INTEGER,
      before_data JSONB,
      after_data JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Approved V2 zone set (DR-2/DR-3): exactly these two operational zones.
  // ON CONFLICT on zone_code makes this safe to run on every boot.
  await pool.query(`
    INSERT INTO zones (name, zone_code, status)
    VALUES ('Farah Omar', 'FARAH-OMAR', 'active'),
           ('Sheekh Bashiir', 'SHEEKH-BASHIIR', 'active')
    ON CONFLICT (zone_code) DO NOTHING;
  `);

  // Phase 3 Module 2 — Customer Master Data.
  // customer_number is a human-facing business identifier — auto-generated,
  // editable, unique — NEVER the relational key. Every FK elsewhere must
  // reference customers.id (see Discovery §3-6/§9/§24).
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS customer_number_seq START 1;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS customers (
      id SERIAL PRIMARY KEY,
      customer_number VARCHAR(20) UNIQUE NOT NULL,
      customer_type VARCHAR(20) NOT NULL DEFAULT 'residential' CHECK (customer_type IN ('residential', 'commercial')),
      name VARCHAR(100) NOT NULL,
      business_name VARCHAR(150),
      phone VARCHAR(20) NOT NULL,
      alternate_phone VARCHAR(20),
      whatsapp VARCHAR(20),
      email VARCHAR(150),
      address_line VARCHAR(200),
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE RESTRICT,
      sub_zone VARCHAR(100),
      lat NUMERIC,
      lng NUMERIC,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'archived')),
      commercial_shift VARCHAR(10) CHECK (commercial_shift IN ('day', 'night')),
      collection_frequency VARCHAR(50),
      collection_mode VARCHAR(50),
      fee NUMERIC,
      notes TEXT,
      registered_by INTEGER,
      registered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_zone_id ON customers(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_status ON customers(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_customer_type ON customers(customer_type);`);
  // Case-insensitive lookup for the duplicate-warning check (§13/OD-2).
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);`);

  // Phase 3 Module 3 — Employees (Staff Master Data).
  //
  // employees.user_id: OD-2 approved this as "a proper FK to users.id" — but
  // `users` lives in the reference T2.8-F backend's OWN database (a separate
  // service/DB by Foundation-phase design; see Phase_1 Foundation plan), not
  // in this V2 database. Postgres cannot enforce a real FK across databases.
  // Discovered and reported, not silently worked around: this column is a
  // plain nullable INTEGER with a UNIQUE constraint (real one-to-one
  // enforcement, DB-level, within this database) and app-level format
  // validation only — existence-checking against the actual users table is
  // deferred (would require either a new cross-service HTTP call out to the
  // reference backend, or database consolidation — both are Users/Auth
  // redesign decisions explicitly out of scope for this checkpoint).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS employees (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      job_role VARCHAR(100),
      employee_type VARCHAR(20) NOT NULL DEFAULT 'other' CHECK (employee_type IN ('collector', 'driver', 'office', 'other')),
      collector_type VARCHAR(20) CHECK (collector_type IN ('residential', 'commercial')),
      commercial_shift VARCHAR(10) CHECK (commercial_shift IN ('day', 'night')),
      phone VARCHAR(20) NOT NULL,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'on_leave', 'suspended', 'archived')),
      salary NUMERIC,
      join_date DATE,
      photo VARCHAR(255),
      id_document VARCHAR(255),
      guarantor_name VARCHAR(100),
      guarantor_phone VARCHAR(20),
      notes TEXT,
      user_id INTEGER UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_employees_zone_id ON employees(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_employees_status ON employees(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_employees_employee_type ON employees(employee_type);`);

  // User-requested widening (Phase 10): 'cashier' and 'head_of_cashiers'
  // added to employee_type — both already exist as login roles
  // (middleware/auth.js's own role vocabulary) but had no matching
  // employee_type value, so a cashier/head-of-cashiers staff member could
  // never be correctly classified in the Employees directory (only
  // collector/driver/office/other existed). Purely additive — every
  // existing row's employee_type value is still valid under the widened
  // list, nothing is dropped or renamed, so this is safe to run against
  // a database that already has employees rows. DROP+ADD (not a plain
  // ALTER ... ADD CHECK, since Postgres offers no "ALTER CHECK" — the
  // standard idiom) is idempotent: re-running this on a server restart
  // drops the constraint (a no-op if already widened, since dropping and
  // recreating the identical definition changes nothing observable) and
  // recreates it, never loses data either way.
  await pool.query(`ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_employee_type_check;`);
  await pool.query(`ALTER TABLE employees ADD CONSTRAINT employees_employee_type_check CHECK (employee_type IN ('collector', 'driver', 'office', 'cashier', 'head_of_cashiers', 'other'));`);

  // Phase 3 Module 4 — Trucks (Fleet Master Data).
  // driver_id/collector_id are real FKs to the now-authoritative employees
  // table (Module 3, closed) — ON DELETE RESTRICT is safe since employees
  // has no delete path either (archive-only, same pattern). Cross-field
  // validation that driver_id actually points at an employee_type='driver'
  // row (and collector_id at 'collector') is enforced at the application
  // layer in routes/trucks.js — not expressible as a plain CHECK constraint
  // since it requires a join, same reasoning already applied to Employees'
  // own collector_type/commercial_shift cross-validation.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS trucks (
      id SERIAL PRIMARY KEY,
      plate_number VARCHAR(50) UNIQUE NOT NULL,
      model VARCHAR(100),
      capacity INTEGER,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      driver_id INTEGER REFERENCES employees(id) ON DELETE RESTRICT,
      collector_id INTEGER REFERENCES employees(id) ON DELETE RESTRICT,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive', 'retired')),
      insurance_expiry DATE,
      registration_expiry DATE,
      road_tax_expiry DATE,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_trucks_zone_id ON trucks(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_trucks_status ON trucks(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_trucks_driver_id ON trucks(driver_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_trucks_collector_id ON trucks(collector_id);`);

  // Module 5 final review: the smallest isolated authorization mechanism
  // for cross-zone Reschedule, per explicit instruction NOT to migrate the
  // global RBAC architecture (checkRole vs requirePermission) in this
  // checkpoint. One additive, narrowly-scoped boolean column on the
  // already-frozen employees table (ALTER TABLE, not touching Module 3's
  // own CREATE TABLE block) — default false for everyone, meaning nobody
  // can cross-zone-reschedule unless explicitly granted. Admin is
  // unaffected (already zone-unrestricted by construction). This is a
  // permission specific to one operation, not a new general permission
  // catalog/engine.
  await pool.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS can_reschedule_cross_zone BOOLEAN NOT NULL DEFAULT false;`);

  // Phase 3 Module 5 — Collection Operations (Cycles / Batches / Batch
  // Customers / Tasks / Task Resources). Target model is the current
  // system's newer batches/task_resources shape (OD-approved) — the older
  // tasks/task_customers table in the CURRENT system is legacy and lives in
  // a completely separate database/service; V2 never writes to it (see
  // routes/collectionOps.js header comment for the full legacy-dual-write
  // audit finding).
  //
  // Lifecycle vocabulary is reused verbatim from the current system's own
  // proven values, not invented: batches.status (Draft/Assigned/In
  // Progress/Partially Completed/Completed/Cancelled, lowercased+
  // underscored for V2 convention), batch_customers.status (Pending/
  // Serviced/Missed/Skipped/Rescheduled), tasks.status (Pending/In
  // Progress/Completed — the only 3 values the current system's own
  // PUT /api/tasks/:id/status route actually uses).
  //
  // collection_cycles keeps the current system's plain is_active boolean
  // rather than introducing a new status enum — a cycle has exactly two
  // real states (open/closed) today and "closing a cycle" is already a
  // named action; formalizing that into a two-value CHECK would be
  // renaming, not new vocabulary, but the boolean is kept as-is to stay
  // maximally faithful to the proven current behavior per instruction.
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS batch_number_seq;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS collection_cycles (
      id SERIAL PRIMARY KEY,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE RESTRICT,
      cycle_type VARCHAR(20) NOT NULL CHECK (cycle_type IN ('monthly', 'weekly', 'custom')),
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cycles_zone_id ON collection_cycles(zone_id);`);

  // DR-7: a batch is either all-Residential or all-Commercial (with a
  // shift) — customer_type/commercial_shift live on the batch, the same
  // "operation-level classification" pattern DR-7's own approved design
  // describes ("a batch is built as either all-Residential or all-
  // Commercial"). This is what assignment-time and task-start validation
  // check a collector's employee record against.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS batches (
      id SERIAL PRIMARY KEY,
      batch_code VARCHAR(50) UNIQUE NOT NULL,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE RESTRICT,
      cycle_id INTEGER NOT NULL REFERENCES collection_cycles(id) ON DELETE RESTRICT,
      batch_number INTEGER NOT NULL,
      customer_type VARCHAR(20) NOT NULL DEFAULT 'residential' CHECK (customer_type IN ('residential', 'commercial')),
      commercial_shift VARCHAR(10) CHECK (commercial_shift IN ('day', 'night')),
      start_date DATE NOT NULL,
      end_date DATE,
      total_customers INTEGER NOT NULL DEFAULT 0,
      status VARCHAR(30) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'assigned', 'in_progress', 'partially_completed', 'completed', 'cancelled')),
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      assigned_at TIMESTAMP,
      started_at TIMESTAMP,
      completed_at TIMESTAMP,
      cancelled_at TIMESTAMP,
      cancelled_reason TEXT,
      notes TEXT
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batches_zone_id ON batches(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batches_cycle_id ON batches(cycle_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batches_status ON batches(status);`);
  // Operational Calendar — Implementation Spec §14. The one approved index:
  // supports the calendar's own zone-scoped date-range overlap query
  // (zone_id equality + start_date/end_date range scan in one traversal).
  // Additive, idempotent, zero existing index touched.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batches_zone_date_range ON batches(zone_id, start_date, end_date);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS batch_customers (
      id SERIAL PRIMARY KEY,
      batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE RESTRICT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'serviced', 'missed', 'skipped', 'rescheduled')),
      rescheduled_to_batch_id INTEGER REFERENCES batches(id),
      status_reason VARCHAR(255),
      status_note TEXT,
      status_photo VARCHAR(255),
      status_lat NUMERIC(10,8),
      status_lng NUMERIC(11,8),
      status_at TIMESTAMP,
      added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (customer_id, batch_id),
      CONSTRAINT rescheduled_needs_target CHECK (status != 'rescheduled' OR rescheduled_to_batch_id IS NOT NULL)
    );
  `);
  // Preserved verbatim from the current system: the partial unique index
  // that is the real enforcement of "a customer can't be Pending in two
  // open batches at once" (the plain UNIQUE above only stops the same
  // customer being added twice to the SAME batch).
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_batch_per_customer
      ON batch_customers (customer_id)
      WHERE status = 'pending';
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batch_customers_batch_id ON batch_customers(batch_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batch_customers_customer_id ON batch_customers(customer_id);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY,
      batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE RESTRICT,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed')),
      scheduled_at TIMESTAMP,
      started_at TIMESTAMP,
      completed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_tasks_batch_id ON tasks(batch_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);`);

  // task_resources.resource_id is a POLYMORPHIC reference (OD-1, approved):
  // resource_type='collector'|'driver' -> employees.id,
  // resource_type='truck' -> trucks.id,
  // resource_type='cashier' -> users.id (reference-only, same cross-
  // database limitation as employees.user_id — users lives in the
  // reference backend's own database).
  // Postgres cannot express a conditional FK, so this column carries NO
  // database-level FK constraint — existence/type/eligibility are enforced
  // entirely at the application layer in routes/collectionOps.js. This is
  // a deliberate, documented limitation (OD-1), not an oversight.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_resources (
      id SERIAL PRIMARY KEY,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      resource_type VARCHAR(20) NOT NULL CHECK (resource_type IN ('collector', 'driver', 'truck', 'cashier')),
      resource_id INTEGER NOT NULL,
      role_note VARCHAR(100),
      assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (task_id, resource_type, resource_id)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_task_resources_task_id ON task_resources(task_id);`);

  // Append-only ledger — never UPDATEd or DELETEd, preserved verbatim from
  // the current system's own design.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS task_resource_history (
      id SERIAL PRIMARY KEY,
      task_id INTEGER NOT NULL REFERENCES tasks(id),
      resource_type VARCHAR(20) NOT NULL,
      resource_id INTEGER NOT NULL,
      action VARCHAR(20) NOT NULL CHECK (action IN ('assigned', 'removed')),
      reason TEXT,
      performed_by INTEGER,
      performed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_task_resource_history_task_id ON task_resource_history(task_id);`);

  // Computed, not stored — avoids a stored percentage silently drifting
  // from the real counts. Preserved verbatim from the current system.
  await pool.query(`
    CREATE OR REPLACE VIEW batch_progress AS
    SELECT
      b.id AS batch_id,
      COUNT(bc.id) AS total,
      COUNT(bc.id) FILTER (WHERE bc.status = 'serviced')    AS serviced,
      COUNT(bc.id) FILTER (WHERE bc.status = 'missed')      AS missed,
      COUNT(bc.id) FILTER (WHERE bc.status = 'skipped')     AS skipped,
      COUNT(bc.id) FILTER (WHERE bc.status = 'rescheduled') AS rescheduled,
      COUNT(bc.id) FILTER (WHERE bc.status = 'pending')     AS pending,
      ROUND(100.0 * COUNT(bc.id) FILTER (WHERE bc.status = 'serviced') / NULLIF(COUNT(bc.id), 0), 1) AS percent_complete
    FROM batches b
    LEFT JOIN batch_customers bc ON bc.batch_id = b.id
    GROUP BY b.id;
  `);

  // ============================================================
  // Phase 3 Module 6 — Financial Billing Foundation (Invoices /
  // Billing-Payments / Debts / Exchange Rates). Approved via
  // Phase3_Module06_FinancialBilling_Implementation_Spec.md.
  // All additive — zero changes to any Zones/Customers/Employees/
  // Trucks/Collection Operations table (Modules 1-5, CLOSED).
  // ============================================================

  // 1. exchange_rates — append-only rate history (OD-3). Never
  // UPDATEd or DELETEd by any route; history is guaranteed by
  // construction, matching task_resource_history's own precedent.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS exchange_rates (
      id SERIAL PRIMARY KEY,
      rate NUMERIC NOT NULL CHECK (rate > 0),
      effective_from TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      set_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_exchange_rates_effective_from ON exchange_rates(effective_from DESC);`);
  // Seed exactly one baseline rate if none exists yet — otherwise the
  // first SLSH payment anyone attempts has nothing to reference.
  // Matches the reference system's own bootstrap default (11000).
  await pool.query(`
    INSERT INTO exchange_rates (rate, effective_from, set_by)
    SELECT 11000, CURRENT_TIMESTAMP, 0
    WHERE NOT EXISTS (SELECT 1 FROM exchange_rates);
  `);

  // 2. invoices — the financial document/obligation (OD-2, OD-6).
  // `status` is a CACHED, recomputed-on-every-payment-write column —
  // the ONLY code path allowed to write it is
  // lib/financialCalculations.js's recalculateInvoiceStatus(). No
  // route may assign it directly (enforced by code review discipline,
  // not a DB trigger — consistent with how V2 enforces every other
  // cross-cutting rule so far).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS invoices (
      id SERIAL PRIMARY KEY,
      invoice_number VARCHAR(20) UNIQUE NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      batch_customer_id INTEGER REFERENCES batch_customers(id) ON DELETE SET NULL,
      invoice_total NUMERIC NOT NULL CHECK (invoice_total >= 0),
      discount_amount NUMERIC NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
      currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      status VARCHAR(20) NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid','partial','paid','voided')),
      voided_at TIMESTAMP,
      voided_by INTEGER,
      voided_reason TEXT,
      collector_name_snapshot VARCHAR(100),
      truck_name_snapshot VARCHAR(100),
      zone_name_snapshot VARCHAR(100),
      notes TEXT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_invoices_customer_id ON invoices(customer_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_invoices_batch_customer_id ON invoices(batch_customer_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);`);
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS invoice_number_seq;`);

  // Customer # snapshot: invoices keep the number they were issued with even
  // if the customer's door/number is later changed (admin-approved).
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_number_snapshot VARCHAR(20);`);
  // Idempotent backfill (only touches rows still NULL).
  await pool.query(`UPDATE invoices SET customer_number_snapshot = customers.customer_number
    FROM customers WHERE invoices.customer_id = customers.id AND invoices.customer_number_snapshot IS NULL;`);

  // Automatic billing (monthly on the 28th / daily per serviced visit).
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS billing_period VARCHAR(7);`);
  await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT FALSE;`);
  // The unique indexes are the hard idempotency guarantee. This runs on live
  // data, so never fail boot: if pre-existing duplicates would block an
  // index, skip it with a warning (the engine's NOT EXISTS checks still hold).
  const dupMonthly = await pool.query(`SELECT 1 FROM invoices WHERE billing_period IS NOT NULL AND status <> 'voided'
    GROUP BY customer_id, billing_period HAVING COUNT(*) > 1 LIMIT 1`);
  if (dupMonthly.rows.length === 0) {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_customer_billing_period
      ON invoices (customer_id, billing_period) WHERE billing_period IS NOT NULL AND status <> 'voided';`);
  } else {
    console.warn('WARNING: duplicate non-voided (customer_id, billing_period) invoices exist; skipping uq_invoices_customer_billing_period.');
  }
  const dupBc = await pool.query(`SELECT 1 FROM invoices WHERE batch_customer_id IS NOT NULL AND status <> 'voided'
    GROUP BY batch_customer_id HAVING COUNT(*) > 1 LIMIT 1`);
  if (dupBc.rows.length === 0) {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_batch_customer
      ON invoices (batch_customer_id) WHERE batch_customer_id IS NOT NULL AND status <> 'voided';`);
  } else {
    console.warn('WARNING: duplicate non-voided invoices per batch_customer_id exist; skipping uq_invoices_batch_customer.');
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS billing_runs (
      id SERIAL PRIMARY KEY,
      kind VARCHAR(10) NOT NULL CHECK (kind IN ('monthly', 'daily')),
      period_key VARCHAR(10) NOT NULL,
      started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP,
      created_count INTEGER NOT NULL DEFAULT 0,
      skipped JSONB NOT NULL DEFAULT '[]',
      error TEXT,
      triggered_by INTEGER
    );
  `);
  await pool.query(`CREATE TABLE IF NOT EXISTS billing_settings (id INTEGER PRIMARY KEY CHECK (id = 1), daily_start_date DATE);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_billing_runs_kind_period ON billing_runs(kind, period_key);`);

  // Door / Customer # changes go through an admin-approved request.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_number_change_requests (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      old_door VARCHAR(20),
      new_door VARCHAR(20),
      old_number VARCHAR(20) NOT NULL,
      new_number VARCHAR(20) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      requested_by INTEGER NOT NULL,
      decided_by INTEGER,
      decided_at TIMESTAMP,
      reason TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cnr_one_pending_per_customer ON customer_number_change_requests(customer_id) WHERE status = 'pending';`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cnr_status ON customer_number_change_requests(status);`);

  // 3. payments — the money-movement ledger (OD-4). Append-oriented:
  // no DELETE route will ever be exposed. amount_usd is computed and
  // STORED at write time so a later exchange-rate change can never
  // alter a historical payment's USD value (non-negotiable rule #3/#4).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
      amount NUMERIC NOT NULL CHECK (amount > 0),
      currency VARCHAR(10) NOT NULL,
      method VARCHAR(20) NOT NULL CHECK (method IN ('cash','zaad','edahab','slsh','debt')),
      amount_usd NUMERIC NOT NULL,
      exchange_rate_id INTEGER REFERENCES exchange_rates(id),
      cashier_id INTEGER NOT NULL,
      reference_code VARCHAR(50),
      status VARCHAR(20) NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','reversed')),
      reversed_at TIMESTAMP,
      reversed_by INTEGER,
      reversed_reason TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT slsh_requires_rate CHECK (
        (currency = 'USD' AND exchange_rate_id IS NULL) OR
        (currency = 'SLSH' AND exchange_rate_id IS NOT NULL)
      ),
      CONSTRAINT reversal_requires_reason CHECK (
        status != 'reversed' OR (reversed_at IS NOT NULL AND reversed_by IS NOT NULL AND reversed_reason IS NOT NULL)
      )
    );
  `);
  // Each payment's value FROZEN in its invoice's own currency at write time
  // (same principle as amount_usd): a later exchange-rate change must never
  // move an invoice's paid/outstanding. conversion_rate_id records the rate
  // used when a conversion happened (USD payment on an SLSH invoice).
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS amount_invoice_currency NUMERIC;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS conversion_rate_id INTEGER REFERENCES exchange_rates(id);`);
  // Idempotent backfill (only rows still NULL).
  await pool.query(`UPDATE payments p SET amount_invoice_currency = p.amount_usd
    FROM invoices i WHERE i.id = p.invoice_id AND p.amount_invoice_currency IS NULL AND i.currency <> 'SLSH';`);
  await pool.query(`UPDATE payments p SET amount_invoice_currency = p.amount
    FROM invoices i WHERE i.id = p.invoice_id AND p.amount_invoice_currency IS NULL AND i.currency = 'SLSH' AND p.currency = 'SLSH';`);
  await pool.query(`UPDATE payments p SET amount_invoice_currency = p.amount_usd * r.rate, conversion_rate_id = r.id
    FROM invoices i, (SELECT id, rate FROM exchange_rates WHERE effective_from <= NOW() ORDER BY effective_from DESC LIMIT 1) r
    WHERE i.id = p.invoice_id AND p.amount_invoice_currency IS NULL AND i.currency = 'SLSH' AND p.currency <> 'SLSH';`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_invoice_id ON payments(invoice_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_cashier_id ON payments(cashier_id);`);

  // 4. debts — built fresh in V2 (never existed here before this
  // module), including the OD-1 invoice_id FK from day one — not a
  // later migration of existing data, since none exists yet.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS debts (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
      amount NUMERIC NOT NULL CHECK (amount > 0),
      currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      description TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid','paid')),
      settled_at TIMESTAMP,
      settled_by INTEGER,
      settlement_override_reason TEXT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_debts_customer_id ON debts(customer_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_debts_invoice_id ON debts(invoice_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_debts_status ON debts(status);`);
  // User-reported gap (Phase 10 Billing audit — 'qaabkeebu partial iyo
  // debt ba u diiwaan galin karaa'): a partial payment (or a payment
  // recorded with method='debt') previously left the remaining balance
  // untracked anywhere outside the invoice's own outstanding number —
  // the Debts module never reflected it. 'source' distinguishes the new
  // auto-tracked debt rows (payments.js writes/updates/settles these
  // itself, one per invoice) from ordinary manually-created ones (the
  // existing Create Debt form), so the automatic upkeep never touches a
  // debt a human entered by hand. Additive, idempotent — existing rows
  // default to 'manual' (accurate: they all predate this feature).
  await pool.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'manual';`);

  // ============================================================
  // Phase 3 Module 7 — Cashout & Cash Reconciliation. Approved via
  // Phase3_Module07_Cashout_Discovery.md's OD-1/OD-3/OD-4/OD-5 and the
  // subsequent UX-refinement direction. Additive only.
  //
  // The ONE approved touch to CLOSED Module 6: debts.cashout_id below.
  // Deliberately NOT adding a payments.cashout_id column (that would be
  // a SECOND Module 6 touch beyond the single one explicitly approved
  // — "If anything beyond that is required: STOP and report"). Instead,
  // a cashout reconciles against payments read-only, scoped by
  // cashier_id + a [period_start, period_end) time window stored on
  // the cashout itself; double-counting is prevented at write time by
  // rejecting a new cashout whose window overlaps an existing
  // non-voided cashout for the same cashier (routes/cashouts.js), not
  // by a DB constraint on payments. This is the smallest-isolated-
  // mechanism resolution to the reconciliation requirement without
  // expanding Module 6's own already-closed schema.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashouts (
      id SERIAL PRIMARY KEY,
      cashout_number VARCHAR(20) UNIQUE NOT NULL,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE RESTRICT,
      cashier_id INTEGER NOT NULL,
      head_of_cashiers_id INTEGER NOT NULL,
      period_start TIMESTAMP NOT NULL,
      period_end TIMESTAMP NOT NULL,
      expected_amount NUMERIC NOT NULL,
      actual_amount NUMERIC NOT NULL CHECK (actual_amount >= 0),
      cash_amount NUMERIC NOT NULL DEFAULT 0,
      zaad_amount NUMERIC NOT NULL DEFAULT 0,
      edahab_amount NUMERIC NOT NULL DEFAULT 0,
      slsh_amount NUMERIC NOT NULL DEFAULT 0,
      shortage NUMERIC NOT NULL DEFAULT 0 CHECK (shortage >= 0),
      surplus NUMERIC NOT NULL DEFAULT 0 CHECK (surplus >= 0),
      shortage_reason TEXT,
      remarks TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','voided')),
      approved_by INTEGER,
      approved_at TIMESTAMP,
      rejection_reason TEXT,
      voided_at TIMESTAMP,
      voided_by INTEGER,
      voided_reason TEXT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      -- Not both a shortfall and an overage on the same reconciliation.
      CONSTRAINT not_both_shortage_and_surplus CHECK (shortage = 0 OR surplus = 0)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_zone_id ON cashouts(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_cashier_id ON cashouts(cashier_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_status ON cashouts(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_period ON cashouts(cashier_id, period_start, period_end);`);
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS cashout_number_seq;`);

  // Signed document + supporting evidence — a small, reusable attachment
  // table scoped to this module only (explicitly NOT a general Document
  // Management System, per instruction). document_type is a fixed,
  // reused-not-invented category list matching exactly what was asked
  // for. Never overwritten in place — a new signed copy is a new row,
  // preserving both the system-generated document and every uploaded
  // signed copy, per the explicit "never overwrite" instruction.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashout_attachments (
      id SERIAL PRIMARY KEY,
      cashout_id INTEGER NOT NULL REFERENCES cashouts(id) ON DELETE RESTRICT,
      document_type VARCHAR(30) NOT NULL CHECK (document_type IN (
        'signed_cashout_form', 'deposit_slip', 'cash_handover_evidence',
        'receipt', 'shortage_explanation', 'approval_document', 'other'
      )),
      original_filename VARCHAR(255) NOT NULL,
      storage_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100),
      file_size INTEGER,
      uploaded_by INTEGER NOT NULL,
      uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      voided_at TIMESTAMP,
      voided_by INTEGER,
      voided_reason TEXT
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashout_attachments_cashout_id ON cashout_attachments(cashout_id);`);

  // The ONE approved additive touch to CLOSED Module 6's own table —
  // nullable, so a debt created independently of a cashout (an invoice-
  // originated debt, or a standalone one) is entirely unaffected. This
  // remains reserved for a legitimate customer-owed Debt that happens to
  // be associated with a cashout — NEVER for a cashier's own shortage
  // (see cashout_shortages below, which is the correct, separate model
  // for that — architecture decision, Module 7 final hardening pass).
  await pool.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS cashout_id INTEGER REFERENCES cashouts(id) ON DELETE SET NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_debts_cashout_id ON debts(cashout_id);`);

  // Cashout Shortage — a cashier accountability/reconciliation-liability
  // record, explicitly NOT a Module 6 Debt (a Debt is owed by a customer;
  // a shortage is owed by the cashier — no shared table, no fake
  // customer_id, no touch to debts.customer_id or its NOT NULL
  // constraint). Additive Module 7 table only; CLOSED Module 6 untouched
  // beyond the single already-approved debts.cashout_id column above.
  // status reuses debts' own already-frozen 'unpaid'/'paid' vocabulary
  // (the closest existing precedent for "an amount not yet settled vs.
  // settled") rather than inventing new lifecycle words — per the
  // explicit instruction not to invent terminology where an existing
  // one already covers the concept. No automatic recovery mechanism
  // (salary/payroll deduction, auto-debt, auto-accounting-entry) is
  // implemented anywhere here — resolution is a manual, audited action
  // only, exactly as instructed.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashout_shortages (
      id SERIAL PRIMARY KEY,
      cashout_id INTEGER NOT NULL REFERENCES cashouts(id) ON DELETE RESTRICT,
      cashier_id INTEGER NOT NULL,
      expected_amount NUMERIC NOT NULL,
      actual_amount NUMERIC NOT NULL,
      shortage_amount NUMERIC NOT NULL CHECK (shortage_amount > 0),
      currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      reason TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'paid')),
      resolved_amount NUMERIC,
      resolved_at TIMESTAMP,
      resolved_by INTEGER,
      resolution_notes TEXT,
      notes TEXT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT resolution_requires_fields CHECK (
        status != 'paid' OR (resolved_amount IS NOT NULL AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
      )
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashout_shortages_cashout_id ON cashout_shortages(cashout_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashout_shortages_cashier_id ON cashout_shortages(cashier_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashout_shortages_status ON cashout_shortages(status);`);
  // A cashout can have at most one shortage record (one reconciliation,
  // one shortage) — enforced structurally, not just by application logic.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS one_shortage_per_cashout ON cashout_shortages(cashout_id);`);

  // ============================================================
  // Phase 3 Module 8 — Reports. Approved via
  // Phase3_Module08_Reports_Implementation_Spec.md §18. Reports is a
  // read/aggregation layer only — no new transactional table. The ONLY
  // approved touch to CLOSED Module 6's schema: these 2 additive,
  // performance-only indexes, justified directly by the period-range
  // filter (WHERE created_at >= $1 AND created_at < $2) every report
  // query in the spec actually uses — not speculative. Index-only:
  // no column, constraint, or business-logic change to payments/
  // invoices. Nothing else in Module 6/5/7 is touched.
  // ============================================================
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments(created_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON invoices(created_at);`);

  // ============================================================
  // Phase 4 — Customer Portal. Approved via
  // Phase4_CustomerPortal_Implementation_Spec.md §4, OD-2. Module 2
  // (customers) is CLOSED/FROZEN — these 3 tables are fully additive,
  // zero ALTER on `customers`. customer_portal_accounts.customer_id is
  // the ONLY link back to the closed customer master record
  // (ON DELETE RESTRICT: deleting a portal account must never be able to
  // cascade into deleting the underlying customer — and a customer record
  // can't be deleted out from under a live portal account either).
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_portal_accounts (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL UNIQUE REFERENCES customers(id) ON DELETE RESTRICT,
      password_hash VARCHAR(255) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      failed_login_count INTEGER NOT NULL DEFAULT 0,
      locked_until TIMESTAMP,
      last_login_at TIMESTAMP,
      activated_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customer_portal_accounts_status ON customer_portal_accounts(status);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_portal_password_resets (
      id SERIAL PRIMARY KEY,
      portal_account_id INTEGER NOT NULL REFERENCES customer_portal_accounts(id) ON DELETE CASCADE,
      token_hash VARCHAR(255) NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      requested_ip VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customer_portal_password_resets_account ON customer_portal_password_resets(portal_account_id);`);
  // Token lookup happens by hash, never by id — an index makes the lookup
  // itself O(log n) instead of a full scan without weakening single-use
  // (used_at) or expiry enforcement, both checked in application code.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customer_portal_password_resets_token_hash ON customer_portal_password_resets(token_hash);`);

  // A dedicated portal audit log, separate from v2_audit_log (whose
  // actor_id/actor_username columns assume a staff user from the reference
  // backend's own users table) — a customer is a structurally different
  // actor, per Implementation Spec §22.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_portal_audit_log (
      id SERIAL PRIMARY KEY,
      portal_account_id INTEGER REFERENCES customer_portal_accounts(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      action VARCHAR(50) NOT NULL,
      ip_address VARCHAR(64),
      details JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customer_portal_audit_log_account ON customer_portal_audit_log(portal_account_id);`);

  // ============================================================
  // Customer Portal — FULL REBUILD. Approved via
  // Phase4_CustomerPortal_Rebuild_Implementation_Spec.md §7/§33.
  // Both additions below are additive-only, entirely inside the Portal's
  // own already-separate schema — zero touch to `customers` or any
  // Module 1-9 table.
  // ============================================================

  // Token revocation (OD-3, Spec §6): a monotonically-increasing counter,
  // embedded in every issued JWT and compared on every authenticated
  // request (middleware/customerPortalAuth.js). Bumping it instantly
  // invalidates every token issued before the bump, with no session
  // table and no cleanup/retention surface.
  await pool.query(`ALTER TABLE customer_portal_accounts ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;`);

  // Notification persistence (Decision Record OD-2, built now per explicit
  // instruction — not a UI shell). Generic across future producers
  // (invoices/payments/collections/complaints/account-security) — no
  // producer is wired in yet (Complaints, the only named one, doesn't
  // exist in V2 as of this pass). customer_id uses RESTRICT, matching
  // V2's own established convention (e.g. invoices.customer_id) —
  // a deliberate departure from the reference system's own
  // customer_notifications table, which uses CASCADE.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_portal_notifications (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      type VARCHAR(50) NOT NULL,
      title VARCHAR(255) NOT NULL,
      body TEXT,
      action_type VARCHAR(50),
      action_id INTEGER,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      read_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customer_portal_notifications_customer_id ON customer_portal_notifications(customer_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customer_portal_notifications_unread ON customer_portal_notifications(customer_id, is_read) WHERE is_read = FALSE;`);

  // ============================================================
  // Phase 5 — Complaints. Approved via
  // Phase5_Complaints_Implementation_Spec.md §3, all 9+2 Decisions
  // approved. Fully additive — own new tables only, zero touch to any
  // Module 1-9 table or the Customer Portal's existing schema.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS complaints (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      title VARCHAR(255) NOT NULL,
      description TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'in_progress', 'resolved', 'closed')),
      priority VARCHAR(10) NOT NULL DEFAULT 'medium'
        CHECK (priority IN ('low', 'medium', 'high')),
      assigned_to INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      admin_reply TEXT,
      replied_at TIMESTAMP,
      source VARCHAR(10) NOT NULL DEFAULT 'customer' CHECK (source IN ('customer', 'staff')),
      created_by INTEGER,
      resolved_at TIMESTAMP,
      closed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_complaints_customer_id ON complaints(customer_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_complaints_status ON complaints(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_complaints_assigned_to ON complaints(assigned_to);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS complaint_attachments (
      id SERIAL PRIMARY KEY,
      complaint_id INTEGER NOT NULL REFERENCES complaints(id) ON DELETE RESTRICT,
      original_filename VARCHAR(255) NOT NULL,
      storage_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100),
      file_size INTEGER,
      uploaded_by_customer BOOLEAN NOT NULL DEFAULT FALSE,
      uploaded_by INTEGER,
      uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_complaint_attachments_complaint_id ON complaint_attachments(complaint_id);`);

  // ============================================================
  // User & Access Administration — Implementation Spec §4/§18,
  // Preconditions §1/§2/§3. V2 begins owning staff identity (OD-1 Hybrid),
  // while `employees.user_id` (Module 3, closed) keeps its existing
  // meaning unchanged — this table's `id` column is deliberately NOT
  // SERIAL: it is seeded to match legacy `users.id` values verbatim
  // (including gaps) by scripts/migrate_users.js, so every existing
  // employees.user_id value keeps resolving correctly with zero change
  // to Module 3 or to any of the 12 resolveUserZoneId() consumer files.
  // A separate sequence (below) is advanced past the migrated range so
  // NEW V2-native users never collide with a migrated legacy id.
  // ============================================================
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS v2_users_id_seq;`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS v2_users (
      id INTEGER PRIMARY KEY DEFAULT nextval('v2_users_id_seq'),
      username VARCHAR(50) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      full_name VARCHAR(100),
      role VARCHAR(30) NOT NULL,
      zone VARCHAR(100),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      -- OD-2/Preconditions §2: migration/cohort ROUTING metadata only —
      -- never consulted for authorization decisions (role/zone/scope are
      -- always resolved live from this row + the linked employee, per
      -- lib/accessResolution.js). 'legacy' = this account still logs in
      -- via the reference backend; 'v2' = this account has been cut over.
      auth_source VARCHAR(10) NOT NULL DEFAULT 'legacy' CHECK (auth_source IN ('legacy', 'v2')),
      -- OD-3: reused from the Customer Portal's own proven token_version
      -- precedent, with ONE deliberate difference: default 0, not 1. The
      -- Portal never has a "versionless" token (it always mints its own),
      -- but a legacy-issued staff JWT predates this column entirely and
      -- carries no tokenVersion claim at all — middleware/auth.js reads a
      -- missing claim as 0 (decoded.tokenVersion ?? 0), so the stored
      -- baseline must also start at 0 for every pre-existing legacy token
      -- to keep verifying correctly right up until an explicit
      -- revocation event bumps it. Found and fixed live this pass (a
      -- default of 1 broke every already-issued legacy token instantly).
      token_version INTEGER NOT NULL DEFAULT 0,
      -- Preconditions §9 (Login Security): direct reuse of the Customer
      -- Portal's own lockout shape — closes the Discovery-found gap
      -- (legacy login has no per-account lockout, IP rate-limiting only).
      failed_login_count INTEGER NOT NULL DEFAULT 0,
      locked_until TIMESTAMP,
      last_login_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_v2_users_role ON v2_users(role);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_v2_users_auth_source ON v2_users(auth_source);`);
  // Idempotent fix for the token_version default (found live this same
  // implementation pass, before any real migration ran against it) —
  // CREATE TABLE IF NOT EXISTS above won't retroactively change a
  // default on an already-existing table, so this ALTER is required on
  // every boot to guarantee new rows inserted without an explicit value
  // (e.g. a future manual INSERT) get the correct 0 baseline.
  await pool.query(`ALTER TABLE v2_users ALTER COLUMN token_version SET DEFAULT 0;`);

  // Personal profile photo — Phase 10, user-requested ('sawir soo saaran
  // karo' — every user should be able to upload their own picture, not
  // just the one company-wide logo Settings already supports). Same
  // storage-path/original-filename/mime-type shape as
  // company_settings.logo_* below, reusing the identical multer +
  // fileSniff + disk-storage pattern (routes/users.js's own POST
  // /me/avatar) — a second, parallel image-upload concept was
  // deliberately avoided.
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS avatar_storage_path VARCHAR(255);`);
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS avatar_original_filename VARCHAR(255);`);
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS avatar_mime_type VARCHAR(100);`);

  // Two-Factor Authentication (user-requested) — TOTP (authenticator-app
  // codes), additive to the existing password flow, never a replacement.
  // two_factor_secret is only ever set once enrollment is CONFIRMED (a
  // correct code entered back) — a secret generated but never confirmed
  // never flips two_factor_enabled on, so an abandoned setup can't lock
  // the account out. Backup codes are stored bcrypt-hashed, one-time-use
  // (removed from the array the moment one is redeemed) — the recovery
  // path for a lost authenticator device.
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS two_factor_secret VARCHAR(64);`);
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE;`);
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS two_factor_backup_codes TEXT[] NOT NULL DEFAULT '{}';`);

  // Password reset — same shape as customer_portal_password_resets
  // (token-hash lookup, single-use via used_at, TTL via expires_at), per
  // Implementation Spec §16 (POST /api/v2/auth/password/reset/*).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS v2_password_resets (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
      token_hash VARCHAR(255) NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      requested_ip VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_v2_password_resets_token_hash ON v2_password_resets(token_hash);`);

  // ============================================================
  // Group & Group-Based Collection — Change Request. Approved via
  // GURMAD_V2_Group_and_Group_Based_Collection_Change_Request_Implementation_Specification.md
  // §14 (Database Design) + Decision Lock update (§26-1/§26-2/§26-5).
  // Hierarchy: Zone -> Group -> Route -> Customer (master data).
  // Fully additive: 2 new tables (groups, routes) + 4 nullable columns on
  // the closed customers/batches tables. Zero change to any existing
  // column, constraint, or row. No Group.collector_id (Locked Decision #3
  // — no permanent Group->Collector relationship; collector assignment
  // stays entirely on the existing task_resources chain, unmodified).
  // ============================================================

  // groups.code is unique WITHIN its zone (not globally) — the
  // specification's own recommended, non-locked scoping (§26, item 4
  // remains a non-blocking, unresolved implementation-level item; this is
  // the only reasonable default and does not foreclose a future change).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS groups (
      id SERIAL PRIMARY KEY,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE RESTRICT,
      code VARCHAR(30) NOT NULL,
      name VARCHAR(100),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (zone_id, code)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_groups_zone_id ON groups(zone_id);`);

  // routes.code is unique WITHIN its group. Structural entity only — no
  // geometry/coordinate/geofence columns (advanced GIS/route optimization
  // is explicitly OUT OF SCOPE, Locked Decision #10).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS routes (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
      code VARCHAR(30) NOT NULL,
      name VARCHAR(100),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (group_id, code)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_routes_group_id ON routes(group_id);`);
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS collector_user_id INTEGER REFERENCES v2_users(id) ON DELETE SET NULL;`);

  // Zone level between Group and Sub Zone (routes). Existing Sub Zones keep
  // group_zone_id NULL ("No zone").
  await pool.query(`
    CREATE TABLE IF NOT EXISTS group_zones (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
      code VARCHAR(30) NOT NULL,
      name VARCHAR(100),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (group_id, code)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_group_zones_group_id ON group_zones(group_id);`);
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS group_zone_id INTEGER REFERENCES group_zones(id) ON DELETE SET NULL;`);

  // customers.group_id/route_id — LOCKED §26-1: initially and indefinitely
  // NULLABLE. No default/fake Group or Route is ever assigned here or
  // anywhere else — every existing customer keeps group_id/route_id = NULL
  // after this migration runs, with zero effect on any existing row's
  // readability or behavior.
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL;`);
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_group_id ON customers(group_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_route_id ON customers(route_id);`);

  // customers.door_number — per-customer door/route number. Optional (NULL
  // allowed), unique system-wide when set.
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS door_number VARCHAR(20);`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_door_number ON customers(door_number) WHERE door_number IS NOT NULL;`);

  // Billing fields on the customer: monthly/daily invoicing, the currency
  // of the fixed fee (customers.fee is the amount), and the weekdays the
  // customer is served. Nullable for existing rows; the API fills defaults
  // on create.
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS billing_type VARCHAR(10) CHECK (billing_type IN ('monthly', 'daily'));`);
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS fee_currency VARCHAR(4) NOT NULL DEFAULT 'USD' CHECK (fee_currency IN ('USD', 'SLSH'));`);
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS work_days JSONB;`);

  // batches.group_id/route_id — the historical-integrity snapshot (Spec
  // §5, non-negotiable). Captured ONCE at batch-creation time by
  // routes/batches.js; NO route ever updates these columns after insert —
  // this mirrors batches.zone_id's own existing, proven write-once
  // behavior exactly. A later customer Group/Route move (§7/§26-2) can
  // never rewrite a batches row, by construction: nothing reads or writes
  // batches.group_id via a live join to customers.group_id.
  await pool.query(`ALTER TABLE batches ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL;`);
  await pool.query(`ALTER TABLE batches ADD COLUMN IF NOT EXISTS route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batches_group_id ON batches(group_id);`);

  // ============================================================
  // Audit & Security Center. Approved via
  // GURMAD_V2_Audit_and_Security_Center_Implementation_Specification.md
  // §18 (index decision, explicitly approved by the owner). This is the
  // ONLY schema change in this entire CR — no new table, no new column,
  // no new writer. v2_audit_log itself (Module: User & Access
  // Administration migration block, above) is untouched. Justified
  // because ORDER BY created_at DESC is the default sort for every query
  // the new /api/v2/audit endpoints run — not a speculative index.
  // Rollback: DROP INDEX IF EXISTS idx_v2_audit_log_created_at (safe,
  // carries no data of its own).
  // ============================================================
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_v2_audit_log_created_at ON v2_audit_log(created_at DESC);`);

  // ============================================================
  // System Settings — Phase 1 (Company Settings). Approved via
  // GURMAD_V2_System_Settings_Implementation_Specification.md.
  // Typed, domain-specific table (NOT a generic key/value store) —
  // mirrors the exchange_rates precedent. Single-row convention (id=1,
  // enforced at the application layer in routes/settings.js, never here).
  // No seed INSERT — no fake company information is ever created; the row
  // is created only by an Admin's own first successful PUT (Spec §14).
  // No FK to any other table, by design — this table structurally cannot
  // alter any invoice/payment/debt/cashout/collection/audit record.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS company_settings (
      id SERIAL PRIMARY KEY,
      company_name VARCHAR(150),
      logo_storage_path VARCHAR(500),
      logo_original_filename VARCHAR(255),
      logo_mime_type VARCHAR(100),
      address TEXT,
      phone VARCHAR(20),
      email VARCHAR(150),
      timezone VARCHAR(50),
      updated_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ============================================================
  // Staff Notifications — Implementation Spec §9. Additive, own new
  // table only, zero touch to any existing table. Deliberately NOT a
  // copy of customer_portal_notifications (Decisions §12): recipient is
  // v2_users, not customers — a structurally different identity. No FK
  // to v2_audit_log (Decisions §17) — event_type reuses the same string
  // vocabulary as the source audit action, but this table carries no
  // link into the audit table itself. ON DELETE CASCADE on recipient_id
  // (a deliberate, small deviation from the Portal precedent's own
  // ON DELETE RESTRICT): notifications are explicitly operational, not
  // audit, records (Decisions §7) — if a v2_users row is ever hard-
  // deleted, its own notifications have no remaining purpose.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS v2_staff_notifications (
      id SERIAL PRIMARY KEY,
      recipient_id INTEGER NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
      event_type VARCHAR(50) NOT NULL,
      title VARCHAR(255) NOT NULL,
      body TEXT,
      entity_type VARCHAR(50),
      entity_id INTEGER,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      read_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // Exactly the 2 approved indexes (Implementation Spec §9/§19) — mirrors
  // the Customer Portal's own already-proven partial-index pattern for
  // the unread-count query.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_v2_staff_notifications_recipient_unread
      ON v2_staff_notifications(recipient_id, is_read) WHERE is_read = FALSE;
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_v2_staff_notifications_recipient_created
      ON v2_staff_notifications(recipient_id, created_at DESC);
  `);

  // ============================================================
  // Master Functional Completion Program — Phase 1: HR & Payroll.
  // Per GURMAD_V2_Phase1_HR_Payroll_Implementation_Specification.md.
  // Fully additive — 7 new tables, zero changes to employees or any
  // other CLOSED/FROZEN table/constraint.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leave_types (
      id SERIAL PRIMARY KEY,
      code VARCHAR(30) UNIQUE NOT NULL,
      label VARCHAR(100) NOT NULL,
      is_paid BOOLEAN NOT NULL DEFAULT TRUE,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`
    INSERT INTO leave_types (code, label, is_paid) VALUES
      ('annual', 'Annual', TRUE),
      ('sick', 'Sick', TRUE),
      ('unpaid', 'Unpaid', FALSE),
      ('emergency', 'Emergency', TRUE)
    ON CONFLICT (code) DO NOTHING;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS attendance_records (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
      attendance_date DATE NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'present' CHECK (status IN ('present', 'absent', 'late', 'on_leave', 'half_day')),
      clock_in TIMESTAMP,
      clock_out TIMESTAMP,
      notes TEXT,
      corrected_from_id INTEGER REFERENCES attendance_records(id) ON DELETE SET NULL,
      correction_reason TEXT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // Exactly one *original* (non-correction) record per employee per day —
  // Spec §1.2. Correction rows (corrected_from_id NOT NULL) are exempt.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_one_active_per_day
      ON attendance_records(employee_id, attendance_date) WHERE corrected_from_id IS NULL;
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_attendance_employee_date ON attendance_records(employee_id, attendance_date);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance_records(attendance_date);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS leave_requests (
      id SERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
      leave_type_id INTEGER NOT NULL REFERENCES leave_types(id) ON DELETE RESTRICT,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL CHECK (end_date >= start_date),
      reason TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
      approved_by INTEGER,
      approved_at TIMESTAMP,
      cancelled_by INTEGER,
      cancelled_at TIMESTAMP,
      cancellation_reason TEXT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_leave_requests_employee_status ON leave_requests(employee_id, status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_leave_requests_dates ON leave_requests(start_date, end_date);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS payroll_periods (
      id SERIAL PRIMARY KEY,
      label VARCHAR(50) NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL CHECK (end_date >= start_date),
      status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processing', 'finalized', 'paid')),
      finalized_by INTEGER,
      finalized_at TIMESTAMP,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payroll_periods_status ON payroll_periods(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payroll_periods_dates ON payroll_periods(start_date, end_date);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS payroll_records (
      id SERIAL PRIMARY KEY,
      payroll_period_id INTEGER NOT NULL REFERENCES payroll_periods(id) ON DELETE RESTRICT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
      salary_snapshot NUMERIC(12,2) NOT NULL,
      zone_snapshot_id INTEGER,
      earnings_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      deductions_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      net_salary NUMERIC(12,2) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'processing', 'finalized', 'paid', 'reversed')),
      reversed_from_id INTEGER REFERENCES payroll_records(id) ON DELETE SET NULL,
      finalized_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // Duplicate-payroll prevention (Spec §8), as a PARTIAL unique index
  // rather than a plain table constraint: a reversal (Spec §13) leaves
  // the original row in place with status='reversed' and inserts a new
  // 'open' replacement for the same period/employee — a plain
  // UNIQUE(payroll_period_id, employee_id) would make that insert
  // impossible. Excluding 'reversed' rows preserves "at most one active
  // payroll record per employee per period" while still permitting
  // exactly the reversal replacement the Specification requires.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_records_one_active_per_period
      ON payroll_records(payroll_period_id, employee_id) WHERE status != 'reversed';
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payroll_records_period ON payroll_records(payroll_period_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payroll_records_employee ON payroll_records(employee_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payroll_records_status ON payroll_records(status);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS payroll_items (
      id SERIAL PRIMARY KEY,
      payroll_record_id INTEGER NOT NULL REFERENCES payroll_records(id) ON DELETE RESTRICT,
      item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('earning', 'deduction')),
      amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      description VARCHAR(255) NOT NULL,
      source_type VARCHAR(30) CHECK (source_type IS NULL OR source_type IN ('cashout_shortage', 'manual')),
      source_id INTEGER,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payroll_items_record ON payroll_items(payroll_record_id);`);
  // A given cashout_shortages row may back at most one payroll deduction
  // line, company-wide — Spec §1.6, no automatic linkage, duplicate
  // protection only. No literal FK to cashout_shortages (Spec §1.6.1):
  // Cashout (CLOSED Module 7) is validated at the application layer, not
  // depended on at the schema level.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payroll_items_shortage_source
      ON payroll_items(source_type, source_id) WHERE source_type = 'cashout_shortage';
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS payroll_settlements (
      id SERIAL PRIMARY KEY,
      payroll_record_id INTEGER NOT NULL UNIQUE REFERENCES payroll_records(id) ON DELETE RESTRICT,
      method VARCHAR(20) NOT NULL CHECK (method IN ('cash', 'mobile_money')),
      provider VARCHAR(30),
      reference VARCHAR(100),
      amount NUMERIC(12,2) NOT NULL,
      settled_by INTEGER NOT NULL,
      settled_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ============================================================
  // Master Functional Completion Program — Phase 2: Fleet Management.
  // Per GURMAD_V2_Phase2_Fleet_Implementation_Specification.md.
  // Fully additive — 2 new tables, zero changes to trucks or any other
  // CLOSED/FROZEN table/constraint. Create-only (no UPDATE/DELETE route
  // anywhere touches these) — a correction is a new row.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS truck_maintenance_records (
      id SERIAL PRIMARY KEY,
      truck_id INTEGER NOT NULL REFERENCES trucks(id) ON DELETE RESTRICT,
      description TEXT NOT NULL,
      cost NUMERIC(12,2) NOT NULL CHECK (cost > 0),
      next_service_date DATE,
      provider VARCHAR(255),
      zone_snapshot_id INTEGER,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_maintenance_truck ON truck_maintenance_records(truck_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_maintenance_zone_snapshot ON truck_maintenance_records(zone_snapshot_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_maintenance_next_service ON truck_maintenance_records(next_service_date);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS truck_fuel_records (
      id SERIAL PRIMARY KEY,
      truck_id INTEGER NOT NULL REFERENCES trucks(id) ON DELETE RESTRICT,
      liters NUMERIC(10,2) NOT NULL CHECK (liters > 0),
      cost NUMERIC(12,2) NOT NULL CHECK (cost > 0),
      odometer_reading INTEGER CHECK (odometer_reading IS NULL OR odometer_reading >= 0),
      record_date DATE NOT NULL DEFAULT CURRENT_DATE,
      notes TEXT,
      zone_snapshot_id INTEGER,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // (truck_id, created_at) — the exact ordering the odometer-anomaly
  // comparison (Spec §5) uses to find the most recent prior reading.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_fuel_truck_created ON truck_fuel_records(truck_id, created_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_fuel_zone_snapshot ON truck_fuel_records(zone_snapshot_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_fuel_record_date ON truck_fuel_records(record_date);`);

  // ============================================================
  // Master Functional Completion Program — Phase 3: Procurement.
  // Per GURMAD_V2_Phase3_Procurement_Implementation_Specification.md.
  // Fully additive — 7 new tables, zero changes to any existing table.
  // No hard delete anywhere; suppliers are archive-only.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      contact VARCHAR(100),
      phone VARCHAR(20),
      email VARCHAR(255),
      address TEXT,
      category VARCHAR(100),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_suppliers_status ON suppliers(status);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS procurement_requests (
      id SERIAL PRIMARY KEY,
      request_number VARCHAR(20) UNIQUE NOT NULL,
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE RESTRICT,
      requested_by INTEGER NOT NULL,
      priority VARCHAR(10) NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
      reason TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
      approved_by INTEGER,
      approved_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_procurement_requests_zone_status ON procurement_requests(zone_id, status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_procurement_requests_requested_by ON procurement_requests(requested_by);`);
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS procurement_request_number_seq;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS procurement_request_items (
      id SERIAL PRIMARY KEY,
      procurement_request_id INTEGER NOT NULL REFERENCES procurement_requests(id) ON DELETE RESTRICT,
      item_name VARCHAR(255) NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      estimated_unit_price NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (estimated_unit_price >= 0),
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_procurement_request_items_request ON procurement_request_items(procurement_request_id);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id SERIAL PRIMARY KEY,
      po_number VARCHAR(20) UNIQUE NOT NULL,
      procurement_request_id INTEGER NOT NULL REFERENCES procurement_requests(id) ON DELETE RESTRICT,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
      status VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ordered', 'partially_received', 'received', 'cancelled')),
      total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_purchase_orders_request ON purchase_orders(procurement_request_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_purchase_orders_supplier ON purchase_orders(supplier_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_purchase_orders_status ON purchase_orders(status);`);
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS purchase_order_number_seq;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_order_items (
      id SERIAL PRIMARY KEY,
      purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE RESTRICT,
      procurement_request_item_id INTEGER REFERENCES procurement_request_items(id) ON DELETE SET NULL,
      item_name VARCHAR(255) NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
      line_total NUMERIC(12,2) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_purchase_order_items_po ON purchase_order_items(purchase_order_id);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_order_receipts (
      id SERIAL PRIMARY KEY,
      purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE RESTRICT,
      received_by INTEGER NOT NULL,
      received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_purchase_order_receipts_po ON purchase_order_receipts(purchase_order_id);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS purchase_order_receipt_items (
      id SERIAL PRIMARY KEY,
      purchase_order_receipt_id INTEGER NOT NULL REFERENCES purchase_order_receipts(id) ON DELETE RESTRICT,
      purchase_order_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id) ON DELETE RESTRICT,
      quantity_received INTEGER NOT NULL CHECK (quantity_received > 0),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_purchase_order_receipt_items_item ON purchase_order_receipt_items(purchase_order_item_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_purchase_order_receipt_items_receipt ON purchase_order_receipt_items(purchase_order_receipt_id);`);

  // ============================================================
  // Master Functional Completion Program — Phase 4: Inventory & Assets.
  // Per GURMAD_V2_Phase4_Inventory_Assets_Implementation_Specification.md.
  // Fully additive — 7 new tables + 1 additive column on Phase 3's
  // (CLOSED) purchase_order_items. Zero mutable balance column
  // anywhere — every stock figure is derived from inventory_movements
  // at read time. No CASCADE on any historical/ledger FK.
  // ============================================================
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_items (
      id SERIAL PRIMARY KEY,
      sku VARCHAR(50),
      name VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      unit_of_measure VARCHAR(50) NOT NULL,
      description TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      reorder_level INTEGER CHECK (reorder_level IS NULL OR reorder_level >= 0),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_items_sku ON inventory_items(sku) WHERE sku IS NOT NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_items_status ON inventory_items(status);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_stores (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_stores_zone ON inventory_stores(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_stores_status ON inventory_stores(status);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_movements (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
      store_id INTEGER NOT NULL REFERENCES inventory_stores(id) ON DELETE RESTRICT,
      movement_type VARCHAR(20) NOT NULL CHECK (movement_type IN ('opening_balance', 'receipt', 'issue', 'transfer_out', 'transfer_in', 'adjustment', 'return')),
      quantity INTEGER NOT NULL CHECK (quantity != 0),
      unit_cost NUMERIC(12,2),
      reference TEXT,
      reason TEXT,
      transfer_group_id UUID,
      source_purchase_order_receipt_item_id INTEGER,
      source_supplier_id INTEGER REFERENCES suppliers(id) ON DELETE RESTRICT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_store_created ON inventory_movements(item_id, store_id, created_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_movements_transfer_group ON inventory_movements(transfer_group_id);`);
  // Duplicate Procurement-conversion prevention (Spec §1.3.2) — a given
  // purchase_order_receipt_items row may generate at most one inventory
  // movement, company-wide, ever.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_movements_source_receipt_item
      ON inventory_movements(source_purchase_order_receipt_item_id) WHERE source_purchase_order_receipt_item_id IS NOT NULL;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS asset_register (
      id SERIAL PRIMARY KEY,
      asset_tag VARCHAR(50),
      name VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      serial_number VARCHAR(100),
      acquisition_date DATE,
      acquisition_cost NUMERIC(12,2) CHECK (acquisition_cost IS NULL OR acquisition_cost >= 0),
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE RESTRICT,
      purchase_order_id INTEGER REFERENCES purchase_orders(id) ON DELETE RESTRICT,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      store_location_id INTEGER REFERENCES inventory_stores(id) ON DELETE RESTRICT,
      assigned_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      condition VARCHAR(100),
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'assigned', 'in_maintenance', 'retired')),
      retired_reason TEXT,
      retired_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_register_tag ON asset_register(asset_tag) WHERE asset_tag IS NOT NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_asset_register_zone ON asset_register(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_asset_register_status ON asset_register(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_asset_register_assigned ON asset_register(assigned_employee_id);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS asset_transfers (
      id SERIAL PRIMARY KEY,
      asset_id INTEGER NOT NULL REFERENCES asset_register(id) ON DELETE RESTRICT,
      from_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      to_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      from_zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      to_zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      transferred_by INTEGER NOT NULL,
      transferred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      reason TEXT NOT NULL
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_asset_transfers_asset ON asset_transfers(asset_id);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_adjustment_requests (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE RESTRICT,
      store_id INTEGER NOT NULL REFERENCES inventory_stores(id) ON DELETE RESTRICT,
      requested_quantity INTEGER NOT NULL CHECK (requested_quantity != 0),
      reason TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      requested_by INTEGER NOT NULL,
      approved_by INTEGER,
      approved_at TIMESTAMP,
      rejected_reason TEXT,
      resulting_movement_id INTEGER REFERENCES inventory_movements(id) ON DELETE RESTRICT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_adjustment_requests_status ON inventory_adjustment_requests(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_adjustment_requests_item_store ON inventory_adjustment_requests(item_id, store_id);`);

  // Procurement integration (Spec §1.7 / Decisions §12) — the ONE
  // explicitly-authorized narrow additive column against Phase 3's own
  // CLOSED purchase_order_items table. Nullable; no existing column,
  // constraint, index, or route behavior is touched. No item_name
  // string-matching — a real FK only.
  await pool.query(`ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS inventory_item_id INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL;`);

  // Master Functional Completion Program — Phase 5: Document & File
  // Management. Option B per the Decisions/Implementation Specification:
  // centralized file_objects/documents/document_attachments, zero
  // integration with any existing module in MVP. Local filesystem
  // storage behind a swappable abstraction (server/lib/documentStorage.js).
  // No CASCADE anywhere — RESTRICT everywhere except employee-style
  // nullable-on-delete FKs, none of which exist in this feature yet
  // (document_attachments.entity_id is deliberately NOT an FK — see the
  // Implementation Specification §2/§4 for why).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS file_objects (
      id SERIAL PRIMARY KEY,
      storage_key VARCHAR(300) NOT NULL,
      original_filename VARCHAR(255) NOT NULL,
      display_filename VARCHAR(255) NOT NULL,
      mime_type VARCHAR(100) NOT NULL,
      extension VARCHAR(10) NOT NULL,
      file_size INTEGER NOT NULL CHECK (file_size > 0 AND file_size <= 15728640),
      checksum_sha256 VARCHAR(64),
      storage_provider VARCHAR(20) NOT NULL DEFAULT 'local' CHECK (storage_provider IN ('local')),
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_file_objects_storage_key ON file_objects(storage_key);`);

  // documents.category — LOCKED by explicit Business-Owner decision
  // (Phase 5 Decisions Amendment). Exactly these 9 values, CHECK-
  // enforced at the database level, no lookup table, no free text.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS documents (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      category VARCHAR(20) NOT NULL CHECK (category IN (
        'official', 'contract', 'certificate', 'report', 'financial',
        'hr', 'procurement', 'operational', 'other'
      )),
      description TEXT,
      current_file_object_id INTEGER NOT NULL REFERENCES file_objects(id) ON DELETE RESTRICT,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'voided')),
      replaces_document_id INTEGER REFERENCES documents(id) ON DELETE RESTRICT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      voided_at TIMESTAMP,
      voided_by INTEGER,
      voided_reason TEXT
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_documents_zone_id ON documents(zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_documents_category ON documents(category);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_documents_created_by ON documents(created_by);`);
  // A document may be pointed at by at most one replacement.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_replaces_unique ON documents(replaces_document_id) WHERE replaces_document_id IS NOT NULL;`);

  // document_attachments — infrastructure only. Zero rows are ever
  // inserted by any Phase 5 MVP route (no module integration shipped).
  // entity_type is a reserved, constrained enum for future Future-CR
  // integrations; entity_id deliberately has no FK (cross-module
  // reference without a hard dependency, mirrors Inventory & Assets'
  // own source_purchase_order_receipt_item_id precedent).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_attachments (
      id SERIAL PRIMARY KEY,
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
      entity_type VARCHAR(30) NOT NULL CHECK (entity_type IN (
        'employee', 'procurement_request', 'purchase_order', 'inventory_item', 'asset',
        'complaint', 'cashout', 'customer', 'supplier'
      )),
      entity_id INTEGER NOT NULL,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_document_attachments_document_id ON document_attachments(document_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_document_attachments_entity ON document_attachments(entity_type, entity_id);`);

  // ============================================================
  // Map / GIS — truck locations (Phase 10, user-requested: 'ilaa
  // gawaadhidii ay ka soo muuqato' — trucks should appear on the Map).
  // Last-known-position ONLY, one row per collector employee (upserted,
  // never a history table) — a deliberate, minimal privacy footprint:
  // this table can only ever answer "where is this collector right
  // now", never "where has this collector been". Read side (GET
  // /v2/map/trucks) additionally only surfaces rows recorded_at within
  // the last 10 minutes and only while that collector has an
  // active/in-progress batch today — see routes/map.js and
  // routes/collectionSync.js's own comments for the full boundary.
  // Distinct from batch_customers.status_lat/status_lng (a specific
  // visited customer's door GPS, captured once per visit) which the Map
  // module's original design explicitly keeps out-of-band (Spec §8/§29,
  // routes/map.js's own header comment) — this table never reads from
  // or writes to that column; it is the collector's own device position
  // while on shift, a different (and lower-sensitivity) signal than a
  // specific household's location.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS collector_locations (
      employee_id INTEGER PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
      lat NUMERIC(10,6) NOT NULL,
      lng NUMERIC(10,6) NOT NULL,
      recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // Live trucks (Map): short-lived ping history behind "route today" and the
  // speed estimate. Same write gate as collector_locations (only while the
  // collector is working a batch today — see lib/locationHistory.js
  // activeWorkWhere); rows older than 3 days
  // are pruned by lib/locationHistory.js. TIMESTAMPTZ so "today" can be
  // taken in the company timezone without guessing the session timezone.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS collector_location_history (
      id BIGSERIAL PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      lat NUMERIC(10,6) NOT NULL,
      lng NUMERIC(10,6) NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_collector_location_history_emp_time ON collector_location_history(employee_id, recorded_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_collector_location_history_time ON collector_location_history(recorded_at);`);

  // General staff Todo/Task tracker (user-requested, disambiguated from
  // the Collection Cycles/Batches 'tasks' table above, which is a
  // completely different concept — a scheduled collection-route stop, not
  // a to-do item). Deliberately named staff_tasks to avoid any collision
  // with that existing, unrelated `tasks` table.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS staff_tasks (
      id SERIAL PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      description TEXT,
      assigned_to_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      created_by_user_id INTEGER REFERENCES v2_users(id) ON DELETE SET NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'done')),
      priority VARCHAR(10) NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
      due_date DATE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_staff_tasks_assigned_to ON staff_tasks(assigned_to_employee_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_staff_tasks_status ON staff_tasks(status);`);

  // ------------------------------------------------------------------
  // Dynamic Roles & Permissions (user-requested: 'Dynamic Roles &
  // Permissions'). Additive only — v2_users.role (string) stays the
  // authoritative field every existing requireRole() check reads;
  // role_id is a new, optional FK alongside it, never a replacement.
  //
  // role_permissions for the 6 system roles is seeded to mirror EXACTLY
  // what client/src/layout/Sidebar.jsx's own NAV array's `roles:` arrays
  // already grant today (one row per (role, nav item's module)), which is
  // what guarantees zero visible change for any existing login once
  // Sidebar.jsx switches those items from `roles:` to `permission:`. Do
  // not edit this seed without also checking it against Sidebar.jsx's NAV.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS roles (
      id SERIAL PRIMARY KEY,
      key VARCHAR(50) UNIQUE NOT NULL,
      label VARCHAR(100) NOT NULL,
      is_system BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS permissions (
      id SERIAL PRIMARY KEY,
      key VARCHAR(80) UNIQUE NOT NULL,
      module VARCHAR(50) NOT NULL,
      action VARCHAR(20) NOT NULL,
      label VARCHAR(150) NOT NULL
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS role_permissions (
      role_id INTEGER REFERENCES roles(id) ON DELETE CASCADE,
      permission_id INTEGER REFERENCES permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (role_id, permission_id)
    );
  `);
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS role_id INTEGER REFERENCES roles(id);`);

  const SYSTEM_ROLES = [
    { key: 'admin', label: 'Admin' },
    { key: 'gudoomiye', label: 'Gudoomiye' },
    { key: 'zone_accountant', label: 'Zone Accountant' },
    { key: 'head_of_cashiers', label: 'Head of Cashiers' },
    { key: 'cashier', label: 'Cashier' },
    { key: 'collector', label: 'Collector' },
  ];
  for (const r of SYSTEM_ROLES) {
    await pool.query(
      `INSERT INTO roles (key, label, is_system) VALUES ($1, $2, TRUE) ON CONFLICT (key) DO NOTHING`,
      [r.key, r.label]
    );
  }

  // One `<module>.view` permission per gated Sidebar.jsx NAV item, with the
  // exact role set that item's own `roles:` array grants today. Items with
  // no `roles:` at all (Dashboard, Customers, Zones, Groups, Trucks,
  // Account Security, My HR) are intentionally excluded — they stay
  // ungated in the frontend, same as today.
  const NAV_MODULES = [
    { module: 'collection_cycles', roles: ['admin', 'gudoomiye', 'zone_accountant', 'collector'] },
    { module: 'batches', roles: ['admin', 'gudoomiye', 'zone_accountant', 'collector'] },
    { module: 'calendar', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'] },
    { module: 'map', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'] },
    { module: 'billing', roles: ['admin', 'cashier', 'gudoomiye', 'zone_accountant'] },
    { module: 'invoices', roles: ['admin', 'cashier', 'gudoomiye', 'zone_accountant'] },
    { module: 'debts', roles: ['admin', 'cashier', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'] },
    // cashier (collector money chain, phase 2): his own level-1 collector
    // handovers only — routes/cashouts.js scopes every read to receiver = him.
    { module: 'cashouts', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'exchange_rate', roles: ['admin', 'cashier'] },
    { module: 'employees', roles: ['admin', 'gudoomiye', 'zone_accountant'] },
    { module: 'attendance', roles: ['admin', 'gudoomiye', 'zone_accountant'] },
    { module: 'leave_requests', roles: ['admin', 'gudoomiye', 'zone_accountant'] },
    { module: 'leave_types', roles: ['admin'] },
    { module: 'payroll', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'] },
    { module: 'payroll_history', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'] },
    { module: 'hr_reports', roles: ['admin', 'gudoomiye', 'zone_accountant'] },
    { module: 'fleet_maintenance', roles: ['admin', 'cashier', 'collector', 'gudoomiye', 'zone_accountant'] },
    { module: 'fleet_fuel', roles: ['admin', 'cashier', 'collector', 'gudoomiye', 'zone_accountant'] },
    { module: 'fleet_expiry', roles: ['admin', 'cashier', 'collector', 'gudoomiye', 'zone_accountant'] },
    { module: 'procurement_suppliers', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'procurement_requests', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'purchase_orders', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'inventory_items', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'inventory_stores', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'inventory_movements', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'inventory_adjustments', roles: ['admin'] },
    { module: 'inventory_assets', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'reports', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier', 'collector'] },
    { module: 'collection_history', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier', 'collector'] },
    // Phase 6: the Cashier / Group leader handles and escalates complaints of
    // his Sub Zones (server-side scope: lib/complaintsEscalation.js).
    { module: 'complaints', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'documents', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { module: 'master_data_import', roles: ['admin', 'gudoomiye'] },
    { module: 'master_data_export', roles: ['admin', 'gudoomiye', 'zone_accountant'] },
    { module: 'users', roles: ['admin'] },
    { module: 'audit', roles: ['admin'] },
    { module: 'settings', roles: ['admin'] },
    { module: 'roles', roles: ['admin'] },
    // General Todo/Task tracker (user-requested) — the manager view (see
    // all tasks, assign to anyone) is gated; every staff member's own
    // "My Tasks" list is self-service/ungated, matching Account
    // Security/My HR's own precedent.
    { module: 'staff_tasks', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'] },
  ];

  // A handful of extra action-level permissions mirroring in-page
  // RoleGate action gates that already exist today (BillingView.jsx's
  // Record Payment, CashoutDetailPage.jsx's approve/reject) — enough for
  // the new admin Roles & Permissions grid to cover real module x action
  // pairs, not just nav visibility.
  const ACTION_PERMISSIONS = [
    { key: 'billing.record_payment', module: 'billing', action: 'record_payment', label: 'Record a payment', roles: ['admin', 'cashier'] },
    { key: 'cashout.approve', module: 'cashouts', action: 'approve', label: 'Approve / reject a cashout', roles: ['admin', 'gudoomiye', 'head_of_cashiers'] },
    { key: 'map.trucks_trail', module: 'map', action: 'trucks_trail', label: 'View truck GPS trails', roles: ['admin', 'gudoomiye'] },
    // Batch 2 (documents / hr_reports / reports / dashboard): default roles equal the previous requireRole lists.
    { key: 'documents.write', module: 'documents', action: 'write', label: 'Upload / edit / replace documents', roles: ['admin', 'gudoomiye'] },
    { key: 'documents.archive', module: 'documents', action: 'archive', label: 'Archive / restore documents', roles: ['admin'] },
    { key: 'documents.void', module: 'documents', action: 'void', label: 'Void documents', roles: ['admin'] },
    { key: 'hr_reports.payroll_summary', module: 'hr_reports', action: 'payroll_summary', label: 'View HR payroll summary report', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers'] },
    { key: 'hr_reports.payroll_by_zone', module: 'hr_reports', action: 'payroll_by_zone', label: 'View payroll by zone report', roles: ['admin'] },
    { key: 'reports.operational', module: 'reports', action: 'operational', label: 'View operational reports (executive, zones, trucks, history, groups)', roles: ['admin', 'gudoomiye', 'zone_accountant'] },
    { key: 'reports.collector_performance', module: 'reports', action: 'collector_perf', label: 'View collector performance reports', roles: ['admin', 'gudoomiye', 'zone_accountant', 'collector'] },
    { key: 'reports.financial', module: 'reports', action: 'financial', label: 'View financial reports (revenue, invoices, payments, debts, cashouts)', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier'] },
    { key: 'dashboard.summary', module: 'dashboard', action: 'summary', label: 'View dashboard summary', roles: ['admin', 'gudoomiye', 'zone_accountant', 'head_of_cashiers', 'cashier', 'collector'] },
    { key: 'dashboard.charts', module: 'dashboard', action: 'charts', label: 'View dashboard charts', roles: ['admin', 'gudoomiye', 'zone_accountant'] },
    { key: 'dashboard.operations', module: 'dashboard', action: 'operations', label: 'View dashboard operations panel and setup health', roles: ['admin', 'gudoomiye'] },
    // Batch 3 (HR, payroll, fleet, master data): default roles equal the previous requireRole lists.
    { key: 'employees.write', module: 'employees', action: 'write', label: 'Create / edit / archive employees', roles: ['admin', 'gudoomiye'] },
    { key: 'employees.reschedule_perm', module: 'employees', action: 'reschedule_perm', label: 'Grant cross-zone reschedule permission to an employee', roles: ['admin'] },
    { key: 'attendance.write', module: 'attendance', action: 'write', label: 'Mark / correct attendance', roles: ['admin', 'gudoomiye'] },
    { key: 'leave_requests.create', module: 'leave_requests', action: 'create', label: 'File leave on behalf of an employee', roles: ['admin', 'gudoomiye'] },
    { key: 'leave_requests.approve', module: 'leave_requests', action: 'approve', label: 'Approve / reject / cancel leave requests', roles: ['admin', 'gudoomiye'] },
    { key: 'payroll.settle', module: 'payroll', action: 'settle', label: 'Settle (pay) a payroll record', roles: ['admin', 'head_of_cashiers'] },
    { key: 'payroll.manage_items', module: 'payroll', action: 'manage_items', label: 'Add / remove payroll earning and deduction items', roles: ['admin'] },
    { key: 'payroll.reverse', module: 'payroll', action: 'reverse', label: 'Reverse a finalized payroll record', roles: ['admin'] },
    { key: 'trucks.view', module: 'trucks', action: 'view', label: 'View trucks', roles: ['admin', 'cashier', 'collector', 'gudoomiye', 'zone_accountant'] },
    { key: 'trucks.write', module: 'trucks', action: 'write', label: 'Create / edit trucks, status, renewals and photos', roles: ['admin', 'gudoomiye'] },
    { key: 'fleet.view', module: 'fleet', action: 'view', label: 'View fleet overview', roles: ['admin', 'cashier', 'collector', 'gudoomiye', 'zone_accountant'] },
    { key: 'fleet_maintenance.write', module: 'fleet_maintenance', action: 'write', label: 'Log / update maintenance and upload maintenance receipts', roles: ['admin', 'gudoomiye'] },
    { key: 'fleet_fuel.write', module: 'fleet_fuel', action: 'write', label: 'Log / edit fuel records and upload fuel receipts', roles: ['admin', 'gudoomiye'] },
    { key: 'fleet_fuel.confirm_currency', module: 'fleet_fuel', action: 'confirm_currency', label: 'Confirm the currency of a legacy fuel record', roles: ['admin'] },
    { key: 'zones.manage', module: 'zones', action: 'manage', label: 'Edit a district (zone)', roles: ['admin'] },
    { key: 'groups.view', module: 'groups', action: 'view', label: 'View groups and their zones', roles: ['admin', 'gudoomiye', 'zone_accountant', 'collector'] },
    { key: 'groups.write', module: 'groups', action: 'write', label: 'Create / edit groups and their zones', roles: ['admin', 'gudoomiye'] },
    { key: 'routes.view', module: 'routes', action: 'view', label: 'View routes (sub zones)', roles: ['admin', 'gudoomiye', 'zone_accountant', 'collector'] },
    { key: 'routes.write', module: 'routes', action: 'write', label: 'Create / edit routes (sub zones)', roles: ['admin', 'gudoomiye'] },
    { key: 'users.manage', module: 'users', action: 'manage', label: 'Create / edit user accounts', roles: ['admin'] },
    { key: 'settings.manage', module: 'settings', action: 'manage', label: 'Edit system settings', roles: ['admin'] },
  ];

  const roleIdByKey = {};
  for (const r of SYSTEM_ROLES) {
    const res = await pool.query('SELECT id FROM roles WHERE key = $1', [r.key]);
    roleIdByKey[r.key] = res.rows[0].id;
  }

  // SEED-ONCE: default role grants are applied ONLY when the permission row
  // is created by this call. Once a permission exists, its role_permissions
  // belong to the owner (Roles & Permissions page): a tick the owner removed
  // must not be re-added at the next boot/deploy. To grant an EXISTING
  // permission to an additional role in a later release, write an explicit
  // one-off migration for it — do not edit the `roles` arrays below.
  async function seedPermission(key, module, action, label, roles) {
    const ins = await pool.query(
      `INSERT INTO permissions (key, module, action, label) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO NOTHING RETURNING id`,
      [key, module, action, label]
    );
    if (ins.rows.length === 0) return; // already existed -> grants are owner-managed
    const permissionId = ins.rows[0].id;
    for (const roleKey of roles) {
      await pool.query(
        `INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [roleIdByKey[roleKey], permissionId]
      );
    }
  }

  for (const nm of NAV_MODULES) {
    await seedPermission(`${nm.module}.view`, nm.module, 'view', `View ${nm.module.replace(/_/g, ' ')}`, nm.roles);
  }
  for (const ap of ACTION_PERMISSIONS) {
    await seedPermission(ap.key, ap.module, ap.action, ap.label, ap.roles);
  }

  // Backfill role_id for every existing v2_users row from its role string —
  // additive only, v2_users.role itself is never modified here.
  await pool.query(`
    UPDATE v2_users SET role_id = roles.id
    FROM roles
    WHERE v2_users.role = roles.key AND v2_users.role_id IS NULL
  `);

  // ============================================================
  // Account security (feat/account-security) — fully additive.
  // must_change_password defaults FALSE so every existing account keeps
  // working unchanged; only admin-created users and admin password
  // resets set it TRUE (routes/users.js).
  // ============================================================
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;`);
  // Login history. user_id is NULL for an unknown username attempt.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_events (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES v2_users(id) ON DELETE CASCADE,
      username_attempted VARCHAR(100),
      event VARCHAR(30) NOT NULL,
      ip VARCHAR(64),
      user_agent TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_auth_events_user_created ON auth_events(user_id, created_at DESC);`);
  await ensureAuthEventsCheck();
  // Consecutive wrong 2FA codes at verify-login; 5 locks the account
  // exactly like the password lockout (locked_until, 15 minutes).
  await pool.query(`ALTER TABLE v2_users ADD COLUMN IF NOT EXISTS two_factor_failed_count INTEGER NOT NULL DEFAULT 0;`);
  // Active sessions. The JWT carries `sid` = user_sessions.id; tokens
  // issued before this table existed carry no sid and stay valid until
  // their own expiry (middleware/auth.js).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      id UUID PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES v2_users(id) ON DELETE CASCADE,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL,
      ip VARCHAR(64),
      user_agent TEXT,
      revoked_at TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id) WHERE revoked_at IS NULL;`);
  await runFleetUpgradeMigrations();

  // ============================================================
  // F3 — Debt suspension (90 days). Spec 2026-11-07-proof-route-debt-reports.
  // Additive / idempotent. customers.suspended_reason is 'debt' only for a
  // suspension approved from the Debt suspensions page (lib/debtSuspension.js);
  // 'manual' for one set by hand; NULL for legacy rows. Only 'debt' rows are
  // ever auto-reactivated. debt_suspend_days = 0 turns candidates off.
  // ============================================================
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS suspended_reason VARCHAR(20);`);
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS suspended_by INTEGER;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_suspended_reason ON customers(suspended_reason) WHERE suspended_reason IS NOT NULL;`);
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS debt_suspend_days INTEGER NOT NULL DEFAULT 90;`);
  await addCheckIfMissing('company_settings', 'company_settings_debt_suspend_days_check', 'debt_suspend_days >= 0 AND debt_suspend_days <= 3650');
  // "Dismiss" on a candidate snoozes it for 30 days (one row per customer).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS debt_suspension_dismissals (
      customer_id INTEGER PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      dismissed_until TIMESTAMP NOT NULL,
      dismissed_by INTEGER,
      dismissed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // ============================================================ end F3

  // ============================================================
  // Customer portal ZAAD self-payment. Additive + idempotent.
  // A portal payment has no staff user behind it: cashier_id / debts.created_by
  // become nullable (NULL = no staff actor), and payments.channel records where
  // a payment came from (NULL = staff-recorded, 'portal_zaad' = customer portal).
  // Cashier cashout math filters on cashier_id = <user>, so these rows never
  // land in any cashier's cashout.
  // ============================================================
  await pool.query(`ALTER TABLE payments ALTER COLUMN cashier_id DROP NOT NULL;`);
  await pool.query(`ALTER TABLE debts ALTER COLUMN created_by DROP NOT NULL;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS channel VARCHAR(20);`);
  // Transactions page: date-range scans on payments.created_at.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments(created_at);`);
  // One recorded ZAAD payment per ZAAD transaction/reference code. Live data
  // may already hold duplicates: then the index is skipped with a warning
  // (boot never fails); the route still rejects new duplicates via 23505 only
  // once the index exists.
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM payments WHERE method = 'zaad' AND status = 'recorded' AND reference_code IS NOT NULL
                 GROUP BY reference_code HAVING COUNT(*) > 1) THEN
        RAISE WARNING 'duplicate recorded ZAAD reference codes exist; skipping uq_payments_zaad_reference';
      ELSE
        CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_zaad_reference ON payments(reference_code)
          WHERE method = 'zaad' AND status = 'recorded' AND reference_code IS NOT NULL;
      END IF;
    END $$;
  `);
  // One row per portal attempt: drives the in-flight guard (one 'pending' row
  // per invoice, enforced by the partial unique index) and the per-customer
  // rate limit.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS portal_zaad_attempts (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      amount NUMERIC NOT NULL,
      currency VARCHAR(10) NOT NULL,
      phone VARCHAR(20),
      status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ok','failed','reconciliation_required','stale')),
      transaction_id VARCHAR(100),
      payment_id INTEGER,
      error_code VARCHAR(50),
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP
    );
  `);
  await pool.query(`ALTER TABLE portal_zaad_attempts ADD COLUMN IF NOT EXISTS reference VARCHAR(80);`);
  await pool.query(`ALTER TABLE portal_zaad_attempts DROP CONSTRAINT IF EXISTS portal_zaad_attempts_status_check;`);
  await pool.query(`ALTER TABLE portal_zaad_attempts ADD CONSTRAINT portal_zaad_attempts_status_check CHECK (status IN ('pending','ok','failed','reconciliation_required','unknown','stale'));`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_portal_zaad_phone_created ON portal_zaad_attempts(phone, created_at DESC);`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_zaad_one_pending_per_invoice ON portal_zaad_attempts(invoice_id) WHERE status = 'pending';`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_portal_zaad_customer_created ON portal_zaad_attempts(customer_id, created_at DESC);`);
  // Staff ZAAD pushes (POST /payments/zaad-request) share this table, so the
  // one-pending-per-invoice index above excludes a portal and a staff attempt
  // on the same invoice from each other. Existing rows are portal attempts.
  await pool.query(`ALTER TABLE portal_zaad_attempts ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'portal';`);
  await addCheckIfMissing('portal_zaad_attempts', 'portal_zaad_attempts_source_check', `source IN ('portal', 'staff')`);
  await pool.query(`ALTER TABLE portal_zaad_attempts ADD COLUMN IF NOT EXISTS staff_user_id INTEGER;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_portal_zaad_invoice_status ON portal_zaad_attempts(invoice_id, status);`);

  // Customer self-signup requests (portal /portal/signup). No OTP (no SMS):
  // an admin/gudoomiye approval is the gate. Additive table only.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_signup_requests (
      id SERIAL PRIMARY KEY,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
      full_name VARCHAR(100) NOT NULL,
      phone VARCHAR(20) NOT NULL,
      phone_canonical VARCHAR(20) NOT NULL,
      alternate_phone VARCHAR(20),
      customer_type VARCHAR(20) NOT NULL CHECK (customer_type IN ('residential','commercial')),
      business_name VARCHAR(150),
      zone_id INTEGER NOT NULL REFERENCES zones(id) ON DELETE RESTRICT,
      area VARCHAR(100),
      door_number VARCHAR(20),
      address_line VARCHAR(200),
      lat NUMERIC,
      lng NUMERIC,
      preferred_billing VARCHAR(10) CHECK (preferred_billing IN ('monthly','daily')),
      password_hash VARCHAR(255) NOT NULL,
      notes TEXT,
      ip VARCHAR(64),
      user_agent VARCHAR(300),
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reviewed_by INTEGER,
      reviewed_at TIMESTAMP,
      reject_reason TEXT,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL
    );
  `);
  await pool.query(`ALTER TABLE customer_signup_requests DROP CONSTRAINT IF EXISTS customer_signup_requests_status_check;`);
  await pool.query(`ALTER TABLE customer_signup_requests ADD CONSTRAINT customer_signup_requests_status_check CHECK (status IN ('pending','approved','rejected','expired'));`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_signup_one_pending_per_phone ON customer_signup_requests(phone_canonical) WHERE status = 'pending';`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_signup_status_zone ON customer_signup_requests(status, zone_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_signup_ip_created ON customer_signup_requests(ip, created_at DESC);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_signup_phone_created ON customer_signup_requests(phone_canonical, created_at DESC);`);

  await runCashoutV2Migrations();
  await runDebtsV2Migrations();
  await runPortalActivationMigrations();
  await runMoneyIntegrityMigrations();
  await runCollectorMoneyMigrations();
  await runCashoutLevel1Migrations();
  await runCashoutLevel2Migrations();
  await runFinanceLedgerMigrations();
  await runCustomerRegistrationMigrations();
  await runComplaintsEscalationMigrations();
}

// ============================================================
// Collector money chain, phase 2 — cashout level 1 (collector -> cashier
// handover with the collector's acknowledgement). Additive and idempotent:
// every existing cashout stays level 2 with ack_status 'not_required', so
// nothing about a Head-of-Cashiers cashout changes.
//   level                 1 = collector handover, 2 = cashier cashout
//   receiver_user_id      level 1: the cashier who counted / received it
//   ack_status            not_required (level 2) | pending | acknowledged | disputed
//   acknowledged_by/_at   the collector's confirmation (subject only)
//   ack_detail            what the collector confirmed (per-currency totals)
//   dispute_note/_at      the collector's dispute
//   ack_override_*        a gudoomiye / admin approved it WITHOUT acknowledgement
//   auto_approved         approved by the system on acknowledgement
//   covered_unapplied_ids open unapplied field collections received in cash
//   settled_in_cashout_id phase 3: the level-2 cashout that consumed it
// ============================================================
async function runCashoutLevel1Migrations() {
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS level SMALLINT NOT NULL DEFAULT 2;`);
  await addCheckIfMissing('cashouts', 'cashouts_level_check', 'level IN (1, 2)');
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS receiver_user_id INTEGER;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS ack_status VARCHAR(20) NOT NULL DEFAULT 'not_required';`);
  await addCheckIfMissing('cashouts', 'cashouts_ack_status_check', `ack_status IN ('not_required', 'pending', 'acknowledged', 'disputed')`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS acknowledged_by INTEGER;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS ack_detail JSONB;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS dispute_note TEXT;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS disputed_at TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS ack_override_reason TEXT;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS ack_override_by INTEGER;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS auto_approved BOOLEAN NOT NULL DEFAULT FALSE;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS covered_unapplied_ids INTEGER[];`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS settled_in_cashout_id INTEGER REFERENCES cashouts(id) ON DELETE RESTRICT;`);
  // Shape rules: a level-1 row always names its receiver and needs an
  // acknowledgement state; a level-2 row never does.
  await addCheckIfMissing('cashouts', 'cashouts_level1_receiver_check', 'level <> 1 OR receiver_user_id IS NOT NULL');
  await addCheckIfMissing('cashouts', 'cashouts_level_ack_check', `(level = 1 AND ack_status <> 'not_required') OR (level = 2 AND ack_status = 'not_required')`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_level1_receiver ON cashouts(receiver_user_id, created_at DESC) WHERE level = 1;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_level1_pending_ack ON cashouts(created_at) WHERE level = 1 AND status = 'pending' AND ack_status = 'pending';`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_covered_unapplied ON cashouts USING GIN (covered_unapplied_ids);`);
}

// ============================================================
// Collector money chain, phase 3 — cashout LEVEL 2 with handover-in expected
// and DUAL finance confirmation. Additive and idempotent. Every level-2 row
// that exists before this phase keeps dual_control = FALSE and is judged by
// the old rules (signed paper form, no cashier acknowledgement, no second
// confirmation) so history is never broken.
//   dual_control          TRUE = created under the phase-3 rules
//   ack_status            level 2 + dual_control: pending | acknowledged |
//                         disputed — the SUBJECT cashier's confirmation of
//                         what he handed over (not_required for old rows)
//   second_confirmer_id/_at/_note  the second finance officer (never the
//                         creator / preparer / subject — CHECK below)
//   dual_override_*       an admin approved WITHOUT the second confirmation
//   settled_in_cashout_id (level 1 row) the level-2 cashout that took the
//                         cash over; NULL again when that level 2 is
//                         rejected / voided
// ============================================================
async function runCashoutLevel2Migrations() {
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS dual_control BOOLEAN NOT NULL DEFAULT FALSE;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS second_confirmer_id INTEGER;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS second_confirmed_at TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS second_confirm_note TEXT;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS dual_override_reason TEXT;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS dual_override_by INTEGER;`);
  // The phase-2 shape rule said "level 2 is never acknowledged"; a
  // dual-control level 2 now carries the cashier's acknowledgement state.
  await pool.query(`ALTER TABLE cashouts DROP CONSTRAINT IF EXISTS cashouts_level_ack_check;`);
  await addCheckIfMissing('cashouts', 'cashouts_level_ack_v3_check',
    `(level = 1 AND NOT dual_control AND ack_status <> 'not_required')
     OR (level = 2 AND NOT dual_control AND ack_status = 'not_required')
     OR (level = 2 AND dual_control AND ack_status <> 'not_required')`);
  await addCheckIfMissing('cashouts', 'cashouts_settled_level1_check', 'settled_in_cashout_id IS NULL OR level = 1');
  await addCheckIfMissing('cashouts', 'cashouts_second_confirmer_distinct_check',
    `second_confirmer_id IS NULL OR (level = 2 AND second_confirmer_id <> created_by AND second_confirmer_id <> cashier_id AND second_confirmer_id <> head_of_cashiers_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_settled_in ON cashouts(settled_in_cashout_id) WHERE settled_in_cashout_id IS NOT NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_level2_open ON cashouts(created_at) WHERE level = 2 AND dual_control AND status = 'pending';`);
  // Last line of defence behind the application's row locks: a level-1
  // cashout can only be settled by a LIVE dual-control level-2 cashout of
  // the very cashier who received it, and only once it is approved.
  await pool.query(`
    CREATE OR REPLACE FUNCTION cashouts_settle_guard() RETURNS trigger AS $$
    DECLARE tgt RECORD;
    BEGIN
      IF NEW.settled_in_cashout_id IS NULL THEN RETURN NEW; END IF;
      SELECT level, dual_control, status, cashier_id INTO tgt FROM cashouts WHERE id = NEW.settled_in_cashout_id;
      IF NOT FOUND OR tgt.level <> 2 OR NOT tgt.dual_control OR tgt.status NOT IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'settled_in_cashout_id must reference a live dual-control level-2 cashout' USING ERRCODE = '23514';
      END IF;
      IF NEW.level <> 1 OR NEW.status <> 'approved' OR NEW.receiver_user_id IS DISTINCT FROM tgt.cashier_id THEN
        RAISE EXCEPTION 'only an approved level-1 cashout received by the level-2 cashier can be settled in it' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;`);
  await pool.query(`DROP TRIGGER IF EXISTS trg_cashouts_settle_guard ON cashouts;`);
  await pool.query(`CREATE TRIGGER trg_cashouts_settle_guard BEFORE INSERT OR UPDATE OF settled_in_cashout_id, status ON cashouts
    FOR EACH ROW WHEN (NEW.settled_in_cashout_id IS NOT NULL) EXECUTE FUNCTION cashouts_settle_guard();`);
}

// ============================================================
// Collector money chain, phase 4 — finance ledger, expenses, owner reports.
// Additive and idempotent. The Head of Finance team holds income AND
// expenses and reports to the owner (admin).
//   finance_expense_categories  admin-managed list (soft-deactivated, never deleted)
//   finance_expenses            money OUT: category, amount, currency, payee, reason,
//                               expense date, receipt (finance_expense_attachments).
//                               amount_usd + the exchange rate used are frozen at
//                               record time. Above the dual threshold (company_settings
//                               .finance_expense_dual_threshold_usd, default 50) the
//                               row waits in 'pending_second' for a DIFFERENT finance
//                               user; at or below it it is 'recorded' straight away.
//   finance_other_income        manual money IN (same maker-checker, same threshold)
//   finance_adjustments         admin-only signed correction with a reason
//   finance_ledger_entries      APPEND-ONLY cash ledger (a trigger refuses UPDATE and
//                               DELETE): approved level-2 cashouts, confirmed expenses /
//                               other income, adjustments, and compensating entries for
//                               voids. Balance per currency = SUM(amount).
// ============================================================
function financeMovementTableSql(table, partyCol, dateCol, extra) {
  return `
    CREATE TABLE IF NOT EXISTS ${table} (
      id SERIAL PRIMARY KEY,
      ref_number VARCHAR(20) UNIQUE NOT NULL,
      ${extra}
      amount NUMERIC(16,2) NOT NULL CHECK (amount > 0),
      currency VARCHAR(4) NOT NULL CHECK (currency IN ('USD', 'SLSH')),
      amount_usd NUMERIC(18,6) NOT NULL CHECK (amount_usd > 0),
      exchange_rate NUMERIC,
      exchange_rate_id INTEGER REFERENCES exchange_rates(id) ON DELETE RESTRICT,
      ${partyCol} VARCHAR(150) NOT NULL,
      reason TEXT NOT NULL,
      ${dateCol} DATE NOT NULL,
      requires_second BOOLEAN NOT NULL,
      threshold_usd NUMERIC(12,2) NOT NULL,
      status VARCHAR(20) NOT NULL CHECK (status IN ('recorded', 'pending_second', 'confirmed', 'voided')),
      recorded_by INTEGER NOT NULL,
      second_confirmer_id INTEGER,
      second_confirmed_at TIMESTAMPTZ,
      second_confirm_note TEXT,
      dual_override_reason TEXT,
      voided_by INTEGER,
      voided_at TIMESTAMPTZ,
      voided_reason TEXT,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ${table}_confirmed_has_confirmer CHECK (status <> 'confirmed' OR second_confirmer_id IS NOT NULL),
      CONSTRAINT ${table}_distinct_confirmer CHECK (second_confirmer_id IS NULL OR second_confirmer_id <> recorded_by OR dual_override_reason IS NOT NULL),
      CONSTRAINT ${table}_voided_has_reason CHECK (status <> 'voided' OR (voided_by IS NOT NULL AND voided_at IS NOT NULL AND voided_reason IS NOT NULL))
    );`;
}

async function runFinanceLedgerMigrations() {
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS finance_expense_dual_threshold_usd NUMERIC(12,2);`);
  // Second tier: above this an ADMIN must give the second confirmation (default 500).
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS finance_expense_admin_threshold_usd NUMERIC(12,2);`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS finance_expense_categories (
      id SERIAL PRIMARY KEY,
      name_en VARCHAR(100) NOT NULL,
      name_so VARCHAR(100) NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      sort INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_finance_expense_categories_name ON finance_expense_categories (LOWER(name_en));`);
  const seed = [['Fuel', 'Shidaal', 10], ['Vehicle maintenance', 'Dayactirka gaadiidka', 20], ['Salaries and advances', 'Mushahar iyo hormaris', 30],
    ['Office and supplies', 'Xafiis iyo agabka', 40], ['Utilities', 'Adeegyada (korontada, biyaha)', 50], ['Transport and travel', 'Gaadiid iyo safar', 60], ['Other', 'Kuwo kale', 99]];
  for (const [en, so, sort] of seed) {
    await pool.query(`INSERT INTO finance_expense_categories (name_en, name_so, sort) SELECT $1::varchar, $2::varchar, $3::int WHERE NOT EXISTS (SELECT 1 FROM finance_expense_categories WHERE LOWER(name_en) = LOWER($1::varchar))`, [en, so, sort]);
  }
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS finance_expense_seq;`);
  await pool.query(`CREATE SEQUENCE IF NOT EXISTS finance_income_seq;`);
  await pool.query(financeMovementTableSql('finance_expenses', 'payee', 'expense_date', 'category_id INTEGER NOT NULL REFERENCES finance_expense_categories(id) ON DELETE RESTRICT,'));
  await pool.query(financeMovementTableSql('finance_other_income', 'payer', 'income_date', ''));
  for (const [t, dateCol] of [['finance_expenses', 'expense_date'], ['finance_other_income', 'income_date']]) {
    // Review round: anti-splitting / admin tier / back-dating / idempotent create.
    await pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS requires_admin BOOLEAN NOT NULL DEFAULT FALSE;`);
    await pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS admin_threshold_usd NUMERIC(12,2);`);
    await pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS backdated BOOLEAN NOT NULL DEFAULT FALSE;`);
    await pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS forced_reason VARCHAR(30);`);
    await pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_${t}_idem ON ${t}(recorded_by, idempotency_key) WHERE idempotency_key IS NOT NULL;`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_recorder_created ON ${t}(recorded_by, created_at);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_date ON ${t}(${dateCol} DESC, id DESC);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_zone ON ${t}(zone_id);`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_pending ON ${t}(created_at) WHERE status = 'pending_second';`);
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_finance_expenses_category ON finance_expenses(category_id);`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS finance_expense_attachments (
      id SERIAL PRIMARY KEY,
      expense_id INTEGER NOT NULL REFERENCES finance_expenses(id) ON DELETE RESTRICT,
      original_filename VARCHAR(255) NOT NULL,
      storage_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100),
      file_size INTEGER,
      uploaded_by INTEGER NOT NULL,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_finance_expense_attachments_expense ON finance_expense_attachments(expense_id);`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS finance_adjustments (
      id SERIAL PRIMARY KEY,
      entry_date DATE NOT NULL,
      currency VARCHAR(4) NOT NULL CHECK (currency IN ('USD', 'SLSH')),
      amount NUMERIC(16,2) NOT NULL CHECK (amount <> 0),
      reason TEXT NOT NULL,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      created_by INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS finance_ledger_entries (
      id SERIAL PRIMARY KEY,
      entry_date DATE NOT NULL,
      kind VARCHAR(20) NOT NULL CHECK (kind IN ('income_cashout', 'income_other', 'expense', 'adjustment')),
      currency VARCHAR(4) NOT NULL CHECK (currency IN ('USD', 'SLSH')),
      amount NUMERIC(16,2) NOT NULL CHECK (amount <> 0),
      source_type VARCHAR(30) NOT NULL CHECK (source_type IN ('cashout', 'expense', 'expense_void', 'other_income', 'other_income_void', 'adjustment')),
      source_id INTEGER NOT NULL,
      zone_id INTEGER REFERENCES zones(id) ON DELETE RESTRICT,
      created_by INTEGER,
      memo TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_finance_ledger_source UNIQUE (source_type, source_id, currency, kind)
    );`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_finance_ledger_date ON finance_ledger_entries(entry_date, id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_finance_ledger_currency ON finance_ledger_entries(currency, entry_date, id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_finance_ledger_zone ON finance_ledger_entries(zone_id);`);
  // Append-only: a posted entry is never edited or removed; a mistake is
  // corrected by a compensating entry (or an adjustment), never by rewriting.
  await pool.query(`
    CREATE OR REPLACE FUNCTION finance_ledger_append_only() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'finance_ledger_entries is append-only (use a compensating entry)' USING ERRCODE = '23514';
    END;
    $$ LANGUAGE plpgsql;`);
  await pool.query(`DROP TRIGGER IF EXISTS trg_finance_ledger_append_only ON finance_ledger_entries;`);
  await pool.query(`CREATE TRIGGER trg_finance_ledger_append_only BEFORE UPDATE OR DELETE ON finance_ledger_entries
    FOR EACH ROW EXECUTE FUNCTION finance_ledger_append_only();`);
}


// ============================================================
// Collector money chain, phase 5 — collector-registered customers.
// Additive and idempotent. customers.status gains 'pending' (registered in the
// field by a collector, awaiting the Cashier / Group leader's approval) and
// 'rejected' (declined; kept for the audit trail, never deleted).
// Everything that bills, lists, maps or collects keys on status = 'active',
// so a pending / rejected customer is invisible to money and service until
// approved. registered_via records the origin; client_action_uuid is the
// offline action uuid (UNIQUE per registering user — a replay can never
// create a second customer).
// ============================================================
async function runCustomerRegistrationMigrations() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(7405001)');
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES v2_users(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP;`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS rejected_by INTEGER REFERENCES v2_users(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMP;`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS rejection_reason TEXT;`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS registered_via VARCHAR(20) NOT NULL DEFAULT 'staff';`);
    await client.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS client_action_uuid UUID;`);
    // Replace the status CHECK only when it does not yet allow 'pending'
    // (the constraint is the column's inline one: customers_status_check).
    const defs = (await client.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'customers'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%archived%'`)).rows;
    const current = defs.find((d) => /status/.test(d.def));
    if (!current || !/pending/.test(current.def) || !/rejected/.test(current.def)) {
      if (current) await client.query(`ALTER TABLE customers DROP CONSTRAINT IF EXISTS "${String(current.conname).replace(/"/g, '""')}"`);
      await client.query(`ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_status_check`);
      await client.query(`ALTER TABLE customers ADD CONSTRAINT customers_status_check CHECK (status IN ('active', 'suspended', 'archived', 'pending', 'rejected'))`);
    }
    const hasVia = (await client.query(`SELECT 1 FROM pg_constraint WHERE conrelid = 'customers'::regclass AND conname = 'customers_registered_via_check'`)).rows.length > 0;
    if (!hasVia) await client.query(`ALTER TABLE customers ADD CONSTRAINT customers_registered_via_check CHECK (registered_via IN ('staff', 'collector', 'portal', 'import'))`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_client_action ON customers(registered_by, client_action_uuid) WHERE client_action_uuid IS NOT NULL;`);
  // The approvers' queue and the collector's own list.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_pending ON customers(route_id, created_at) WHERE status = 'pending';`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_registered_by ON customers(registered_by, created_at DESC) WHERE registered_via = 'collector';`);
}

// ============================================================
// Collector money chain, phase 6 — complaints escalation.
//
// The Cashier / Group leader handles complaints of customers in his Sub
// Zones and REPORTS (escalates) one to the district manager (gudoomiye).
// Fully additive and idempotent:
//  - complaints.status gains 'escalated' (the inline CHECK is replaced only
//    when it does not yet allow it; existing rows are untouched);
//  - escalation / return / resolution columns (all nullable or defaulted);
//  - complaint_events: an append-only timeline (UPDATE / DELETE blocked by
//    a trigger);
//  - complaint_alerts_sent: dedupe for the stale-escalation monitor.
// ============================================================
async function runComplaintsEscalationMigrations() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(7406001)');
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS escalated_by INTEGER REFERENCES v2_users(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMP;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS escalation_note TEXT;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS escalation_count INTEGER NOT NULL DEFAULT 0;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS status_before_escalation VARCHAR(20);`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS returned_by INTEGER REFERENCES v2_users(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS returned_at TIMESTAMP;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS return_note TEXT;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS handled_by INTEGER REFERENCES v2_users(id) ON DELETE SET NULL;`);
    await client.query(`ALTER TABLE complaints ADD COLUMN IF NOT EXISTS resolution_note TEXT;`);
    const defs = (await client.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'complaints'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%in_progress%'`)).rows;
    const current = defs.find((d) => /status/.test(d.def));
    if (!current || !/escalated/.test(current.def)) {
      if (current) await client.query(`ALTER TABLE complaints DROP CONSTRAINT IF EXISTS "${String(current.conname).replace(/"/g, '""')}"`);
      await client.query(`ALTER TABLE complaints DROP CONSTRAINT IF EXISTS complaints_status_check`);
      await client.query(`ALTER TABLE complaints ADD CONSTRAINT complaints_status_check CHECK (status IN ('pending', 'in_progress', 'escalated', 'resolved', 'closed'))`);
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS complaint_events (
        id SERIAL PRIMARY KEY,
        complaint_id INTEGER NOT NULL REFERENCES complaints(id) ON DELETE RESTRICT,
        event_type VARCHAR(30) NOT NULL CHECK (event_type IN ('created', 'note', 'status_change', 'escalated', 'returned', 'resolved', 'closed')),
        actor_user_id INTEGER REFERENCES v2_users(id) ON DELETE SET NULL,
        actor_role VARCHAR(30),
        from_status VARCHAR(20),
        to_status VARCHAR(20),
        note TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await client.query(`
      CREATE OR REPLACE FUNCTION complaint_events_append_only() RETURNS trigger AS $fn$
      BEGIN
        RAISE EXCEPTION 'complaint_events is append-only';
      END;
      $fn$ LANGUAGE plpgsql;
    `);
    await client.query(`DROP TRIGGER IF EXISTS trg_complaint_events_append_only ON complaint_events;`);
    await client.query(`CREATE TRIGGER trg_complaint_events_append_only BEFORE UPDATE OR DELETE ON complaint_events FOR EACH ROW EXECUTE FUNCTION complaint_events_append_only();`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS complaint_alerts_sent (
        id SERIAL PRIMARY KEY,
        kind VARCHAR(40) NOT NULL,
        ref_id INTEGER NOT NULL,
        for_date DATE NOT NULL,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (kind, ref_id, for_date)
      );
    `);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_complaint_events_complaint ON complaint_events(complaint_id, id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_complaints_escalated ON complaints(escalated_at) WHERE status = 'escalated';`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_customers_route_id ON customers(route_id);`);
}

// ============================================================
// Collector money chain, phase 1 — collector field collection.
// Additive and idempotent. A collector-recorded payment keeps
// payments.cashier_id meaning "recorded_by" (the collector's user id) and
// carries channel 'collector'. client_action_uuid is the offline action
// uuid the collector app generated: UNIQUE per recording user, so a replay
// of the same action can never create a second payment. client_captured_at
// is the device time the payment was taken in the field (informational —
// every money period still uses created_at, the server time it was
// recorded).
// ============================================================
async function runCollectorMoneyMigrations() {
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS client_action_uuid UUID;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS client_captured_at TIMESTAMPTZ;`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_client_action ON payments(cashier_id, client_action_uuid) WHERE client_action_uuid IS NOT NULL;`);
  // "My collections" / "to hand over": one collector's payments by day.
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_collector_day ON payments(cashier_id, created_at) WHERE channel = 'collector';`);
  // Offline field collections the server could NOT apply on replay (customer
  // left the list, already paid, overpayment, ...). The collector still holds
  // that money, so it never vanishes: it is kept here — idempotent per
  // (collector, action uuid) — counted in his "to hand over" and in
  // "Collectors holding cash", and stays 'open' until an admin or a cashier
  // in scope resolves it with a note (applied manually / returned). The
  // invoice / debt ids are kept as sent (no FK: they may not exist).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS field_collections_unapplied (
      id SERIAL PRIMARY KEY,
      collector_user_id INTEGER NOT NULL REFERENCES v2_users(id) ON DELETE RESTRICT,
      action_uuid UUID NOT NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      invoice_id INTEGER,
      debt_id INTEGER,
      amount NUMERIC NOT NULL CHECK (amount > 0),
      currency VARCHAR(4) NOT NULL CHECK (currency IN ('USD', 'SLSH')),
      method VARCHAR(10) NOT NULL CHECK (method IN ('cash', 'edahab', 'zaad')),
      reference_code VARCHAR(50),
      captured_at TIMESTAMPTZ,
      reject_code VARCHAR(40) NOT NULL,
      reject_message TEXT,
      status VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      resolved_by INTEGER REFERENCES v2_users(id) ON DELETE SET NULL,
      resolved_at TIMESTAMPTZ,
      resolution_note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (collector_user_id, action_uuid),
      CHECK (status <> 'resolved' OR (resolved_by IS NOT NULL AND resolved_at IS NOT NULL AND resolution_note IS NOT NULL))
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_fcu_open ON field_collections_unapplied(collector_user_id) WHERE status = 'open';`);
}

// Risk fix 8 — money integrity checker: one state row with the latest run
// and the hash of the violation set the admins were last told about (the
// daily monitor notifies only when that set changes). Additive, idempotent.
async function runMoneyIntegrityMigrations() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS money_integrity_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_run_at TIMESTAMP,
      last_hash VARCHAR(64),
      last_count INTEGER,
      last_result JSONB,
      notified_hash VARCHAR(64),
      notified_at TIMESTAMP
    );
  `);
}

// ============================================================
// Risk fix 10 — call-back activation code for portal signup accounts.
// Additive and idempotent: four nullable / defaulted columns, and the
// status CHECK gains 'pending_activation'. Existing accounts keep their
// status and get NULL in the new columns (they are unaffected).
// ============================================================
async function runPortalActivationMigrations() {
  await pool.query(`ALTER TABLE customer_portal_accounts ADD COLUMN IF NOT EXISTS activation_code_hash VARCHAR(255);`);
  await pool.query(`ALTER TABLE customer_portal_accounts ADD COLUMN IF NOT EXISTS activation_expires_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE customer_portal_accounts ADD COLUMN IF NOT EXISTS activated_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE customer_portal_accounts ADD COLUMN IF NOT EXISTS activation_attempts INTEGER NOT NULL DEFAULT 0;`);
  const cur = (await pool.query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'customer_portal_accounts'::regclass AND conname = 'customer_portal_accounts_status_check'`)).rows[0];
  if (!cur || !cur.def.includes('pending_activation')) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('LOCK TABLE customer_portal_accounts IN SHARE ROW EXCLUSIVE MODE');
      const again = (await c.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'customer_portal_accounts'::regclass AND conname = 'customer_portal_accounts_status_check'`)).rows[0];
      if (!again || !again.def.includes('pending_activation')) {
        await c.query('ALTER TABLE customer_portal_accounts DROP CONSTRAINT IF EXISTS customer_portal_accounts_status_check');
        await c.query(`ALTER TABLE customer_portal_accounts ADD CONSTRAINT customer_portal_accounts_status_check CHECK (status IN ('active', 'disabled', 'pending_activation'))`);
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
}

// ============================================================
// Debts V2 — real payments on standalone debts, write-off, follow-ups.
// Additive and idempotent. Existing payment rows keep invoice_id NOT NULL
// in practice; the column becomes nullable so a payment can target a
// STANDALONE debt (debt_id) instead. payments_target_check makes the two
// targets mutually exclusive — a payment is on exactly one invoice OR
// exactly one debt — so no payment can ever count against an invoice
// balance AND a debt balance. amount_debt_currency is that payment's value
// FROZEN in the debt's own currency (same principle as
// amount_invoice_currency for invoices).
// ============================================================
async function runDebtsV2Migrations() {
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS debt_id INTEGER REFERENCES debts(id) ON DELETE RESTRICT;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS amount_debt_currency NUMERIC;`);
  const nn = await pool.query(
    `SELECT is_nullable FROM information_schema.columns WHERE table_name = 'payments' AND column_name = 'invoice_id' AND table_schema = current_schema()`);
  if (nn.rows[0] && nn.rows[0].is_nullable === 'NO') {
    await pool.query(`ALTER TABLE payments ALTER COLUMN invoice_id DROP NOT NULL;`);
  }
  await addCheckIfMissing('payments', 'payments_target_check', `(invoice_id IS NULL) <> (debt_id IS NULL)`);
  await addCheckIfMissing('payments', 'payments_debt_amount_check', `debt_id IS NULL OR (amount_debt_currency IS NOT NULL AND amount_debt_currency > 0 AND method <> 'debt')`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_debt_id ON payments(debt_id) WHERE debt_id IS NOT NULL;`);
  // Traceability only: an INVOICE payment taken from the Debts page against
  // an auto-tracked debt records which debt it was collected for. Never read
  // by any balance computation (the invoice payment itself drives the
  // auto-debt sync); used for debt payment history and "collected this month".
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS collected_via_debt_id INTEGER REFERENCES debts(id) ON DELETE SET NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_collected_via_debt ON payments(collected_via_debt_id) WHERE collected_via_debt_id IS NOT NULL;`);

  // debts.status gains 'written_off' (admin-only, reasoned, standalone/manual debts).
  await pool.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS written_off_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS written_off_by INTEGER;`);
  await pool.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS written_off_reason TEXT;`);
  await pool.query(`ALTER TABLE debts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP;`);
  const st = await pool.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
     WHERE conrelid = 'debts'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%status%'`);
  const statusCheck = st.rows.find((r) => /'unpaid'/.test(r.def));
  if (!statusCheck || !statusCheck.def.includes('written_off')) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('LOCK TABLE debts IN SHARE ROW EXCLUSIVE MODE');
      if (statusCheck) await c.query(`ALTER TABLE debts DROP CONSTRAINT IF EXISTS ${statusCheck.conname}`);
      await c.query(`ALTER TABLE debts DROP CONSTRAINT IF EXISTS debts_status_check`);
      await c.query(`ALTER TABLE debts ADD CONSTRAINT debts_status_check CHECK (status IN ('unpaid','paid','written_off'))`);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  await addCheckIfMissing('debts', 'debts_write_off_reason_check', `status <> 'written_off' OR (written_off_reason IS NOT NULL AND written_off_at IS NOT NULL)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_debts_created_at ON debts(created_at);`);

  // Follow-up log (calls / visits / messages) with optional promise to pay.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS debt_followups (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      debt_id INTEGER REFERENCES debts(id) ON DELETE SET NULL,
      kind VARCHAR(20) NOT NULL CHECK (kind IN ('call','visit','message','other')),
      note TEXT,
      promise_date DATE,
      promise_amount NUMERIC CHECK (promise_amount IS NULL OR promise_amount > 0),
      promise_currency VARCHAR(4) CHECK (promise_currency IS NULL OR promise_currency IN ('USD','SLSH')),
      created_by INTEGER,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_debt_followups_debt ON debt_followups(debt_id, created_at DESC) WHERE debt_id IS NOT NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_debt_followups_customer ON debt_followups(customer_id, created_at DESC);`);

  // Debt-marked -> real conversion links (fix round). A debt-marked row
  // consumed by a debt collection is reversed with converted_by_payment_id =
  // the real payment; a partly used remainder is re-recorded as a new
  // debt-marked row with leftover_of_payment_id = the real payment. Reports,
  // Transactions and pre-V2 cashout re-displays use these links so a
  // conversion never changes a closed period's figures.
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS converted_by_payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS leftover_of_payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_converted_by ON payments(converted_by_payment_id) WHERE converted_by_payment_id IS NOT NULL;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_leftover_of ON payments(leftover_of_payment_id) WHERE leftover_of_payment_id IS NOT NULL;`);

  // Idempotency for POST /debts/:id/collect: one stored outcome per
  // (Idempotency-Key, user). Written in the payment's own transaction, so a
  // failed attempt leaves no key behind and a retry is processed normally.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS debt_collect_requests (
      idem_key VARCHAR(100) NOT NULL,
      user_id INTEGER NOT NULL,
      debt_id INTEGER NOT NULL,
      payment_id INTEGER,
      response JSONB,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (idem_key, user_id)
    );
  `);

  // One-time, idempotent backfill: open auto debts whose invoice was voided
  // before voiding closed them (routes/invoices.js) are written off, so the
  // Debts page, reports and the customer portal agree. settled_by stays NULL.
  await pool.query(`
    UPDATE debts d SET status = 'written_off', written_off_at = NOW(), written_off_by = NULL,
           written_off_reason = 'Invoice voided (Debts V2 backfill)', updated_at = NOW()
    FROM invoices i
    WHERE i.id = d.invoice_id AND d.source = 'auto_invoice' AND d.status = 'unpaid' AND i.status = 'voided'`);
}

// ============================================================
// Cashout V2 — per-currency/per-method breakdown, denomination counts,
// tolerance + admin escalation, deposits, overdue alerts. Additive and
// idempotent only: every legacy cashouts column keeps its meaning; existing
// rows get NULL breakdown/count_detail/variance_status and needs_admin FALSE.
// ============================================================
async function runCashoutV2Migrations() {
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS breakdown JSONB;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS count_detail JSONB;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS needs_admin BOOLEAN NOT NULL DEFAULT FALSE;`);
  // balanced | shortage | surplus, judged against the tolerance at creation.
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS variance_status VARCHAR(20);`);
  await addCheckIfMissing('cashouts', 'cashouts_variance_status_check', `variance_status IS NULL OR variance_status IN ('balanced', 'shortage', 'surplus')`);
  // The larger of the net shortage and the gross per-currency cash shortage (USD).
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS control_shortage_usd NUMERIC;`);
  // Settings snapshot at creation, so a later settings change never re-judges an old cashout.
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS tolerance_usd NUMERIC;`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS admin_threshold_usd NUMERIC;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_needs_admin ON cashouts(needs_admin) WHERE needs_admin;`);

  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS cashout_tolerance_usd NUMERIC NOT NULL DEFAULT 1;`);
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS cashout_admin_threshold_usd NUMERIC NOT NULL DEFAULT 10;`);
  await addCheckIfMissing('company_settings', 'company_settings_cashout_tolerance_check', 'cashout_tolerance_usd >= 0');
  await addCheckIfMissing('company_settings', 'company_settings_cashout_threshold_check', 'cashout_admin_threshold_usd >= 0');
  await addCheckIfMissing('company_settings', 'company_settings_cashout_tol_le_thr_check', 'cashout_tolerance_usd <= cashout_admin_threshold_usd');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashout_deposit_accounts (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      type VARCHAR(10) NOT NULL CHECK (type IN ('safe', 'bank', 'mobile')),
      account_ref VARCHAR(100),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by INTEGER,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cashout_deposit_accounts_name ON cashout_deposit_accounts (LOWER(name));`);

  // One row per deposit of approved cashout cash. Never deleted: a mistaken
  // (unverified) deposit is voided with a reason.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashout_deposits (
      id SERIAL PRIMARY KEY,
      cashout_id INTEGER NOT NULL REFERENCES cashouts(id) ON DELETE RESTRICT,
      deposit_account_id INTEGER NOT NULL REFERENCES cashout_deposit_accounts(id) ON DELETE RESTRICT,
      currency VARCHAR(10) NOT NULL CHECK (currency IN ('USD', 'SLSH')),
      amount NUMERIC NOT NULL CHECK (amount > 0),
      attachment_id INTEGER REFERENCES cashout_attachments(id) ON DELETE RESTRICT,
      note TEXT,
      deposited_by INTEGER NOT NULL,
      deposited_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      verified_by INTEGER,
      verified_at TIMESTAMP,
      voided_at TIMESTAMP,
      voided_by INTEGER,
      voided_reason TEXT,
      CONSTRAINT cashout_deposit_verify_fields CHECK ((verified_at IS NULL) = (verified_by IS NULL)),
      CONSTRAINT cashout_deposit_void_fields CHECK (voided_at IS NULL OR (voided_by IS NOT NULL AND voided_reason IS NOT NULL)),
      CONSTRAINT cashout_deposit_not_verified_and_void CHECK (voided_at IS NULL OR verified_at IS NULL)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashout_deposits_cashout ON cashout_deposits(cashout_id);`);

  // ---- Fix round (independent review) ----
  // Exact payment ids a V2 cashout covered (coverage + detail recomputation).
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS covered_payment_ids INTEGER[];`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_cashouts_covered_ids ON cashouts USING GIN (covered_payment_ids);`);
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS deposit_exempt BOOLEAN NOT NULL DEFAULT FALSE;`);
  // One system marker row: when Cashout V2 was first installed. The first
  // boot that creates it exempts pre-V2 cashouts that were already approved
  // from the deposit step (their cash was handled the old way).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashout_v2_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      installed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const firstInstall = await pool.query(`INSERT INTO cashout_v2_meta (id) VALUES (1) ON CONFLICT (id) DO NOTHING RETURNING installed_at`);
  if (firstInstall.rows.length) {
    await pool.query(
      `UPDATE cashouts SET deposit_exempt = TRUE
       WHERE status = 'approved' AND created_at < $1 AND (breakdown IS NULL OR breakdown->>'mode' <> 'counted')`,
      [firstInstall.rows[0].installed_at]);
  }
  // Lower bound of the uncovered-payments scan / monitor (admin-editable);
  // NULL = cashout_v2_meta.installed_at.
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS cashout_v2_since TIMESTAMP;`);
  // Legacy pending cashouts whose shortage is above the threshold need an admin.
  await pool.query(
    `UPDATE cashouts SET needs_admin = TRUE
     WHERE status = 'pending' AND NOT needs_admin AND breakdown IS NULL
       AND shortage > COALESCE((SELECT cashout_admin_threshold_usd FROM company_settings WHERE id = 1), 10)`);
  // A rejected/voided cashout's shortage is 'cancelled' (never payroll-deductible).
  await pool.query(`ALTER TABLE cashout_shortages ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE cashout_shortages ADD COLUMN IF NOT EXISTS cancelled_by INTEGER;`);
  await pool.query(`ALTER TABLE cashout_shortages ADD COLUMN IF NOT EXISTS cancelled_reason TEXT;`);
  const sc = await pool.query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'cashout_shortages'::regclass AND conname = 'cashout_shortages_status_check'`);
  if (!sc.rows.length || !sc.rows[0].def.includes('cancelled')) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('LOCK TABLE cashout_shortages IN SHARE ROW EXCLUSIVE MODE');
      const again = await c.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'cashout_shortages'::regclass AND conname = 'cashout_shortages_status_check'`);
      if (!again.rows.length || !again.rows[0].def.includes('cancelled')) {
        await c.query('ALTER TABLE cashout_shortages DROP CONSTRAINT IF EXISTS cashout_shortages_status_check');
        await c.query(`ALTER TABLE cashout_shortages ADD CONSTRAINT cashout_shortages_status_check CHECK (status IN ('unpaid', 'paid', 'cancelled'))`);
      }
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }
  // A deposit slip backs at most one live deposit.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cashout_deposits_attachment ON cashout_deposits(attachment_id) WHERE attachment_id IS NOT NULL AND voided_at IS NULL;`);
  // One recorded eDahab payment per reference code (same guard as ZAAD).
  await pool.query(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM payments WHERE method = 'edahab' AND status = 'recorded' AND reference_code IS NOT NULL
                 GROUP BY reference_code HAVING COUNT(*) > 1) THEN
        RAISE WARNING 'duplicate recorded eDahab reference codes exist; skipping uq_payments_edahab_reference';
      ELSE
        CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_edahab_reference ON payments(reference_code)
          WHERE method = 'edahab' AND status = 'recorded' AND reference_code IS NOT NULL;
      END IF;
    END $$;
  `);

  // ---- Cashier ↔ Sub Zone assignment, assignment snapshot, statements ----
  // One cashier per Sub Zone (a cashier may hold many). FK-less on purpose,
  // validated in routes/routesEntity.js (active cashier of the same district).
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS cashier_user_id INTEGER;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_routes_cashier_user_id ON routes(cashier_user_id) WHERE cashier_user_id IS NOT NULL;`);
  // What the assignment panel showed when the cashout was created.
  await pool.query(`ALTER TABLE cashouts ADD COLUMN IF NOT EXISTS assignment_snapshot JSONB;`);
  // Merchant statements are a new attachment document type; `kind` groups
  // attachments: statement | signed | other (derived from document_type).
  const dt = await pool.query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'cashout_attachments'::regclass AND conname = 'cashout_attachments_document_type_check'`);
  if (!dt.rows.length || !dt.rows[0].def.includes('merchant_statement')) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('LOCK TABLE cashout_attachments IN SHARE ROW EXCLUSIVE MODE');
      const again = await c.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'cashout_attachments'::regclass AND conname = 'cashout_attachments_document_type_check'`);
      if (!again.rows.length || !again.rows[0].def.includes('merchant_statement')) {
        await c.query('ALTER TABLE cashout_attachments DROP CONSTRAINT IF EXISTS cashout_attachments_document_type_check');
        await c.query(`ALTER TABLE cashout_attachments ADD CONSTRAINT cashout_attachments_document_type_check CHECK (document_type IN (
          'signed_cashout_form', 'deposit_slip', 'cash_handover_evidence', 'receipt', 'shortage_explanation', 'approval_document', 'other', 'merchant_statement'))`);
      }
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }
  await pool.query(`ALTER TABLE cashout_attachments ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'other';`);
  await addCheckIfMissing('cashout_attachments', 'cashout_attachments_kind_check', `kind IN ('statement', 'signed', 'other')`);
  await pool.query(`UPDATE cashout_attachments SET kind = 'signed' WHERE document_type = 'signed_cashout_form' AND kind <> 'signed';`);
  await pool.query(`UPDATE cashout_attachments SET kind = 'statement' WHERE document_type = 'merchant_statement' AND kind <> 'statement';`);

  // Monitor dedupe: one row per alert already sent (kind, item, local day).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cashout_alerts_sent (
      id SERIAL PRIMARY KEY,
      kind VARCHAR(40) NOT NULL,
      ref_id INTEGER NOT NULL,
      for_date DATE NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (kind, ref_id, for_date)
    );
  `);
}

// Fleet module upgrade (dashboard, fuel efficiency + receipts, maintenance
// workflow, truck photo, assignment history, expiry alerts, GPS trips).
// Additive and idempotent: ADD COLUMN IF NOT EXISTS, CREATE TABLE IF NOT
// EXISTS, and every constraint change guarded by a pg_constraint lookup.
async function addCheckIfMissing(table, name, expr) {
  const r = await pool.query(
    `SELECT 1 FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2`, [table, name]);
  if (r.rows.length) return;
  await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`);
}

async function runFleetUpgradeMigrations() {
  // Fuel: currency, price per liter, station, receipt file.
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS currency VARCHAR(4) NOT NULL DEFAULT 'USD';`);
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS price_per_liter NUMERIC(14,4);`);
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS station VARCHAR(150);`);
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS receipt_storage_path TEXT;`);
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS receipt_original_filename VARCHAR(255);`);
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS receipt_mime_type VARCHAR(100);`);
  await addCheckIfMissing('truck_fuel_records', 'truck_fuel_records_currency_check', `currency IN ('USD', 'SLSH')`);
  // Rows logged before currency existed defaulted to 'USD', but nobody knows
  // whether those amounts were USD or SLSH: mark exactly those rows
  // unconfirmed, once, when the flag column is first created. New rows are
  // always confirmed.
  const hasConfirmed = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'truck_fuel_records' AND column_name = 'currency_confirmed'`);
  if (!hasConfirmed.rows.length) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL lock_timeout = '5s'`);
      await c.query('LOCK TABLE truck_fuel_records IN SHARE ROW EXCLUSIVE MODE');
      // Another booting instance may have added it while we waited.
      const again = await c.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'truck_fuel_records' AND column_name = 'currency_confirmed'`);
      if (!again.rows.length) {
        await c.query(`ALTER TABLE truck_fuel_records ADD COLUMN currency_confirmed BOOLEAN NOT NULL DEFAULT TRUE`);
        await c.query(`UPDATE truck_fuel_records SET currency_confirmed = FALSE`);
      }
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      if (err.code !== '55P03') throw err; // lock_not_available
      console.warn('[fleet migration] truck_fuel_records is busy; legacy-currency migration skipped, will retry on next boot.');
    } finally {
      c.release();
    }
  }

  // Fuel edit accountability: who/when last edited + one revision row per edit.
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE truck_fuel_records ADD COLUMN IF NOT EXISTS edited_by INTEGER;`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS truck_fuel_record_revisions (
      id SERIAL PRIMARY KEY,
      fuel_record_id INTEGER NOT NULL REFERENCES truck_fuel_records(id) ON DELETE CASCADE,
      changed_by INTEGER NOT NULL,
      changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reason TEXT NOT NULL,
      before JSONB NOT NULL DEFAULT '{}'::jsonb,
      after JSONB NOT NULL DEFAULT '{}'::jsonb
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_fuel_revisions_record ON truck_fuel_record_revisions(fuel_record_id, changed_at DESC);`);

  // Maintenance: status workflow. Existing rows default to 'completed'
  // (they were all finished jobs); completed_at is backfilled from created_at.
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'completed';`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS scheduled_date DATE;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS odometer_at_service INTEGER;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS next_service_km INTEGER;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS interval_km INTEGER;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS interval_days INTEGER;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS parts JSONB NOT NULL DEFAULT '[]'::jsonb;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS currency VARCHAR(4) NOT NULL DEFAULT 'USD';`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS receipt_storage_path TEXT;`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS receipt_original_filename VARCHAR(255);`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS receipt_mime_type VARCHAR(100);`);
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP;`);
  await pool.query(`UPDATE truck_maintenance_records SET completed_at = created_at WHERE status = 'completed' AND completed_at IS NULL;`);
  await addCheckIfMissing('truck_maintenance_records', 'truck_maintenance_records_status_check', `status IN ('scheduled', 'in_progress', 'completed')`);
  await addCheckIfMissing('truck_maintenance_records', 'truck_maintenance_records_currency_check', `currency IN ('USD', 'SLSH')`);
  await addCheckIfMissing('truck_maintenance_records', 'truck_maintenance_records_cost_nonneg_check', 'cost >= 0');
  // Relax the original inline CHECK (cost > 0) so a scheduled job can carry
  // cost 0 — dropped ONLY when its definition is exactly that rule. The route
  // still requires cost > 0 for a completed job.
  const oldChecks = await pool.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
     WHERE conrelid = 'truck_maintenance_records'::regclass AND contype = 'c'`);
  for (const c of oldChecks.rows) {
    if (c.conname === 'truck_maintenance_records_cost_nonneg_check' || !/\bcost\b/.test(c.def)) continue;
    if (/^CHECK \(\(cost > \(?0\)?(::numeric)?\)\)$/.test(c.def)) {
      await pool.query(`ALTER TABLE truck_maintenance_records DROP CONSTRAINT ${c.conname}`);
    } else {
      console.warn(`[fleet migration] left maintenance cost constraint ${c.conname} in place (unexpected definition: ${c.def}); scheduled jobs with cost 0 may be rejected.`);
    }
  }
  // Truck status before a job put it into maintenance (restored on completion).
  await pool.query(`ALTER TABLE truck_maintenance_records ADD COLUMN IF NOT EXISTS truck_status_before VARCHAR(20);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_maintenance_status ON truck_maintenance_records(truck_id, status);`);

  // Truck photo.
  await pool.query(`ALTER TABLE trucks ADD COLUMN IF NOT EXISTS photo_storage_path TEXT;`);
  await pool.query(`ALTER TABLE trucks ADD COLUMN IF NOT EXISTS photo_mime_type VARCHAR(100);`);

  // Collector/driver assignment history, written by PUT /trucks/:id.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS truck_assignment_history (
      id SERIAL PRIMARY KEY,
      truck_id INTEGER NOT NULL REFERENCES trucks(id) ON DELETE CASCADE,
      collector_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      driver_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      from_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      to_at TIMESTAMPTZ,
      changed_by INTEGER
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_truck_assignment_history_truck ON truck_assignment_history(truck_id, from_at DESC);`);
  // Seed the current assignment for trucks that have none recorded yet.
  await pool.query(`
    INSERT INTO truck_assignment_history (truck_id, collector_id, driver_id, from_at)
    SELECT t.id, t.collector_id, t.driver_id, COALESCE(t.updated_at, t.created_at, NOW())
    FROM trucks t
    WHERE (t.collector_id IS NOT NULL OR t.driver_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM truck_assignment_history h WHERE h.truck_id = t.id);
  `);

  // One row per alert already sent (document expiry thresholds, maintenance
  // due per record per day) so the hourly monitor never repeats itself.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS fleet_alerts_sent (
      id SERIAL PRIMARY KEY,
      truck_id INTEGER NOT NULL REFERENCES trucks(id) ON DELETE CASCADE,
      kind VARCHAR(40) NOT NULL,
      ref_id INTEGER NOT NULL DEFAULT 0,
      threshold INTEGER NOT NULL DEFAULT 0,
      for_date DATE NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (truck_id, kind, ref_id, threshold, for_date)
    );
  `);

  // GPS distance per truck per company-local day (materialised hourly).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS truck_daily_distance (
      id SERIAL PRIMARY KEY,
      truck_id INTEGER NOT NULL REFERENCES trucks(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      km NUMERIC(10,2) NOT NULL DEFAULT 0,
      points INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (truck_id, day)
    );
  `);

  // Daily lists ("Today's list"): every morning each Sub Zone with work days
  // and a collector gets an auto-generated batch for the day (lib/dailyLists.js).
  // All additive / nullable / defaulted — existing rows are untouched.
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS truck_id INTEGER REFERENCES trucks(id) ON DELETE SET NULL;`);
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS work_days JSONB;`);
  await pool.query(`ALTER TABLE collection_cycles ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT FALSE;`);
  await pool.query(`ALTER TABLE batches ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT FALSE;`);
  // When the morning run closed this auto list (upper bound for late offline marks).
  await pool.query(`ALTER TABLE batches ADD COLUMN IF NOT EXISTS auto_closed_at TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS carried_over_from DATE;`);
  // Set on an auto-list 'missed' row whose carry-over was ended by hand
  // (customer removed from a later list, or resolved by a late offline mark).
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS carry_resolved_at TIMESTAMP;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_batches_auto_start ON batches(start_date) WHERE auto_generated;`);
  // Hard idempotency guards. Never fail boot on live data: skip with a warning
  // if duplicates already exist (the generator's own existence checks still hold).
  const dupAutoCycle = await pool.query(`SELECT 1 FROM collection_cycles WHERE auto GROUP BY zone_id, start_date HAVING COUNT(*) > 1 LIMIT 1`);
  if (dupAutoCycle.rows.length === 0) {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cycles_auto_zone_month ON collection_cycles (zone_id, start_date) WHERE auto;`);
  } else {
    console.warn('WARNING: duplicate auto collection cycles exist; skipping uq_cycles_auto_zone_month.');
  }
  // Cancelled auto batches stay in the index on purpose: a supervisor who
  // cancels today's auto batch must not see the generator recreate it.
  const dupAutoBatch = await pool.query(`SELECT 1 FROM batches WHERE auto_generated
    GROUP BY route_id, start_date, customer_type, COALESCE(commercial_shift, '-') HAVING COUNT(*) > 1 LIMIT 1`);
  if (dupAutoBatch.rows.length === 0) {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_batches_auto_daily
      ON batches (route_id, start_date, customer_type, COALESCE(commercial_shift, '-')) WHERE auto_generated;`);
  } else {
    console.warn('WARNING: duplicate auto batches exist; skipping uq_batches_auto_daily.');
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_list_runs (
      id SERIAL PRIMARY KEY,
      run_date DATE NOT NULL,
      started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP,
      created_batches INTEGER NOT NULL DEFAULT 0,
      customers INTEGER NOT NULL DEFAULT 0,
      closed_batches INTEGER NOT NULL DEFAULT 0,
      skipped JSONB NOT NULL DEFAULT '[]',
      error TEXT,
      triggered_by INTEGER
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_daily_list_runs_date ON daily_list_runs(run_date, id DESC);`);

  // Proof of service (geofence on Serviced marks) + route order ("next house").
  // All additive / nullable / defaulted — existing rows are untouched.
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS proof_radius_m INTEGER NOT NULL DEFAULT 50;`);
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS proof_require_photo BOOLEAN NOT NULL DEFAULT FALSE;`);
  // Distance (m) between the phone and the customer at a Serviced mark.
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS proof_distance_m INTEGER;`);
  // 'no_customer_location' | 'override' | NULL (geofence passed).
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS proof_flag VARCHAR(30);`);
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS proof_override_reason TEXT;`);
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS proof_override_by INTEGER;`);
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS visit_order INTEGER;`);
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS start_lat NUMERIC(10,6);`);
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS start_lng NUMERIC(10,6);`);
  // Geofence rollout time: the existing settings row gets the moment this
  // column is first added (later boots leave it alone); Serviced marks with
  // no phone GPS captured before it are accepted as 'legacy_no_gps'.
  await pool.query(`ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS proof_enforced_from TIMESTAMPTZ DEFAULT NOW();`);
  // GPS accuracy (m) the phone reported with a Serviced mark.
  await pool.query(`ALTER TABLE batch_customers ADD COLUMN IF NOT EXISTS proof_accuracy_m INTEGER;`);
  // Groups V2: richer Group / Zone / Sub Zone master data. All additive,
  // nullable, no defaults — existing rows keep NULL and behave exactly as
  // before. Hierarchy/daily-list/billing logic does not read these columns
  // (except default_work_days, which only seeds a NEW Sub Zone's work_days
  // when the create request omits them).
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS leader_user_id INTEGER REFERENCES v2_users(id) ON DELETE SET NULL;`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS description TEXT;`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS center_lat NUMERIC(10,6);`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS center_lng NUMERIC(10,6);`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS default_work_days JSONB;`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS default_billing_type VARCHAR(10) CHECK (default_billing_type IN ('monthly', 'daily'));`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS default_fee_currency VARCHAR(4) CHECK (default_fee_currency IN ('USD', 'SLSH'));`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS default_fee NUMERIC CHECK (default_fee >= 0);`);
  await pool.query(`ALTER TABLE groups ADD COLUMN IF NOT EXISTS notes TEXT;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_groups_leader_user_id ON groups(leader_user_id) WHERE leader_user_id IS NOT NULL;`);
  await pool.query(`ALTER TABLE group_zones ADD COLUMN IF NOT EXISTS description TEXT;`);
  await pool.query(`ALTER TABLE group_zones ADD COLUMN IF NOT EXISTS notes TEXT;`);
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS description TEXT;`);
  await pool.query(`ALTER TABLE routes ADD COLUMN IF NOT EXISTS notes TEXT;`);
  // Open auto lists for today or later generated before visit_order existed
  // get a visit order now (lazy require: lib/dailyLists requires this module).
  try {
    await require('./lib/dailyLists').backfillVisitOrder();
  } catch (e) {
    console.warn('WARNING: visit order backfill failed:', e.message);
  }
}

// Allowed auth_events.event values. Adding one here is picked up on the
// next boot by ensureAuthEventsCheck() below.
const AUTH_EVENT_TYPES = ['login_success', 'login_failed', 'locked', '2fa_failed', '2fa_enabled', '2fa_reset_by_admin', 'logout', 'password_changed'];

// The CHECK constraint is replaced ONLY when its current value list
// differs from AUTH_EVENT_TYPES — a normal boot touches nothing. The
// replacement runs in one transaction behind a self-conflicting table
// lock, re-reading the definition after the lock is held, so two
// processes booting at once can't both drop/add (the loser sees the
// winner's constraint and does nothing). It is added NOT VALID (no full
// scan under the exclusive lock) and validated afterwards under the
// weaker SHARE UPDATE EXCLUSIVE lock.
function constraintValues(def) {
  if (!def) return null;
  return [...def.matchAll(/'([^']*)'/g)].map((m) => m[1]).sort();
}
async function readAuthEventsCheck(client) {
  const r = await client.query(
    `SELECT pg_get_constraintdef(c.oid) AS def, c.convalidated
     FROM pg_constraint c
     WHERE c.conrelid = 'auth_events'::regclass AND c.conname = 'auth_events_event_check'`
  );
  return r.rows[0] || null;
}
async function ensureAuthEventsCheck() {
  const wanted = [...AUTH_EVENT_TYPES].sort();
  const same = (row) => row && JSON.stringify(constraintValues(row.def)) === JSON.stringify(wanted);
  const current = await readAuthEventsCheck(pool);
  if (same(current) && current.convalidated) return;

  const client = await pool.connect();
  let needsValidate = false;
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE auth_events IN SHARE ROW EXCLUSIVE MODE');
    const locked = await readAuthEventsCheck(client);
    if (!same(locked)) {
      const list = AUTH_EVENT_TYPES.map((e) => `'${e.replace(/'/g, "''")}'`).join(', ');
      await client.query('ALTER TABLE auth_events DROP CONSTRAINT IF EXISTS auth_events_event_check');
      await client.query(`ALTER TABLE auth_events ADD CONSTRAINT auth_events_event_check CHECK (event IN (${list})) NOT VALID`);
      needsValidate = true;
    } else {
      needsValidate = !locked.convalidated;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (needsValidate) {
    await pool.query('ALTER TABLE auth_events VALIDATE CONSTRAINT auth_events_event_check');
  }
}

async function logPortalAudit({ portalAccountId = null, customerId = null, action, ipAddress = null, details = null }) {
  await pool.query(
    `INSERT INTO customer_portal_audit_log (portal_account_id, customer_id, action, ip_address, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [portalAccountId, customerId, action, ipAddress, details ? JSON.stringify(details) : null]
  );
}

async function logAudit({ actorId, actorUsername, action, entityType, entityId, before, after }) {
  await pool.query(
    `INSERT INTO v2_audit_log (actor_id, actor_username, action, entity_type, entity_id, before_data, after_data)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [actorId, actorUsername, action, entityType, entityId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]
  );
}

module.exports = { pool, runMigrations, runCashoutV2Migrations, runDebtsV2Migrations, logAudit, logPortalAudit, ensureAuthEventsCheck, AUTH_EVENT_TYPES, SESSION_TIMEZONE, checkServerDefaultTimezone, verifySessionTimezone };
