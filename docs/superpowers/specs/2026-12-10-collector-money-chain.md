# Collector money chain: field collection, two-level cashout, finance ledger

Date: 2026-12-10. Owner decisions (confirmed in chat):
- Chain is TWO-LEVEL: Collector → Cashier/Leader (cashout 1, at the office) → Head of Finance (cashout 2, all districts) → Owner.
- The final money is received by TWO people; every final receipt (and every expense above the threshold) needs BOTH to confirm (dual control).
- Money OUT (expenses) is added now: expense register + cash ledger (in / out / balance) + owner reports.
- A collector can register new customers; they start as "pending" and the Cashier/Leader of the group approves them.
- Role mapping: collector = collector; cashier = "cashier or leader" (accounts for one or more Groups); head_of_cashiers = Head of Finance (two or more users); gudoomiye = district manager ("maareeyaha"); admin = owner.

## Roles and what changes

| Role | Today | New |
|---|---|---|
| collector | operational only, no money | records payments (cash, eDahab/ZAAD manual with reference, ZAAD API push online) and collects debts ONLY for customers on his own daily list/Sub Zone; registers customers (pending); sees amounts due only for his customers; acknowledges handover at cashout 1 |
| cashier (leader) | records payments at the office | scope = Sub Zones where routes.cashier_user_id = him OR groups.leader_user_id = him; audits his collectors (collections, debts, shortages); creates cashout 1 for a collector; approves pending customers registered by collectors in scope; registers customers; sees and escalates complaints |
| head_of_cashiers (finance) | creates cashouts for cashiers | creates cashout 2 for a cashier; second finance user must confirm; records income/expenses; reports to owner |
| gudoomiye | approves cashouts in district | unchanged + receives complaint escalations |
| admin (owner) | everything | receives finance reports; can override with audited reason |

## Data model (additive, idempotent)

- payments: no new payer concept. `cashier_id` keeps meaning "recorded_by" (collector user id allowed). New `channel` value 'collector'; new nullable `client_action_uuid` (unique per user) for offline idempotency.
- cashouts: `cashier_id` = SUBJECT user (collector at level 1, cashier at level 2). New `level` (1 or 2, default existing rows = 2 for head-of-cashiers cashouts), `receiver_user_id` (cashier at level 1; null at level 2), `acknowledged_by` / `acknowledged_at` (collector confirmation at level 1), `second_confirmer_id` / `second_confirmed_at` (level 2), `settled_in_cashout_id` (level-1 cashout consumed by a level-2 cashout).
- Level 2 expected = subject's own payments (existing logic) + sum of approved, unsettled level-1 cashouts received by that cashier (per currency and method, actual amounts counted). Shortage logic, tolerance, threshold, statement gate, deposits and maker-checker are reused unchanged.
- customers: status gains 'pending' (collector-registered, awaiting leader approval); `registered_by` already exists; `approved_by/approved_at` added. Pending customers are excluded from daily lists, billing and the map until approved.
- complaints: status gains 'escalated'; `escalated_by`, `escalated_at`, `escalation_note`; manager notified.
- finance ledger: `finance_expense_categories`, `finance_expenses` (category, amount, currency, payee, reason, receipt attachment, recorded_by, second_confirmer_id, status recorded/confirmed/voided, expense_date), `finance_ledger_entries` (derived income from confirmed level-2 cashouts + other income; expenses; running balance per currency). Expenses above `finance_expense_dual_threshold_usd` (setting, default 50) need second confirmation.

## Rules and edge cases

- A collector can only record payments for invoices/debts of customers that are on one of HIS open daily lists (today, carried-over) or in his Sub Zones; amount <= owed (precheck + row lock), same currency rules as Billing; SLSH whole numbers.
- Offline: cash/eDahab/ZAAD-manual payments queue with an action uuid and replay; duplicate replays return the first result. ZAAD API push is online only and uses the existing in-flight guards.
- Cash-in-hand risk controls: a collector's "cash to hand over" total is visible to him and his cashier; unhanded payments older than 1 day alert the cashier; collectors cannot approve or edit anything financial; no reversals by collectors.
- Maker-checker everywhere: a collector never approves his own cashout; cashout 1 needs the collector's acknowledgement; cashout 2 needs two distinct finance users; admin override requires a reason.
- Zone/Group scoping is fail-closed (existing zoneScope helper). Cashier scope is the union of his Sub Zones and Group leadership.
- Money definitions stay in lib/moneyReceived.js; integrity checker gets new checks (level-1 cashouts consumed at most once, level-2 expected equals recomputation, ledger balance equals sum of entries).

## Phases (each: branch, tests, independent review, browser check, deploy only on owner approval)

1. Collector field collection (payments, debts, offline, collector app UI, permissions).
2. Cashier/Leader scope + cashout 1 (collector handover with acknowledgement).
3. Cashout 2 (cashier → finance) with handover-in expected and dual finance confirmation.
4. Finance ledger, expenses, owner reports (daily/weekly/monthly, CSV/PDF), dashboard cards.
5. Collector-registered customers (pending) + leader approval.
6. Complaints escalation + leader audit views of collectors' collections and debts.
