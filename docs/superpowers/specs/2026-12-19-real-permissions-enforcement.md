# Real permissions enforcement (Roles & Permissions page → backend)

Status: PROPOSAL (not implemented). Date: 2026-12-19.

## 1. Problem (verified in code)

- The Roles & Permissions grid (`routes/roles.js`, tables `permissions`, `role_permissions`) only drives
  **visibility**: `GET /v2/auth/my-permissions` → `Sidebar.jsx` / `RoleGate`.
- Every API route authorizes with `requireRole('admin','cashier',...)` (`middleware/auth.js`), a hard-coded list of
  role keys, ~45 route files. `req.user.permissions` is resolved live (`lib/accessResolution.js`) but **no route reads it**.
- Consequences:
  1. Ticking a box for a role does not grant API access.
  2. Unticking hides a menu item only; direct URL / API still work.
  3. A custom role gets 403 on almost everything (its key is in no `requireRole` list).
  4. Newer money-chain features (cashout level 2, finance ledger, My collectors audit, pending customers)
     have no permission keys at all.

## 2. Goals / non-goals

Goals
- A permission tick is the single source of truth for "can this role call this endpoint".
- **Zero behaviour change** for the 6 system roles at the moment of cut-over.
- Custom roles become genuinely usable.
- Admin keeps full bypass (unchanged) and can never lock himself out.

Non-goals
- Data scope stays code-enforced and is NOT configurable: zone scope (`zoneScope.js`), cashier scope
  (`cashierScope.js`), collector ownership, "own data only" rules.
- Dual-control invariants stay hard-coded (a person cannot second-confirm his own cashout, two distinct
  confirmers, thresholds). Permissions decide who may *attempt*; invariants decide whether it *succeeds*.
- Customer-portal auth (separate system) is untouched.

## 3. Design

### 3.1 Permission model
- Keep `module.view` (menu) and add action keys `module.action` (e.g. `cashouts.approve`, `finance.expense_create`).
- Naming: `<module>.<action>`; actions limited to `view | create | update | delete | approve | export | manage`
  plus a few domain ones (`record_payment`, `second_confirm`, `acknowledge`).
- Inventory step: generate the full list by scanning every `requireRole(...)` call and grouping
  (route, method) → required role set. Output a CSV/table committed to docs for review before coding.

### 3.2 Middleware
- New `requirePermission(key)` in `middleware/auth.js`:
  - 401 if no `req.user`; admin passes (as today); else pass iff `req.user.permissions.includes(key)`; else 403 (same error shape).
  - Fail closed: empty/undefined permissions → 403.
- Optional `requirePermission.any(k1,k2)` for endpoints that serve several actions.
- `requireRole` stays for endpoints that are inherently role-semantic (e.g. customer-portal, collector-only PWA
  endpoints that rely on `collector` identity), documented per route.

### 3.3 Cut-over strategy (no big bang)
For each route file, in one small PR:
1. Seed the new permission keys and grant them to exactly the roles currently listed in that route's `requireRole`
   (idempotent migration, `ON CONFLICT DO NOTHING`).
2. Replace `requireRole(...)` with `requirePermission(key)`.
3. Add an **equivalence test**: for every system role × every endpoint of the file, status before == status after
   (matrix generated from the old role lists).
4. Add a **custom-role test**: role with only key K gets 2xx on the endpoint for K and 403 elsewhere.

Important seeding rule: the existing seed does `INSERT ... ON CONFLICT DO NOTHING` on every boot, so a tick the owner
removed from a system role is re-added at each restart. Before enforcement this must change to
"seed only when the permission row is first created" (track `permissions.seeded_at` or compare existing rows), otherwise
unticking a box would silently revert on deploy.

### 3.4 Safety rails
- Roles page cannot remove `roles.manage` / `users.manage` from the last role that grants them, and cannot edit the
  `admin` role at all (admin bypass is code-level).
- Audit every grant/revoke (already logged as `role_permissions` update; add before/after diff).
- Permission changes take effect next request (already live-resolved) — keep it, add a short in-request cache only if
  profiling shows a cost (one indexed query per request today).
- Startup self-check: every key referenced by `requirePermission(...)` must exist in `permissions`, otherwise the
  server refuses to boot (prevents a typo from locking everyone out).

### 3.5 Order of work (lowest risk first)
1. Read-only modules: dashboard, calendar, map, documents, reports (view), hr_reports, audit.
2. Master data: customers, zones/groups/routes, trucks, fleet, inventory, procurement, HR/payroll.
3. Billing/payments/invoices/debts.
4. **Money chain last**: cashouts level 1/2, finance ledger, collector money, customer registration, complaints,
   leader audit. Each needs invariant tests re-run (dual control, scope, anti-splitting).
5. Roles page UI: group the new action keys per module, add a "what this unlocks" help text, and remove the
   "may still be denied by the backend" warning once all routes are migrated.

## 4. Risks and mitigations
| Risk | Mitigation |
|---|---|
| Role loses access after cut-over | Equivalence test matrix per route file; full suite normal + TZ run |
| Owner unticks critical box and breaks the chain | Rails in 3.4; confirm dialog listing affected pages/endpoints |
| Permission explosion (hard to manage) | Limited action vocabulary; group by module in UI; role templates |
| Seed re-adds removed ticks | Seed-once change in 3.3 (must ship FIRST) |
| Collector PWA / offline replay uses role checks | Keep `requireRole('collector')` where identity, not capability, is the rule |

## 5. Effort / rollout
- Seed-once fix + `requirePermission` + startup self-check + inventory CSV: 1 PR.
- Then ~8–10 route-file batches, each independently deployable and revertible; deploy gating per project rules
  (ask before every production deploy, backup first).
- No schema destruction; migrations additive only.

## 6. Open questions for the owner
1. Should custom roles be able to see/act on money-chain pages, or stay admin/finance-system-role only?
2. Do you want role templates (e.g. "Branch accountant") when creating a role?
3. Is anything in the current grid (e.g. `inventory_adjustments`) intentionally admin-only forever?
