# Invoice & Payment Process Flow — Extension Plan

**Status:** APPROVED — decisions D1–D9 accepted as recommended (2026-10-16); ALL EIGHT STAGES MERGED — 1–4 (#237–#240), 5a (#241), 5b–8 (#242–#246, 2026-10-23); the security review (definition of done #20) and its fixes on `fix/finance-security-review` · **Prepared:** 2026-10-16 · **Source:** `Personal_Invoice_Sys.docx` (Downloads)
**Scope:** extend the existing Fees / Payments modules of MAESTRO-SMS to the process flow the source document specifies. Nothing here is built yet. Decisions marked **[DECIDE]** need your answer before work starts.

---

## 0. How to read this

The source document is written as a brief for building a finance module **into a system that does not yet have one**. This repository already has a substantial, hardened one — invoices, online and manual payments across five rails, maker-checker money controls, refunds, credits, instalments, disputes, reconciliation, receipts and finance reports. So this plan is not a rebuild. It is:

1. **Repository findings** (the source's FIN-001) — what exists, with evidence (§2).
2. **Gap analysis** (FIN-002) — every requirement in the source, classified *Built*, *Partial* or *Missing* (§3).
3. **Architecture decisions** — how the missing pieces fit without a second architecture (§4).
4. **The design** — data model, state machines, calculations, permissions, API, web UI, notifications, reports (§5–§12).
5. **Delivery** — eight vertical slices, each with its own definition of done (§13), the test matrix (§14), risks and open questions (§15), and the adapted definition of done (§16).

The repo's own rules (`CLAUDE.md`) take precedence where the source is silent or differs. Where they conflict, the conflict is named, not quietly resolved (§1.2).

---

## 1. Review of the source document

### 1.1 What the source gets right — and the repo already agrees with
The 30 engineering invariants (source §"Mandatory engineering principles") are almost word-for-word rules this repository already enforces: tenant isolation in three layers, integer minor units, a currency on every money row, server-computed totals, no hard delete of financial history, provider verification independent of the browser redirect, idempotent posting, maker-checker with separation of duties, append-only ledgers, derived (never editable) balances, no card data at rest, secrets from the environment. **They are adopted as-is.**

### 1.2 Conflicts and corrections to note
| # | Source says | This repo's rule | Resolution |
|---|---|---|---|
| C1 | Cross-tenant access returns "403 or 404, according to convention" | **404-not-403** always, so a refusal never confirms what it hides | 404 |
| C2 | Permission names `finance.feeSchedule.create` (camelCase, `finance.` prefix) | Dotted lower-case per domain (`fee.read`, `fee.manage`, `fee.approve`) in `@sms/types` constants | Map to `fee.*` (§8) |
| C3 | Routes under `/finance/...`, `/payments/...`, `/receipts/...` | Existing routes are `/invoices`, `/payments`, `/fees/...`; 42 fee routes already shipped and consumed by the web | Extend existing paths; new families get new prefixes (§9) |
| C4 | `campusId` on every finance record | No campus entity; multi-campus is modelled as separate **schools** in a `school_group` (the GROUP console) | Campus = school; no `campusId` column **[DECIDE D1]** |
| C5 | "Invoice totals from items, discounts, credits and adjustments" (stored `subtotal/discount/credit/total/paid/balance` columns) | Invariant 27 and the repo's own rule: balances are **derived** (`netPaidOf`), never stored editable fields | Store only `totalMinor` (as now); derive paid/balance. No `paidMinor`/`balanceMinor` columns |
| C6 | `WebhookEvent.schoolId nullable` as a general pattern | The ONE allowed nullable `schoolId` is `gateway_event`, gated by `rls.e2e-spec` | Extend `gateway_event`; no second nullable table |
| C7 | "Use a double-entry LedgerEntry if the system includes accounting" | No general ledger exists; journal export is CSV | Out of scope for this extension **[DECIDE D6]** |
| C8 | Overdue as a stored invoice status | Statuses are DRAFT/ISSUED/PARTIALLY_PAID/PAID/CANCELLED; overdue is derived from the school's calendar day (`schoolToday`) | Keep overdue derived (a stored OVERDUE would need a sweep to keep true) |

### 1.3 Editorial issues in the source (fix before it is circulated)
- **Duplicated sections.** "Definition of done" appears twice (opening and closing); "Webhook and payment verification" appears twice in full (once mis-headed as "Parent finance portal").
- **Mis-headed sections.** "Fee categories and fee schedules" is used twice — the second is really *Invoice generation*. "Parent finance portal" is used three times — the second is *Payment initiation / provider adapters*, the third *Webhooks*.
- **A stray backtick** after `PaymentAllocation` and `AccountCredit` (`` ` `` on its own line).
- **Two near-identical lists** of webhook tasks with one sentence ending in a period and one not — merge.
- **"Stages"** heading introduces a list with no stage numbers; the plan below supplies them (§13).

---

## 2. Repository findings (FIN-001)

| Area | Finding | Where |
|---|---|---|
| Backend | NestJS, stateless, verifies HS256 JWT per request | `apps/api` |
| ORM / migrations | Prisma multi-file schema; tracked migrations; **RLS applied separately** from `prisma/rls/NN_*.sql`, registered in `docker-entrypoint.sh` | `packages/db` |
| Tenancy | `runAsTenant` sets `app.current_school_id`; RLS on every tenant table; `rls.e2e-spec` fails on a table without a cross-tenant case | `integrity.foundation.ts`, `test/rls.e2e-spec.ts` |
| Auth / RBAC | Auth.js issues the session; `@RequirePermission` + global `PermissionGuard` (reads role→perms from DB); JIT elevation; `NON_ELEVATABLE_PERMISSIONS` | `@sms/types/permissions` |
| Plan gate | `@RequireModule(MODULES.FEES)`; FEES is in the STANDARD tier | `@sms/types/modules.ts` |
| Errors | Nest exceptions; P2002→409, P2003→400 (`MalformedIdFilter`); pool exhaustion→503 | `common/` |
| Jobs | BullMQ processors + `JobRunsService` (`failed`/`backlog` counts) + operator jobs console | `*.processor.ts`, `SCHEDULED_JOBS` |
| Storage | `StorageProvider` (S3/R2 + stub); presigned PUT **with signed size**, confirm sniffs bytes, `sealUpload` | `documents/` |
| Notifications | In-app + BullMQ multi-channel; typed `NOTIFICATION_TYPES`; per-user mutes; ESSENTIAL types | `notifications/` |
| PDF | pdfkit with Latin-1 folding factory | `common/pdf*` |
| Audit | `AuditLogService.record` (partitioned `audit_log`), immutable; workflow has its own `WorkflowAuditLog` | `foundation/` |
| Workflow | Internal maker-checker state machine, staged chains, `WorkflowHooksService` reactors in-tx | `workflow/` |
| Students / guardians | Users with the `student` role; `parentChild` links; enrolment history; sessions/terms with `isCurrent` | `lms/`, `student-scope.ts` |
| Tests | Jest; DB-gated suites via `pnpm --filter @sms/api test:db`; mutation-validated gates; route smoke per role | `apps/api/test`, `apps/web/scripts` |

### 2.1 The finance module that exists today
| Capability | State | Evidence |
|---|---|---|
| Fee catalogue | **Built** — a flat `FeeItem` list (name, amount, currency, active) | `fee_item` |
| Invoices | **Built** — per-student, line items, DRAFT→ISSUED→PARTIALLY_PAID→PAID / CANCELLED; `UNIQUE(schoolId, reference)`; bulk issue | `invoice`, `invoice_line_item`, `POST /invoices/issue-bulk` |
| Invoice currency | **Built** — defaults to the school's currency | gate `a-bill-in-the-schools-own-money` |
| Online payments | **Built** — Paystack (cards, NUBAN), Stripe (USD), M-Pesa / MTN / Airtel; verify-on-return; one posting path `InvoiceSettlementService` (currency-checked, idempotent on reference, `FOR UPDATE`) | `fees/settlement.service.ts`, `payments/` |
| Webhook inbox | **Partial** — `gateway_event` records every verified webhook before dispatch; **no processing status, no unique provider-event id** | `gateway_event` |
| Manual payments | **Built** — cash/transfer/etc.; maker-checker above the school's own threshold (`paymentApprovalThresholdMinor`); pending money counted against the invoice | `recordPayment`, `approvePayment` |
| Refunds | **Built** — a `Payment` of kind REFUND, always maker-checker; card refunds pushed back to Paystack | `PaymentKind.REFUND`, `paystack.refund` |
| Discounts / waivers | **Built** — `invoice_adjustment`, maker-checker, posts a negative line item capped at outstanding | `fee-ops.service.ts` |
| Credit / overpayment | **Built** — append-only `student_credit_entry`; overpayment → credit as double entry; apply credit to invoice | `payment-plans.service.ts` |
| Instalments | **Built** — tranches summing exactly to total; states DERIVED | `invoice_installment` |
| Late fees / reminders | **Built** — per-school policy; daily late-fee and weekly reminder sweeps | `fee-ops.service.ts` |
| Receipts | **Partial** — numbered PDF generated **on demand** from a payment; number derived from date + id; no receipt record, no void, no public verification | `receiptPdf` |
| Reconciliation | **Partial** — daily sweep lists the gateway's settled charges (3-day window) and posts any missing, alerting the owner; ledger-integrity sweep re-derives labels; **no exception cases, no settlement import, no fee/net matching** | `reconciliation.service.ts`, `ledger-integrity.service.ts` |
| Disputes / chargebacks | **Built** — Paystack + Stripe, idempotent, finance alerted with deadline | `payment_dispute` |
| Finance reports | **Partial** — aging + collection (billing-wide), revenue by source, journal CSV | `/fees/reports` |
| Parent view | **Partial** — invoice list/detail, pay online, plan, credit, receipts; **no per-child summary, no statement, no dispute submission** | `/fees`, `/fees/[id]` |
| Money controls | **Built** — threshold and settlement-account changes are two-person (`MONEY_CONTROL_CHANGE`) | `money-control.service.ts` |
| Hostel / transport fee runs | **Built** — preview + post, maker-checker via `FEE_SCHEDULE` workflow type | `hostel.service.ts`, transport |

### 2.2 Defects found in the current code while preparing this plan
| # | Finding | Evidence | Proposed fix |
|---|---|---|---|
| **F-1** | **A PARTIALLY_PAID invoice can be cancelled**, and money already paid stays recorded against a CANCELLED bill — not credited, not refunded, not flagged. Cancel refuses only `PAID`; it records no reason and needs no second person. The code's own comment notes the open question ("whether that becomes a credit or a…"). | `FeesService.cancelInvoice`, `fees.service.ts:472–477` | **Interim (slice 1):** refuse cancel while net paid > 0 or a payment awaits approval, naming the way out (refund or credit first); require a reason. **Full (slice 5):** cancel reverses allocations into the pupil's credit in the same transaction, maker-checker above zero. |
| **F-2** | Receipt numbers are DERIVED (`RCP-<date>-<id8>`) at render time, so there is no receipt record to void, re-issue or verify. | `fee-ops.service.ts:815` | Receipt entity (slice 6); backfill existing numbers unchanged. |
| **F-3** | The webhook log has no unique provider-event id; idempotency rests entirely on the payment's `(invoiceId, reference)` uniqueness. Correct today (one payment per reference), but it will not survive multi-invoice payments. | `gateway_event` indexes | Event-id uniqueness + inbox statuses (slice 4), before allocations (slice 5). |

---

## 3. Gap analysis (FIN-002) — every section of the source

Legend: ✅ Built · 🟡 Partial · ❌ Missing. "Slice" refers to §13.

| Source section | Requirement | State | Gap to close | Slice |
|---|---|---|---|---|
| Principles | 30 invariants | ✅ | Adopt; add property tests for allocation invariants | all |
| Roles & tenancy | Tenant isolation, 404-not-403, server-side checks | ✅ | — | — |
| | Roles: cashier, finance approver, auditor | ❌ | New roles (§8) | 1 |
| | Field-level: teacher sees payment-status indicator only | ❌ | A status chip with no amounts **[DECIDE D4]** | 8 |
| | Cashier cannot approve own posting | 🟡 | Maker-checker exists above a threshold; make "cashier never self-posts" a role rule | 1 |
| Data model | FeeSchedule / Item / EligibilityRule | ❌ | New (§5.1) | 2 |
| | StudentDiscount (standing, not per-invoice) | 🟡 | `invoice_adjustment` is per invoice; add standing discounts applied at generation | 3 |
| | Invoice: session/term/guardian links, version, cancellation reason | 🟡 | Add `academicSessionId`, `termId`, `cancelledAt`, `cancellationReason`, `version`, `scheduleId` | 2 |
| | InvoiceItem snapshot, priority, refundable | 🟡 | Line items already snapshot description/amount; add `allocationPriority`, `refundable`, `feeScheduleItemId` | 2 |
| | PaymentAttempt | 🟡 | Paystack/Stripe init writes no attempt row (mobile money has `mobile_money_intent`) | 4 |
| | Payment ↔ invoice is 1:1 | ❌ | **PaymentAllocation** — the central change (§4.1) | 5 |
| | Receipt entity, void, verification | ❌ | New `receipt` (§5.5) | 6 |
| | CreditNote | 🟡 | Adjustments do this job; formalise as credit notes **[DECIDE D3]** | 3 |
| | AccountCredit | ✅ | `student_credit_entry` | — |
| | Refund entity with destination, reservation | 🟡 | Refund is a Payment row; add reservation + states (§5.6) | 7 |
| | Settlement / SettlementTransaction | ❌ | New (§5.7) | 7 |
| | ReconciliationCase | ❌ | New (§5.7) | 7 |
| | WebhookEvent statuses + unique event id | 🟡 | Extend `gateway_event` (§5.4) | 4 |
| | LedgerEntry (double entry) | ❌ | Deferred **[DECIDE D6]** | — |
| | AuditEvent fields | ✅ | Add `correlationId` to finance audit metadata | 1 |
| Fee schedules | DRAFT→REVIEW→APPROVED→PUBLISHED→ARCHIVED, preview, versioning, eligibility | ❌ | New (§6.1) | 2 |
| Invoice generation | Individual ✅; class / schedule / all-eligible / background | 🟡 | Batch generation from a schedule, restartable, idempotent per (schedule-version, student, period) | 2 |
| | Atomic, stable, non-revealing numbers | 🟡 | `reference` is unique; make the format configurable and per-school sequential **[DECIDE D5]** | 2 |
| | Calculation service | 🟡 | One pure `invoiceTotals()` in `@sms/types` (§7.1) | 2 |
| | Cancel with allocated money → controlled reversal | ❌ | **Live defect, §2.2** — a part-paid invoice can be cancelled by one person, with no reason, and its money is left on a cancelled bill | 5 (interim fix in 1) |
| | Parent-readable invoice PDF | ❌ | New document (receipt PDF exists; the invoice has none) | 6 |
| Parent portal | Per-child summary, statement, multi-invoice pay, dispute submission | 🟡 | Summary, statement, multi-pay, family disputes are new | 8 |
| Payment initiation | Attempt persisted before provider call, idempotency key, unknown-outcome handling | 🟡 | Mobile money does this; extend to card/Stripe | 4 |
| | Manual transfer evidence not proof | ✅ | Manual payments are pending until verified | — |
| Webhooks | Raw body, signature, durable receipt, idempotent, out-of-order safe | 🟡 | Add event-id uniqueness + status inbox + replay tooling | 4 |
| Allocation & credits | Multi-invoice, oldest-first, parent-selected, priority, reallocation by reversal | ❌ | New allocation service (§7.3) | 5 |
| Manual payments | Methods, evidence, creator≠verifier, duplicate-reference warning, cashier EOD | 🟡 | Evidence upload, duplicate-ref check, cashier session/EOD report | 6 |
| Receipts & statements | Receipt after verified posting, verification code, statement | 🟡 | Receipt record + verify page + statement | 6 |
| Discounts / waivers / credit notes | Fixed, %, sibling, scholarship, staff-child, waiver | 🟡 | Standing discount types + rules; sibling and staff-child computed | 3 |
| Refunds / reversals / chargebacks | State machine, refundable-amount reservation, provider idempotency | 🟡 | Reservation + PROCESSING/FAILED states; chargeback → compensating allocation reversal | 7 |
| Reconciliation | Import/retrieve settlements, matching, exception queue, dashboard | 🟡 | New cases + CSV import + matching engine + dashboard | 7 |
| Notifications | 12 event types | 🟡 | 3 exist; add typed events (§11) | each |
| Reports | 14 reports | 🟡 | 4 exist; add the rest (§12) | 8 |
| Audit / resilience | Correlation IDs, rate limits, replay tooling, metrics | 🟡 | Correlation IDs, webhook replay, finance metrics | 4, 7 |

---

## 4. Architecture decisions

### 4.1 Payments gain ALLOCATIONS (the one structural change)
**Problem.** `payment.invoiceId` makes a payment belong to exactly one invoice. The source requires one payment to settle several invoices, several payments to settle one, parent-selected and priority allocation, and reallocation by reversal.

**Decision.** Add an append-only `payment_allocation` table. A payment's money is *received* once; it is *allocated* any number of times, each allocation a row; a *reallocation* is a reversal row plus a new allocation — never an update.

**Migration without a flag day.**
1. Add `payment_allocation`; backfill **one allocation per existing payment** (`amount = payment.amountMinor`, `invoiceId = payment.invoiceId`), keeping REFUND rows as negative allocations against their invoice so `netPaidOf` still holds.
2. Re-point `netPaidOf` (the ONE definition of "paid") to sum allocations. Every reader already goes through it — that is what makes this safe, and the ledger-integrity sweep proves the re-derived labels match.
3. Keep `payment.invoiceId` as the *primary invoice* (nullable for future multi-invoice payments) until every writer goes through the allocation service; then stop writing it. No reader depends on it after step 2.
4. Gate: a computed test that every writer of money into an invoice goes through `AllocationService` (the "count the doors" rule).

**Why not keep 1:1 and split payments?** Splitting one bank transfer into N payments breaks the receipt (one payment, one receipt), the reconciliation match (one provider reference, one payment) and the refund ceiling (refundable is per *payment*).

### 4.2 Fee schedules generate invoices; invoices stay the unit families see
A **fee schedule** is a versioned, maker-checker-approved definition; **publishing** it generates DRAFT-or-ISSUED invoices for eligible pupils in a restartable batch. Invoices remain as they are (plus links back to the schedule). The existing hostel/transport fee runs are not rewritten; they can later become schedule *sources*.

### 4.3 One posting path stays one posting path
`InvoiceSettlementService.applyOnlinePayment` remains the only way gateway money enters the books; it gains an attempt lookup and calls `AllocationService`. Manual payments, credits, scholarships and NUBAN transfers converge on the same allocation call. **No second posting path.**

### 4.4 Maker-checker uses the existing workflow engine
New approvals (fee-schedule approve, standing discounts, credit notes, reallocation, refund approve, reconciliation write-offs) are **workflow types** with chains in `@sms/types`, decided through the engine's separation-of-duties rules and finalised by `WorkflowHooksService` reactors in the same tenant transaction — the pattern `FEE_SCHEDULE`, `ADMIN_APPOINTMENT` and `MONEY_CONTROL_CHANGE` already use. No hand-rolled approval tables.

### 4.5 Records are corrected, never edited
A published invoice changes only through a credit note, an approved adjustment, or cancellation; a payment through reversal; a receipt through void. Every one of those is a new row. This extends the repo's existing "ledger history is never deletable" rule to the new tables (no DELETE grant in their RLS files).

### 4.6 Provider adapters stay behind the existing services
`PaystackService`, `StripeService` and the three mobile-money adapters already isolate provider code; the core allocation and invoice services never import them. A new provider is a new adapter implementing the same `initiate / verify / getStatus / refund / listSettlements` surface.

---

## 5. Data model (new and changed only)

Every new table: non-null `schoolId` (FK to `school`, RESTRICT), an `rls/NN_*.sql` file (SELECT/INSERT/UPDATE scoped to `app.current_school_id`, **no DELETE** for financial tables, explicit GRANTs), registered in `docker-entrypoint.sh`, a cross-tenant case in `rls.e2e-spec.ts` (+ append-only INSERT/UPDATE cases where applicable), FK-ordered cleanup, and indexes on every referencing column. Money is `Int` minor units with a `currency` on the row (or inherited from a parent that carries one).

### 5.1 Fee schedules
```
fee_category          id, schoolId, code, name, active                         UNIQUE(schoolId, code)
fee_schedule          id, schoolId, name, description, academicSessionId, termId?, currency,
                      status, version, supersedesId?, effectiveFrom, effectiveTo?,
                      createdById, approvalRequestId?, approvedAt?, publishedAt?, archivedAt?
                                                                               UNIQUE(schoolId, name, version)
fee_schedule_item     id, schoolId, scheduleId, feeCategoryId, name, amountMinor, mandatory,
                      refundable, allocationPriority, ledgerCode?
fee_eligibility_rule  id, schoolId, scheduleItemId, kind, value        kind ∈ CLASS|STREAM|BOARDING|ROUTE|
                                                                               NEW_STUDENT|STUDENT|GROUP
fee_generation_run    id, schoolId, scheduleId, version, status, studentsTotal, created, skipped,
                      failed, startedById, startedAt, finishedAt?   (restartable batch record)
```
- `fee_item` (today's flat catalogue) remains; a category can be created from each, and manual invoices keep using it.
- **Versioning:** editing a PUBLISHED schedule creates `version + 1` with `supersedesId`; the old version is ARCHIVED, never edited.
- **Eligibility** reads enrolment (`onRollWhere`) and hostel/transport assignments; it is never a hand-kept member list.

### 5.2 Invoice (changed)
Add: `academicSessionId?`, `termId?`, `scheduleId?`, `scheduleVersion?`, `generationRunId?`, `cancelledAt?`, `cancellationReason?`, `version` (optimistic concurrency).
New constraint: `UNIQUE(schoolId, studentId, scheduleId, scheduleVersion, termId)` where `scheduleId IS NOT NULL` — **duplicate generation becomes impossible, not merely checked.**
`invoice_line_item` adds `feeScheduleItemId?`, `allocationPriority`, `refundable`, `discountMinor` (the snapshot of a standing discount applied at generation).
**Not added:** `paidMinor`, `balanceMinor`, `subtotalMinor` (C5 — derived).

### 5.3 Discounts and credit notes
```
student_discount   id, schoolId, studentId, discountType, amountMinor?, percentBp?, maxAmountMinor?,
                   feeCategoryId?, academicSessionId, termId?, reason, status, requestedById,
                   approvalRequestId?, supportingDocumentId?, validFrom, validTo?
credit_note        id, schoolId, invoiceId, number, reason, status, totalMinor, requestedById,
                   approvalRequestId?, approvedAt?                       UNIQUE(schoolId, number)
credit_note_item   id, schoolId, creditNoteId, invoiceLineItemId?, amountMinor
```
- `discountType ∈ FIXED | PERCENT | SIBLING | SCHOLARSHIP | STAFF_CHILD | WAIVER`. Percentages are stored as **basis points** (integer) — no floats anywhere.
- `invoice_adjustment` either becomes the implementation of credit notes or is kept as-is for ad-hoc discounts **[DECIDE D3]**.

### 5.4 Payment attempts and the webhook inbox
```
payment_attempt  id, schoolId, reference (ours), idempotencyKey, payerId, provider, channel, currency,
                 requestedAmountMinor, invoiceIds[] (selection), status, providerReference?,
                 failureCode?, failureReason?, expiresAt?
                 UNIQUE(schoolId, idempotencyKey), UNIQUE(reference)
```
`gateway_event` (extended, stays the ONE nullable-`schoolId` table): add `providerEventId`, `payloadHash`, `status ∈ RECEIVED|PROCESSING|PROCESSED|FAILED|IGNORED_DUPLICATE`, `attemptCount`, `processedAt?`, `failureReason?`; `UNIQUE(gateway, providerEventId)`. Mobile money's `mobile_money_intent` is folded into `payment_attempt` or left beside it **[DECIDE D7]**.

### 5.5 Payments, allocations, receipts
```
payment            (changed) + paymentNumber, attemptId?, grossAmountMinor, feeAmountMinor,
                   netSettlementMinor?, verifiedAt?, verifiedById?, bankReference?, evidenceDocumentId?
                   UNIQUE(schoolId, paymentNumber)
payment_allocation id, schoolId, paymentId, invoiceId, invoiceLineItemId?, amountMinor (signed:
                   a reversal is negative and names reversesId), reversesId?, reason?, allocatedById,
                   allocatedAt                                  APPEND-ONLY (no UPDATE, no DELETE)
receipt            id, schoolId, number, paymentId, status ∈ ISSUED|VOID, issuedAt, issuedById,
                   verificationCode, voidedAt?, voidReason?, voidedById?
                   UNIQUE(schoolId, number), UNIQUE(verificationCode), UNIQUE(paymentId) WHERE ISSUED
```
- Invariants enforced **in the database** where expressible: `SUM(allocations by payment) ≤ payment confirmed amount` and `SUM(allocations by invoice) ≤ invoice total` are guarded by `SELECT … FOR UPDATE` on the payment row and the invoice row (both, in id order — no deadlock), since a CHECK cannot span rows.
- Receipt number: per-school sequence, allocated atomically (see D5) — replaces today's derived `RCP-<date>-<id8>`. Existing receipts keep their derived numbers (backfilled into `receipt`).

### 5.6 Refunds
`payment` rows of kind REFUND stay the ledger fact. Add:
```
refund_request   id, schoolId, number, paymentId, amountMinor, currency, reason, status,
                 destinationType, maskedDestination?, providerRefundReference?, idempotencyKey,
                 requestedById, approvalRequestId?, processedAt?, failedAt?, failureReason?
                 UNIQUE(schoolId, number), UNIQUE(schoolId, idempotencyKey)
```
The *reservation* is the open `refund_request` rows: refundable = confirmed − posted refunds − consumed non-refundable − **open requests** (§7.4), checked under the payment row lock.

### 5.7 Settlements and reconciliation
```
settlement             id, schoolId, provider, providerSettlementId, settledOn, currency,
                       grossMinor, feeMinor, netMinor, source ∈ API|CSV, importHash
                       UNIQUE(schoolId, provider, providerSettlementId)
settlement_transaction id, schoolId, settlementId, providerReference, amountMinor, feeMinor, netMinor,
                       matchedPaymentId?, matchMethod?, matchConfidence?
reconciliation_case    id, schoolId, number, type, status ∈ OPEN|ASSIGNED|RESOLVED|WRITTEN_OFF,
                       paymentId?, settlementTransactionId?, expectedMinor?, actualMinor?,
                       differenceMinor?, currency, reason, assignedToId?, resolvedById?,
                       resolution?, createdAt, resolvedAt?        (discrepancy fields immutable)
```
CSV import is idempotent on `importHash` (SHA-256 of the file) and on `providerSettlementId`.

---

## 6. State machines

Transitions are validated by one pure function per machine in `@sms/types` (as `invoiceStatusForNet` already is), used by every writer and tested exhaustively.

### 6.1 Fee schedule
```
DRAFT ──submit──▶ UNDER_REVIEW ──approve (≠ maker)──▶ APPROVED ──publish──▶ PUBLISHED ──supersede──▶ ARCHIVED
   ▲                   │ reject / request changes
   └───────────────────┘
```
Publish refuses a schedule with no items or no eligible pupils; it is idempotent (a second publish of the same version generates nothing new — the unique constraint in §5.2 guarantees it).

### 6.2 Invoice (unchanged statuses; overdue derived)
```
DRAFT ──issue──▶ ISSUED ──allocation < total──▶ PARTIALLY_PAID ──allocation = total──▶ PAID
  │                 │                                   ▲  reversal / credit note reopens  │
  └──cancel─────────┴──cancel (no net allocation, or after reversal)──▶ CANCELLED          │
                                                        └───────────────────────────────────┘
```

### 6.3 Payment attempt
`CREATED → PENDING → (SUCCEEDED | FAILED | EXPIRED | ABANDONED)`. **PENDING never auto-fails** on a timeout; the provider is queried by reference (recovery sweep, as mobile money already does). A late PENDING/FAILED event can never move SUCCEEDED backwards.

### 6.4 Manual payment
`RECORDED (pending) → VERIFIED (posted + allocated, same tx) | REJECTED`; `VERIFIED → VOIDED` only by reversal (compensating allocations + receipt void).

### 6.5 Refund request
`REQUESTED → UNDER_REVIEW → APPROVED → PROCESSING → PROCESSED | FAILED`; `REJECTED`, `CANCELLED` from the open states. A provider timeout leaves PROCESSING; it is resolved by query, never assumed failed.

### 6.6 Webhook inbox
`RECEIVED → PROCESSING → PROCESSED | FAILED`; a repeat `providerEventId` is `IGNORED_DUPLICATE` at insert (unique violation → 200, no processing).

### 6.7 Reconciliation case
`OPEN → ASSIGNED → RESOLVED | WRITTEN_OFF` (write-off is maker-checker).

---

## 7. Calculations (pure, in `@sms/types`, property-tested)

### 7.1 Invoice
```
gross        = Σ line.quantity × line.unitAmountMinor
discounts    = Σ approved standing discounts (snapshotted on the line at generation)
             + Σ approved adjustments / credit notes
total        = gross − discounts                    (never < 0; a discount is capped at its line)
paid (net)   = Σ payment_allocation.amountMinor     (signed; reversals subtract)  ← netPaidOf
outstanding  = total − paid
status       = invoiceStatusForNet(total, paid, cancelled)
overdue      = outstanding > 0 ∧ dueDate < schoolToday(tz)
```
**Rounding:** a percentage discount is `floor(amount × bp / 10_000)` per line, in the currency's minor units; the remainder stays with the payer's balance (school-favourable rounding is never applied silently). Zero-decimal currencies need no special case because everything is already in minor units.

### 7.2 Payment availability
`available = confirmedAmount − Σ allocations − Σ posted refunds − Σ open refund reservations`. Allocation and refund both read it under the payment's `FOR UPDATE` lock.

### 7.3 Allocation order (deterministic)
1. Parent-selected invoices, in the order selected (validated: each must belong to a linked child and be open).
2. Otherwise school policy: **oldest due first**, then `allocationPriority` per line, then invoice id (a total order).
3. Excess → `student_credit_entry` (OVERPAYMENT) — never income. A second authorised invoice or a refund are explicit, separate actions.

### 7.4 Refundable amount
`refundable = confirmed − Σ posted refunds − Σ non-refundable consumed − Σ open refund_request` where *non-refundable consumed* is the allocated amount on lines with `refundable = false`.

---

## 8. Roles and permissions

### 8.1 New permissions (repo naming; added to `@sms/types`, seeded via `ROLE_PERMISSIONS`)
| Source name | Repo permission | Notes |
|---|---|---|
| feeSchedule.create / review | `fee.schedule.write` | create, edit drafts, submit |
| feeSchedule.approve | `fee.schedule.approve` | **NON_ELEVATABLE** (approving half of maker-checker) |
| feeSchedule.publish | `fee.schedule.publish` | generates invoices |
| invoice.create / view / cancel | `fee.manage` / `fee.read` (existing) + `fee.invoice.cancel` | |
| invoice.approve / publish | `fee.manage` (issue) — see D2 | |
| payment.initiate | `fee.read` (existing — a family pays) | |
| payment.recordManual | `fee.payment.record` | cashier |
| payment.verifyManual | `fee.approve` (existing) | the second signature |
| payment.allocate / reallocate | `fee.allocate` / `fee.reallocate` (maker-checker) | |
| receipt.view / issue / void | `fee.read` / system / `fee.receipt.void` (maker-checker) | |
| discount.request / approve | `fee.discount.request` / `fee.approve` | |
| creditNote.create / approve | `fee.creditnote.request` / `fee.approve` | |
| refund.request / approve / process | `fee.refund.request` / `fee.approve` / `fee.refund.process` | |
| reconciliation.view / manage | `fee.reconcile.read` / `fee.reconcile.manage` (+ existing `fee.reconcile.run`) | |
| report.view | `fee.report.read` | |
| audit.view | `security.audit.read` (existing) | |

### 8.2 Roles
| Role | Exists? | Finance duties |
|---|---|---|
| parent | ✅ | own children's invoices, receipts, statement, pay, raise a dispute |
| student | ✅ | own invoices/receipts (read) **[DECIDE D4]** |
| cashier | ❌ **new** | record manual payments, run their own end-of-day; never verify |
| accountant | ✅ | invoices, adjustments, reconciliation cases, reports |
| finance approver | 🟡 | today `fee.approve` sits with principal/school_admin; a dedicated `bursar` role **[DECIDE D2]** |
| school_admin / principal | ✅ | approvals, configuration |
| auditor | ❌ **new** | read-only across finance + audit log; no mutation permission at all |
| junior_admin | ✅ | records fees; no approvals (unchanged) |
| technical admin / super_admin | ✅ | **no standing finance scope** (existing rule); impersonation only |

Adding roles is a seed change; `claims-in-claude-md` counts the roles and will require the CLAUDE.md paragraph to be updated in the same PR.

---

## 9. API surface

Existing routes are kept and extended; the source's `/finance/*` names are mapped onto them. New families take new prefixes. Every mutation validates with Zod at the boundary; retried mutations take an `Idempotency-Key` header.

| Source route | Plan |
|---|---|
| `POST/GET /finance/fee-schedules`, `/:id`, `PATCH /:id` | **New** `/fees/schedules` |
| `POST /:id/submit · approve · publish · preview` | **New**, approve through the workflow engine; preview is read-only |
| `POST /finance/invoices/generate` | **New** `POST /fees/schedules/:id/generate` (restartable run) + `GET /fees/generation-runs/:id` |
| `GET /finance/invoices`, `/:id` | **Existing** `GET /invoices`, `/invoices/:id` |
| `POST /invoices/:id/approve · publish · cancel` | **Existing** issue / issue-bulk / cancel; cancel gains reason + reversal path |
| `GET /invoices/:id/document` | **New** invoice PDF |
| `GET /parent/children/:studentId/finance-summary · invoices`, `/parent/statements/:studentId` | **New** `/fees/family/summary`, `/students/:id/statement` (relationship-scoped, 404-not-403) |
| `POST /payments/attempts`, `GET /payments/attempts/:reference` | **Extend** `POST /invoices/:id/pay/init` → `POST /payments/attempts` (multi-invoice), keep the old route as a thin wrapper |
| `POST /payments/manual`, `/:id/verify` | **Existing** record / approve (renamed in UI only) |
| `POST /payments/:id/allocate · reallocate` | **New** |
| `POST /webhooks/payments/:provider` | **Existing** Paystack/Stripe/mobile-money webhooks (kept; inbox extended) |
| `GET /receipts/:id`, `/document`, `/verify/:code` | **New**; verify is `@Public`, rate-limited, school-slug-scoped like the report-card verifier |
| `POST /refunds`, `/:id/approve · reject · process` | **Extend** today's refund payments into refund requests |
| `POST /reconciliation/import · run`, `GET /cases`, `POST /cases/:id/resolve` | **Extend** `/fees/reconciliation/*` |
| `GET /finance/reports/*` | **Extend** `/fees/reports/*` |

After any response-shape change: grep the web consumers and run the role route smoke (`wire-shape-agrees` does not check fields).

---

## 10. Web UI (every screen is part of the change — no route without a screen)

| Who | Screen | Content |
|---|---|---|
| Finance | `/fees/schedules` | list by session/term/status; create/edit draft; items with categories; eligibility rules; **preview** (eligible count, charges per pupil, discounts expected, data problems, existing equivalent invoices, total) before submit |
| Approver | `/workflows` (existing inbox) | schedule approvals, discounts, credit notes, reallocations, refunds, write-offs — each showing what the decision turns on |
| Finance | `/fees/schedules/[id]/runs/[run]` | generation progress, created/skipped/failed with reasons, **resume** |
| Finance | `/fees/[id]` (existing invoice page) | + allocations table, credit notes, cancel-with-reason, invoice PDF |
| Cashier | `/fees/cashier` | record payment (with evidence upload, duplicate-reference warning), my session, end-of-day report |
| Finance | `/fees/payments/[id]` | allocations, reallocate (maker-checker), refundable amount, receipt/void |
| Finance | `/fees/reconciliation` | matched/unmatched, cases with ageing and owner, CSV import, resolve |
| Finance / board | `/fees/reports` (existing) | + the reports in §12, each with currency and date range stated |
| Parent | `/fees` (existing) | **per-child summary** (current, overdue, paid, outstanding, credit, next due); pay several invoices in one checkout; statement download; "report a problem" on an invoice or payment |
| Anyone | `/verify/receipt/[slug]/[code]` | public receipt check, limited fields (no history) |

Every screen: mobile width, accessible labels, keyboard operation, double-submit prevention (busy state + idempotency key), pending shown as **pending**, never as paid.

---

## 11. Notifications

Typed in `NOTIFICATION_TYPES`; emitted **after commit** (`hooks.onCommitted`), never inside the money transaction; deduplicated on the event's id.

| Source event | Repo type | Status |
|---|---|---|
| invoice.published | `INVOICE_ISSUED` | exists |
| invoice.due_soon / overdue | `FEE_REMINDER` (+ `INVOICE_DUE_SOON`) | reminder exists; due-soon new |
| payment.pending / failed | `PAYMENT_PENDING` / `PAYMENT_FAILED` | new |
| payment.successful | `PAYMENT_RECEIVED` | exists |
| payment.reversed | `PAYMENT_REVERSED` | new — ESSENTIAL |
| receipt.issued | folded into `PAYMENT_RECEIVED` (one message, receipt linked) | — |
| refund.requested / approved / processed | `REFUND_UPDATE` | new |
| reconciliation.manual_review_required | `FINANCE_EXCEPTION` (staff only) | new |

Cancelled and fully paid invoices drop out of reminders (already true for PAID; extend to CANCELLED and credit-noted-to-zero).

---

## 12. Reports

All billing-wide only; parents never; one currency per figure (no cross-currency sums); totals are SQL aggregates over the whole filter, never sums of a fetched page; exports equal the screen for the same filter; large exports stream.

| Report | State |
|---|---|
| Collection summary, aging | ✅ exist |
| Revenue by source | ✅ exists |
| Journal CSV | ✅ exists |
| Invoice register, outstanding by class/session/term | ❌ new |
| Student account statement | ❌ new (also parent-facing) |
| Payment-method, cashier collection (EOD) | ❌ new |
| Discount & waiver, credit-balance, refund | ❌ new |
| Reconciliation exception report | ❌ new |
| Fee-category performance | ❌ new |
| Audit report | ✅ via `/admin/audit` (filter by finance entities) |

---

## 13. Delivery — eight vertical slices

Each slice ships with its migration, RLS file + cross-tenant case, service, routes, **screen**, notifications, docs (help, manual, `/reference` guide, runbook), and tests; each ends green on `test:db`, web tests, typecheck and the route smoke. Slices are ordered by dependency.

| # | Slice | Delivers | Depends on |
|---|---|---|---|
| **0** | Spike & confirm | confirm findings §2, resolve [DECIDE] items, baseline volumes (invoices/payments per school), measure current hot queries as the app role | — |
| **1** | Roles & primitives | cashier, auditor (+ bursar if D2); new permissions + seed; correlation id on finance audit; pure money/status helpers in `@sms/types`; **interim fix for F-1** (no cancel with money on the invoice; reason required) | 0 |
| **2** | Fee schedules & generation | categories, schedules, items, eligibility, versioning, preview, maker-checker approve, restartable generation runs, invoice links + uniqueness, invoice PDF | 1 |
| **3** | Discounts & credit notes | standing discounts (fixed/%/sibling/scholarship/staff-child/waiver) applied at generation; credit notes (or adjustments) per D3 | 2 |
| **4** | Attempts & webhook inbox | `payment_attempt` for every rail, idempotency keys, unknown-outcome handling, `gateway_event` statuses + unique event id, replay tool | 1 |
| **5** | Allocations | `payment_allocation` + backfill, `netPaidOf` over allocations, allocation service (multi-invoice, order rules, parent selection), reallocation by reversal, cancel-with-reversal | 4 |
| **6** | Receipts, manual payments, statements | receipt record + numbering + void + public verify; cashier evidence, duplicate-reference check, EOD report; account statement | 5 |
| **7** | Refunds & reconciliation | refund requests with reservation and provider idempotency; chargeback → compensating allocations; settlements (API + CSV), matching engine, cases, dashboard | 5 |
| **8** | Parent portal & reports | per-child summary, multi-invoice checkout, statement download, family disputes; the remaining reports; teacher status chip (D4) | 5–7 |

Estimated order of size: slices 2, 5 and 7 are the large ones; 1 and 4 are small; 6 and 8 medium.

---

## 14. Test matrix

Mapped onto the repo's conventions: unit specs beside existing ones; DB-gated e2e (`test:db`); a cross-tenant case per new table; **every guard mutation-validated** (break it, watch the named test fail); doubles that honour `where`/`orderBy`/`take` and model rollback.

| Source category | Tests (new unless noted) |
|---|---|
| Unit | money arithmetic & rounding (basis points); invoice totals; every state machine (exhaustive transition tables); allocation order; partial/over-payment; credit notes; refundable amount; permission policy; provider payload mapping (existing `*-wire.spec.ts` extended) |
| Property-based | allocation invariants over random amounts/orders: Σallocations ≤ payment, Σ per invoice ≤ total, statement opening + movements = closing |
| Integration (DB) | schedule → generation (idempotent re-publish, resumable run); invoice issue; parent authorisation (IDOR by changed id → 404); attempt creation; verified webhook; duplicate, **concurrent** duplicate, out-of-order, forged, malformed webhooks; amount and currency mismatch → case; allocation; manual approval (creator ≠ verifier); refund approve/process; settlement import twice; matching; cross-tenant |
| Concurrency | two finance officers allocating one payment; two refunds racing the last refundable amount; generation run restarted mid-batch — each proven RED without its lock first |
| E2E (driven through the web) | the source's 10-step journey + its 13 extra scenarios (failed→retry, double click, timeout→verified, webhook before redirect, webhook before init persisted, overpayment→credit→next invoice, unverified transfer, refund reopens balance, chargeback after PAID, cross-school attempt) |
| Non-functional | generation of a 1,200-pupil school; report queries on volume (app role, bound params); webhook burst; settlement file of 10k rows; upload abuse; mobile viewport; accessibility |

---

## 15. Risks, assumptions and open questions

### 15.1 Risks
| Risk | Mitigation |
|---|---|
| **R1 Allocation migration** changes the meaning of "paid" for every invoice | Backfill 1:1; switch `netPaidOf`; run the ledger-integrity sweep before and after and require zero new mismatches; keep `payment.invoiceId` until all writers are on the allocation service |
| **R2 A second posting path** creeps in | Gate: computed set of writers into allocations; one `AllocationService` |
| **R3 Generation load** — a large school's publish | Batched in chunks inside the 5-second interactive transaction limit; restartable run record; measured at 1,200 pupils before merge |
| **R4 Webhook dedup** — `providerEventId` not stable on every rail | Per-rail extraction tested against each provider's published contract (`*-wire.spec`); fall back to (gateway, reference, eventType) |
| **R5 Settlement data** — CSV formats differ per provider/bank | Start with Paystack settlement API; CSV import behind a column-mapping profile; refuse unknown formats |
| **R6 Role sprawl** | Two new roles (cashier, auditor) minimum; bursar only if D2 |
| **R7 Untested rails** — mobile-money sandboxes have never been exercised | Unchanged by this plan; do not claim those rails proven |

### 15.2 Assumptions
- A1 Multi-campus means multiple schools in a group (no campus entity).
- A2 One currency per invoice and per payment; no FX conversion anywhere (repo rule).
- A3 The existing `fee_item` catalogue keeps working for one-off invoices.
- A4 Hostel/transport fee runs stay as they are in this extension.
- A5 No general-ledger accounting in scope (C7).

### 15.3 Decisions — ACCEPTED as recommended on 2026-10-16
| ID | Question | Recommendation |
|---|---|---|
| **D1** | Campus scope — is "campus" ever something other than a school in a group? | No campus column; use school groups |
| **D2** | Add a dedicated **bursar / finance approver** role, or keep `fee.approve` on principal + school_admin? | Add `bursar` — schools with one principal cannot otherwise separate finance approval from everything else |
| **D3** | Credit notes: formalise `invoice_adjustment` as credit notes (numbered documents), or keep adjustments and add credit notes beside them? | Formalise — one correction document, numbered, printable |
| **D4** | Teacher / student finance visibility — a paid/owing chip for teachers? student read access? | Status chip only (no amounts) for class teachers; students read-only own invoices (as today) |
| **D5** | Invoice / receipt / payment number format — per-school configurable sequence (e.g. `INV-2026-000123`)? | Yes, per-school sequence table with an atomic increment; prefix configurable |
| **D6** | Double-entry ledger now or later? | Later; keep the journal CSV for the school's accountant |
| **D7** | Fold `mobile_money_intent` into `payment_attempt`? | Fold in during slice 4 (one attempt model for every rail) |
| **D8** | Parent multi-invoice checkout across **several children** in one payment? | Yes — one payment, allocations to each child's invoices, one receipt listing them |
| **D9** | Partial-payment policy — minimum amount / instalment-only per school? | Per-school setting; default "any amount ≥ 1 minor unit" (today's behaviour) |

---

## 15.4 Progress log

**Stage 0 — done.** Findings in §2 re-confirmed against the code. Two corrections to this plan came out of it:
- The finance role sets were not one set but **ten hand-kept copies in two meanings** (who *sees* all billing vs. who *runs* the finance office), already drifted: search omitted junior_admin, the receipt download omitted board and junior_admin, two "tell finance" lists omitted the principal, five inline copies still granted super_admin. Stage 1 therefore adds two shared constants (`FINANCE_READ_ROLES`, `FINANCE_OFFICE_ROLES`) rather than a third copy.
- Correlation IDs move from stage 1 to **stage 4**: there is no request-scoped context in the API today, and the webhook inbox is where a correlation id first earns its keep (one id from provider event → attempt → payment → receipt). Pure calculation helpers likewise land with the stage that first uses them (2, 3, 5), so none ships unused.

**Stage 1 — merged (#237).** Roles bursar / cashier / auditor (seeded, demo accounts, help, manual, `/reference`); permission `fee.payment.record` (a record-only holder's payment always waits for approval, and cannot be a refund); the ten role-set copies replaced by the two shared constants, with a gate against an eleventh; **F-1 interim fix** — cancel needs a reason (stored + shown), is refused while any money is paid or pending, and the cancel control says why instead of failing silently; `/fees` links finance reports for every role in the read scope (board and auditor had the scope and no link).


**Stage 2 — merged (#238).** Fee categories, schedules (versioned by lineage), items, eligibility rules (CLASS / LEVEL / STREAM / BOARDING / ROUTE / NEW_STUDENT / STUDENT), live preview, maker-checker approval through the workflow engine, publish, and a restartable chunked generation run; per-school yearly invoice numbering (D5) used by all four invoice writers; the invoice PDF. Deviations from the plan, each deliberate:
- **No `fee.schedule.approve` / `fee.schedule.publish`.** Approval is a `FEE_SCHEDULE_APPROVAL` stage on `fee.approve` (the money checker, already non-elevatable and already admitted by the review route); a third approval key would have been one more door for the route to open. Publishing needs `fee.schedule.write` and an APPROVED schedule — the control is the approval.
- **Uniqueness is on the schedule LINEAGE, not `(schedule, version, term)`.** A per-version key would let version 2 bill every pupil version 1 already billed. The partial index excludes CANCELLED, so cancelling a v1 bill and publishing v2 is the correction path; a re-run of the SAME version does not re-bill a pupil whose bill from it was cancelled.
- **The approver approves what was submitted:** a content hash in the request payload, re-checked by the finalized hook — not in the plan, added because "approve then edit" was otherwise possible between submission and decision.
- **No `GROUP` eligibility kind** — there is no pupil-group entity to evaluate it against; a rule that matched nothing would be a control that governs nothing. **No `effectiveFrom/To`** — a schedule carries the due date its bills need.
- **No separate run page** — runs (counts, every pupil not billed with the reason, resume = run again) are on the schedule page; `GET /fees/generation-runs/:id` was dropped as a route no screen called.
- **`allocationPriority` is stored and snapshotted onto lines, but has no control** until allocation (stage 5) gives it a meaning.
- Fixed in review: the /fees "raise an invoice" form was hidden from accountants and bursars (`/students` needs `class.read`) — now `GET /fees/pupils`; and the bursar could not SEE or approve money-control / fee-schedule requests in the Approvals inbox (list scoped to own requests, buttons gated on `workflow.review`) — the list now follows `canReadRequest`, the buttons `awaitingMe`. Documents and analytics now treat the bursar like the accountant.

**Stage 3 — merged (#239).** Standing discounts (`student_discount`, rls/117) — FIXED / PERCENT / SIBLING / SCHOLARSHIP / STAFF_CHILD / WAIVER, for a session or one term, on every item or one category, an amount off each bill or a percentage in basis points with an optional per-bill cap — requested by `fee.manage`, approved through the workflow engine (`STUDENT_DISCOUNT_APPROVAL` on `fee.approve`, a different person), and priced at generation by ONE pure rule (`discountsForBill`) shared by the preview, the approver's summary and the bills. Credit notes per **D3**: the approved adjustment IS the credit note, numbered from its own `CREDIT_NOTE` sequence (`CN-2026-000014`) at approval, with a PDF. Deviations, each deliberate:
- **A discount is its own negative LINE, not a `discountMinor` column on the line it reduces.** Every reader that sums lines (the ledger-integrity check, the invoice PDF, revenue-by-source) stays correct unchanged; the line carries `studentDiscountId` and source ADJUSTMENT, the same shape a credit note already has. The bill line names the TYPE, never the reason — a reason may name a hardship or a sponsor.
- **No `fee.discount.request` / `fee.creditnote.request`.** Requesting is `fee.manage`, as adjustments already were; approving is `fee.approve`. Two more keys would be two more doors.
- **No `credit_note` / `credit_note_item` tables.** D3 says formalise; `invoice_adjustment` gained `creditNoteNumber` + `approvedAt`. A credit note is against the bill, not a line — line-level credit lands with allocation (stage 5) if a school needs it. Adjustments approved before this stage are NOT given numbers (that would claim a sequence nobody issued); they print as unnumbered.
- **`supportingDocumentId`, `validFrom/To` dropped.** A discount's period is its session/term; an upload with nothing that reads it would be a field no screen can use.
- **SIBLING and STAFF_CHILD are VERIFIED, not computed.** The plan said "computed"; deciding automatically that a second child earns 10% is policy a school has not stated. The request is checked (a guardian shared with a pupil on roll; a guardian on the staff, or a named staff member flagged for the approver) and the evidence is stored and shown. It is not re-checked at generation: a discount that silently vanished when an elder sibling left would be a charge nobody decided. Ending it is the school's act.
- **Withdraw only after a send-back.** The engine has no initiator cancel; a request still awaiting a decision is ended by the approver rejecting it, which leaves nothing pending in anybody's queue.
- A full waiver produces a ZERO bill, written PAID by `invoiceStatusForNet` rather than ISSUED (the reminder sweep would chase a family who owe nothing). Both ISSUE paths (`/invoices/:id/issue`, `issue-bulk`) apply the same rule to a zero draft issued later, and tell the family there is nothing to pay.
- Found and fixed on the way: the unified approvals feed (`/approvals/pending`) read adjustments with status `"PENDING"` — a status no adjustment has ever carried — so no pending discount or waiver ever appeared in it; and its fee items linked to `/fees/invoices/<id>`, which is not a route.
**Stage 4 — merged (#240).** Payment attempts for every invoice card checkout (Paystack and Stripe): written BEFORE the provider is asked, the reference shared by the webhook event, the payment and its receipt (the correlation id, end to end); an `Idempotency-Key` returns the same attempt; a still-open checkout for the same payment is HANDED BACK instead of a second being opened; a racing click is a 409 enforced by a partial unique index, not only a lock; a provider failure is a FAILED attempt with the reason; settlement marks it SUCCEEDED in the posting transaction. The webhook inbox: `gateway_event` gains a provider event id (Stripe `evt_…`; Paystack `<event>:<object id>`, plus the payload hash for dispute reminders), a payload hash and RECEIVED → PROCESSING → PROCESSED | FAILED; a redelivery of a processed event is not dispatched again; a dispatch that throws is FAILED with the reason and still errors to the gateway; an operator replays a FAILED or stuck event through the webhook's own dispatcher (`/operator/gateway-events`). Deviations, each deliberate:
- **D7 (fold `mobile_money_intent` into `payment_attempt`) is NOT in this stage.** The three mobile-money rails are pinned by wire tests against each provider's contract and have their own recovery sweep; folding them is a change to every one of those paths and deserves its own review. Mobile-money callbacks are still recorded in `gateway_event` as evidence only (status null).
- **Attempts cover invoice payments only.** Subscription, admission-form, message-credit and prepay checkouts open no attempt yet; their settlement paths are untouched. *(Closed 2026-10-23: every hosted checkout now opens one — `purpose` + `subjectKey` on `payment_attempt`, the shared `payments/checkout-attempt.ts`, marked SUCCEEDED by each kind's own settlement; a gate fails on a checkout caller that opens no record. DoD #13 is now met for every checkout.)*
- **No IGNORED_DUPLICATE rows.** A redelivery increments `attemptCount` on the one row instead of adding rows — the count answers "how often did the gateway retry", and the unique key stays a key.
- **Status changes go through two SECURITY DEFINER functions** (`gateway_event_receive`, `gateway_event_finish`, plus `gateway_event_claim` for replays) rather than an UPDATE grant: the webhook runs with no tenant, so a plain UPDATE could only work by letting the app role SELECT every school's events. The functions touch processing columns only; the evidence stays immutable (tested: the app role's UPDATE is a 42501).
- **No separate correlation-id column.** The gateway reference already travels from attempt to event to payment to receipt; a second id would be one more thing to keep in step.
- **Abandoned is derived, never stored** (PENDING past its 30-minute window), because PENDING never auto-fails — a late charge still settles it.
- **Measured at platform scale** (3M deliveries, 900k attempts): webhook ~6 ms flat; the inbox work queue needed a partial index over unresolved rows (83 → 5 ms); the Processed tab is bounded to 30 days. Retention now keeps an unresolved (FAILED/stuck) delivery until it is dealt with, instead of purging it at 730 days.

**Stage 5 — split in two, deliberately.** Allocations change what "paid" means for every invoice; bundling the change of definition with the features that USE it would make a moved number impossible to tell from a feature. So:

**Stage 5a — merged (#241). The allocation ledger, behaviour provably unchanged.** `payment_allocation` (rls/119, append-only), BACKFILLED one row per POSTED payment (a refund negative); every writer that posts money — settlement (every gateway, mobile money, dedicated accounts, reconciliation), record and approve, credit apply and overpayment-to-credit, library fines, scholarship award and reversal — applies it through ONE writer (`allocatePayment`, or a nested create on the privileged client); every reader of "paid" (the invoice page, the balance checks, finance report, ageing, analytics, campus ageing, ledger integrity, scholarship, plans, mobile money) reads allocations through ONE definition (`netPaidMinor` / `netPaidByInvoice` / `netPaidByInvoiceSql`). Readers of money RECEIVED — collections by date, take-rate revenue, held funds, the journal, the cumulative-recording threshold, the pending queue — stay on payments, on purpose. Guarantees:
- **A deferred constraint trigger** refuses, at commit, a POSTED payment whose allocations do not sum to its signed amount, an allocation on a payment that is not POSTED, and an allocation across currencies or schools (SECURITY DEFINER — under the caller's RLS another school's invoice is invisible, so a cross-tenant allocation would find nothing to object to). Mutation-validated.
- A source gate (`every-posted-payment-is-allocated`) names any writer that posts without allocating, for the paths no test drives.
- Old and new definitions agree on 0-of-405,000 invoices at ten-year volume, and the core aggregate is no slower (95 ms vs 100 ms); an e2e drives record → approve → refund and compares them; on the local demo database, 23 payments became 23 allocations and 0 of 12 invoices with money differ.

**Stage 5b — built on 5a (branch `feat/finance-stage-5b`).** The features the ledger exists for:
- **One payment across a pupil's invoices** (`POST /students/:id/payments`, `/fees/students/[id]/pay`): oldest due first, or the invoices chosen in the order chosen, by ONE pure rule (`planAllocation` in `@sms/types`) that the form's preview, the posting and a later approval all call. What a bill can still take is ONE definition too (`open-invoices.ts`: total − allocations − money awaiting approval). An excess becomes credit ONLY on the recorder's explicit yes — an extra zero is a refusal, not a silent credit. Every one-invoice rule still applies, judged across the pupil: a cashier's payment always waits, the approval threshold is cumulative over the pupil's recent payments in that currency. A payment that waits stores what it ASKED (`payment.allocationRequest`) and is placed at approval against the balances as they are then; anything no longer owed becomes credit (received money with nowhere to go). One receipt names each bill.
- **Moving money between a pupil's invoices** (`POST /payments/:id/reallocate`, `PAYMENT_REALLOCATION`, the payment page `/fees/payments/[id]`): maker-checker; same pupil and currency only (the more restrictive option — a sibling's bill is paid by refund + payment); only a payment RECEIVED (a refund, applied credit or scholarship award stays where it was made); bounded by what the payment has on the source, the source's net paid, and the target's room. Done by REVERSAL: every live allocation of the payment on the source is cancelled by a negative row naming it, then the money is allocated afresh. The history page reads top to bottom; nothing is edited.
- **Cancelling an invoice that holds money** (`POST /invoices/:id/cancel`, `INVOICE_CANCEL_TO_CREDIT`): the full fix for F-1. An invoice holding nothing is still cancelled at once; one holding money raises the request, and approval moves exactly the amount the approver read into the pupil's credit (`moveInvoiceMoneyToCredit`, the same double entry an overpayment uses) and withdraws the bill. A payment awaiting approval blocks it.
- **Both decisions are re-checked inside the approval**; one that no longer holds is REFUSED and changes nothing — moving or crediting a different amount from the one read would be approving something nobody approved.
- Permissions: requests on `fee.manage`, decisions on `fee.approve` through the engine — the stage-3 shape, NOT the plan's separate `fee.allocate`/`fee.reallocate`/`fee.invoice.cancel` keys, which would have added three grants to the same five roles for no difference in who can do what.
- NOT in 5b, deliberately: paying several invoices in ONE ONLINE checkout — that is stage 8 (parent portal), and touches every rail's settlement.
- Verified (2026-10-19): `test:db` 719 suites / 7,163 tests green (the one skipped suite is the opt-in volume spec); web 69 suites / 580 tests; typecheck 13/13; role route smoke green for all 21 roles. The smoke had been resolving `/invoices` as an array (it is a page), so the invoice page was only ever smoked with a dummy id, and the two new routes were requested with a literal `[id]` — it now resolves a real invoice with a payment and fills both; the bursar sees both pages, a parent and a teacher get the not-found state (404-not-403).

**Stage 6 — built in slices.** 6a receipt records · 6b void and reissue (maker-checker) · 6c the cashier desk (evidence upload, duplicate-reference warning, end-of-day report) · 6d statements.

**Stage 6a — receipt records (branch `feat/finance-stage-6`).** A receipt is a stored document (`receipt`, rls/120, append-only for the app role), numbered from the school's own `RECEIPT` sequence (`RCT-2026-000001`), one ISSUED per payment (partial unique index), and backfilled with the number each payment's PDF always printed. It is issued by `allocatePayment` — the one writer every posting uses — for kind PAYMENT only, so every rail has one and a reallocation issues nothing new. The PDF, the journal CSV and the payment page all read the stored number (they used to derive it two different ways). Each receipt carries a 12-character code and a QR to a public check page `/verify/receipt/[slug]/[code]`, built like the report-card verifier (slug first, the school's GUC, one 404, rate-limited, audited, not module-gated), showing only what the receipt carries. Deviations, each deliberate:
- **No `verifiedAt/verifiedById` columns on payment, no `fee.receipt.void` yet.** Approval is already recorded on the payment (`approvedById`), and voiding is 6b.
- **Refunds and applied credit get no receipt record.** They are not money received; their PDF keeps the reference it always printed, and the journal leaves the receipt column empty for them rather than printing a number that was never a receipt.
- **Backfilled codes are 12 hex characters** — every hex digit is in the code alphabet, so they verify like new ones (48 bits rather than 60; the rate limit and the slug make that irrelevant to guessing).

**Stage 6b — void and reissue (branch `feat/finance-stage-6`).** `POST /receipts/:id/void` (`fee.manage`) raises `RECEIPT_VOID` (one fee approver, not the requester), applied in the approval's transaction with the receipt locked and re-checked. With a replacement: old VOID, new receipt with the next number and a new code. Without: the payment is left with none, and issuance never re-issues for a payment that has ever had a receipt. The old receipt stays and answers VOID at the public check; its PDF prints stamped VOID; the family is told which receipt to keep; the payment is never changed. The database allows exactly ISSUED → VOID: column-level UPDATE on the void columns (rls/121) plus a trigger (migration `20270608000000`). Deviations:
- **No `fee.receipt.void` permission.** Requesting is `fee.manage` and deciding is `fee.approve` through the engine — the stage-3/5b shape; a separate key would grant the same five roles the same power.
- **Void is not tied to a refund yet.** A refund names an invoice, not the payment it returns, so nothing can void the right receipt automatically; that arrives with refund requests (stage 7), which name the payment.

**Stage 6c — the cash desk (branch `feat/finance-stage-6`).** Three parts:
- **The same slip twice** — a bank / teller reference already on a standing payment received is refused at BOTH typed-reference doors (409 `DUPLICATE_REFERENCE`, naming the earlier payment; trimmed, case-insensitive, expression-indexed); the recorder may confirm it is different (audited) and the approver queue shows the other payment beside it. Found on the way: the invoice page's payment form never sent a reference at all; and a REJECTED payment held the stage-4 `(invoiceId, reference)` key for ever — the key is now partial (`status <> 'REJECTED'`).
- **End of day** — `/fees/cashier` + `GET /fees/cashier/day`: what one person KEYED at the desk on one school day, per currency / method / kind / status in SQL, never across currencies; cashier = own till, office = any. `payment.manual` records "keyed at the desk", because a rail payment is stored under whoever raised the invoice; history is not guessed. Plus a searched, capped pupil finder a cashier can use.
- **Proof of payment** — `payment_evidence` (rls/122, append-only) through the one upload path (bytes read on confirm, hash audited); added by the office or the cashier who keyed the payment, opened by the finance read scope (audited); the approver queue counts it.
Deviations: **no cashier "session" (open/close a till)** — the day is the unit a desk is counted against, and a session object nobody closes would be a second clock to disagree with; **no `evidenceDocumentId` on payment** — evidence is its own append-only table, so a payment can carry several files and none is ever overwritten.

**Stage 6d — account statements (branch `feat/finance-stage-6`).** `GET /students/:id/statement` (+ `.pdf`, page `/fees/students/[id]/statement`, linked from every invoice): per currency, an opening balance, every entry with a running balance, and the closing one, over a period of school days. Charges are invoice LINES (an issued bill is one entry; a later late fee or credit note is its own), money is payment ALLOCATIONS (a payment dated when paid, with its receipt; moves and moves into credit dated when made). Pending payments and credit held are shown beside the balance, not in it. The pupil, their guardians and the finance office only — one shared rule with the invoice pages. Deviation: **no separate `/fees/family/summary`** — that per-child summary belongs to stage 8 (the parent portal), where it sits beside multi-invoice checkout.

**Stage 6 — complete** (6a receipts, 6b void and reissue, 6c the cash desk, 6d statements), plus a stage-4 race fixed and three lookups made usable by the app role under RLS, all on `feat/finance-stage-6`.

**Stage 7a — refund requests (branch `feat/finance-stage-7`).** `refund_request` (rls/123), `RefundService`, `/fees/refunds`, the payment page's Refunds card. A refund names the PAYMENT it returns and the invoice it comes off; open requests are the reservation (§7.4, non-refundable lines counted as paid first); a different fee approver decides it (`REFUND_REQUEST`), re-checked at approval and again at payout; the ledger is written only when the money has gone — paid out by the school (method + reference), or back to the card through Paystack, PROCESSING committed BEFORE the call, an unknown outcome resolved by asking (hourly `fees.refundRecovery` + Check), never assumed failed. A full refund voids the receipt. The old REFUND-against-an-invoice door is closed. Deviations: **one fee approver, not UNDER_REVIEW as its own state** (the workflow request is the review); **Stripe (USD) card refunds are manual-only** for now; **Paystack refund webhooks are not consumed** — the sweep asks instead.

**Stage 7b — chargebacks (branch `feat/finance-stage-7`).** A LOST fee dispute is taken off the bills in the transaction that records it (`chargeback.ts`): a POSTED REFUND `CB-<dispute>` allocated negatively off the bills the payment paid (named bill first, each bounded by what the payment has on it), statuses following, the receipt voided on a full reversal, unsent refunds of the payment cancelled; anything the bills cannot take is reported, never invented. Once per dispute (unique `reversalPaymentId` + a trigger: the outcome then stands); a later "won" is reported, not applied. A charged-back payment is refused by every refund door. Deviation: **the reversal is a REFUND-kind payment, not a new CHARGEBACK kind** — the sign rule (`kind === "REFUND"` subtracts) is written in many readers and a new kind would have to be swept through all of them; the statement and dispute screen name it from the dispute that made it.

**Stage 7c, part 1 — settlements from a file (branch `feat/finance-stage-7`).** `settlement_import` / `settlement` / `settlement_transaction` (rls/124), `SettlementImportService`, `/fees/settlements`. A settlement file in the platform's template is parsed by one pure rule shared with the browser, imported whole or not at all, idempotent on its SHA-256 and per (provider, settlement id); every line matched by `matchSettlementLine` against what we charged (`payment_attempt.chargedMinor`), what we hold, and what was settled before. Re-match after the ledger moves. Deviations: **the CSV is the platform's template, not a provider's export** (no provider format was available to verify against); **the Paystack API pull is part 2**, behind a check that every fetched charge is this school's.

**Stage 7c, part 2 — the Paystack settlement pull (branch `feat/finance-stage-7`).** `SettlementSyncService` (daily `fees.settlementSync`, OFF unless `PAYSTACK_SETTLEMENT_SYNC=on`), `settlement_hold` (platform-only, rls/125), `/operator/settlement-holds`, "Card payments not yet settled" on `/fees/settlements`. One read for the platform; the school by the subaccount paid to; every charge attributed from OUR records and cross-checked against the provider's split; one foreign charge, an unknown subaccount or mixed currencies hold the whole settlement for the operator; written in the school's own tenant transaction by the shared writer. Deviation: **the sandbox has no settlements** (test mode does not settle), so the field check moves to the first live account, read-only, before the switch is turned on.

**Stage 7d — reconciliation cases and the dashboard (branch `feat/finance-stage-7`).** `reconciliation_case` (rls/126), `ReconciliationCaseService`, `/fees/reconciliation` + `/fees/reconciliation/cases/[id]`. Every exception line of a recorded settlement opens a numbered case (RC-…) in the same transaction, by the one writer import and pull share; a re-match closes what the ledger now explains and supersedes a changed problem with a new case; a card payment no settlement covers is opened by hand and closed by the settlement that covers it — directly when the provider reports it, and through a second fee approver's confirmation when it arrives in a file somebody imported (`RECON_SETTLEMENT_CONFIRM`, added after the security review). Owned only by somebody still here who holds `fee.reconcile.manage` (told on assignment); closed by a person saying what it was; written off by a different fee approver (`RECON_WRITE_OFF`). Figures fixed by a column grant, a closed case fixed by a trigger, one live case per line by a unique index. The dashboard ages every open case per currency, and its figures are never narrowed by the list; the closed record is read a school calendar year at a time. Deviations: **OPEN → ASSIGNED → RESOLVED | WRITTEN_OFF as planned, plus ASSIGNED → OPEN** (an owner can be taken off); **a write-off records the decision and moves no money** (the books are corrected on the payment itself); **the "reconciliation exception report" is the dashboard and its list** — an export is left for stage 8's reports.

**Stage 8 — built in slices.** 8a the per-child fee summary · 8b one online checkout across several bills · 8c "report a problem" · 8d the remaining reports · 8e the teacher's paid/owing chip (D4) and the missing notifications.

**Stage 8a — each child's fees at a glance (branch `feat/finance-stage-8`).** `GET /fees/family-summary`, the per-child cards on the parent's `/fees`, and the family page: per child, per currency — owed, overdue, not yet due, awaiting approval, paid in the last 120 days, credit, next bill due — from ONE pure rule (`summarisePupilFees`) and ONE batched reader. It replaced the family page's own figure, which summed every currency into one number and read "paid" from payments, not allocations.

**Stage 8b — one checkout across several bills (branch `feat/finance-stage-8`).** `POST /students/:id/pay/init`, `GET /fees/family/:studentId/bills`, `/fees/students/[id]/checkout` ("Pay bills →" on each child's card). An ordinary charge named against the first bill; the attempt records every bill it covers (`spreadInvoiceIds`, fixed by a trigger), and the ONE settlement path reads that record by reference to spread the money — so the webhook, verify-on-return and the reconciliation sweep all spread it with no new door. Every one-bill guard applies to every bill. Deviation: **one pupil per checkout** (siblings are separate checkouts) — the 5b rule that money moves between one pupil's bills only.

**Stage 8c — "report a problem" (branch `feat/finance-stage-8`).** `fee_query` + `fee_query_message` (rls/127), `/fees/queries`, "Report a problem with this bill". A family raises a numbered question (FQ-…) about their own child's bill or payment — whose money it is comes from the bill, never the request; the finance office (`fee.manage`) answers in a thread that is append-only; OPEN/ANSWERED says whose turn it is; either side closes it. Deviation: **called a question, not a dispute** — "dispute" is the gateway chargeback (stage 7b), and a family's question moves no money; a refund is still asked for on the payment, by the office.

**Stage 8d — the remaining reports (branch `feat/finance-stage-8`).** `FinanceReportsService`, `/fees/finance-reports/:key` (+ `export.csv`), `/fees/reports/[key]`, `fee.report.read` (finance office, auditor, board). Eight reports on ONE engine — invoice register, outstanding by class (optionally one term), payment methods, discounts & waivers, credit balances, refunds, reconciliation exceptions, fee-category performance — each a single SQL source that the page, the per-currency totals and the streamed CSV all read, so an export equals the screen. Deviations: **collected per category is shared out pro rata** (allocations name a bill, not a line) and the report says so; **"cashier collection (EOD)" and "student account statement" were already built** in 6c and 6d.

**Stage 8e — the teacher's chip and the missing notices (branch `feat/finance-stage-8`).** D4 as decided: the class's NAMED form teacher sees, on the roster, which pupils have fees overdue — a yes/no from the family summary's own rule, never an amount (`GET /fees/class/:classId/status`, `fee.status.read`, audited, anyone else 404). Notices: `PAYMENT_PENDING` (a payment held for a second signature), `PAYMENT_FAILED` (a held payment rejected; a mobile-money prompt that did not complete, told once on the claim), `PAYMENT_REVERSED` (ESSENTIAL — the chargeback notice had been typed as platform `BILLING`), `INVOICE_DUE_SOON` (daily, three days ahead on the school's calendar, once per bill, mutable). `REFUND_UPDATE` and `FINANCE_EXCEPTION` already existed; cancelled and credited-to-zero bills already dropped out of reminders. Deviations: **the chip is the form teacher's only** (not every teacher of the class), and **"overdue" alone** — "not yet due" is not shown at all.


**Security review — definition of done #20 (2026-10-23, branch `fix/finance-security-review`).** Four independent reviews of everything since #241 (family surfaces; refunds, chargebacks and allocations; settlements, reconciliation and reports; receipts, the cash desk and evidence), each finding traced in the code and then re-verified by hand before any fix. Fixed, each driven through the real service and mutation-validated:
- **HIGH — the refund sweep could adopt another school's refund.** Paystack's note was the refund number alone; every school has an `RFD-2026-000001` on the one platform account, and a resend reused the note. The note is now per attempt (`refundAttemptNote`), and a found refund of another amount is left PROCESSING, never failed.
- **HIGH — money an open refund held could be moved first** (reallocation, cancel-into-credit, overpayment-to-credit), and a card refund at the provider posts without a re-check — the family kept both. One reservation (`refundReservedByInvoice`) binds every writer and the move preview.
- **MEDIUM — one payment could be refunded twice**: the per-payment bound counted OPEN refunds only, and a processed refund never lowers the payment's own allocations. It counts processed ones now.
- **Production blocker, found beside the review — no user could be created on RDS.** The name-search trigger writes a FORCE-RLS table with no write policy; locally the migration role is a superuser and bypasses it. rls/129 grants the trigger's owner alone; the test rebuilds the RDS condition.
- **MEDIUM — F73 reached one confirm of five**: proof of payment, approval attachments, discipline evidence and task hand-ins recorded the uploader's own key, which the presign can overwrite for 15 minutes. `verifyAndSealUpload`; a gate computes the callers.
- **MEDIUM (latent until `PAYSTACK_SETTLEMENT_SYNC=on`) — one school's CSV row could stop another school's settlement being pulled**; "already recorded" is keyed by school now.
- **A day's settlement over NGN 21.4m could not be recorded** (int4 totals); bigint since migration `20270628000000`.
- **LOW**: a fee-question refusal that confirmed another family's payment exists; unaudited office reads of fee questions and of pupil-naming report pages; no step-up on refund payout/send; decoded `../` route params walking a server-side GET to another route.
Rejected on re-verification: "a leaver may be told of a reconciliation case" — `holdersOf` already filters to ACTIVE.
**Decided and done after the review:** (a) a reconciliation case about money the school has NOT received (`reconCaseIsShortfall` — UNSETTLED, or settled short) closes only on a DIFFERENT fee approver's word, through the write-off request carrying the resolution; the case page sends it for approval rather than offering a button the server refuses. (b) A payer cannot hold two live checkouts over one bill — a provider's link cannot be withdrawn, so the second is refused (409) saying when the first expires; every bill in a checkout is locked. (c) A bill cancelled mid-checkout keeps its documented behaviour: its share posts as an overpayment and finance is told (stage 8b's test pins it) — recoverable, where refusing would leave money taken and unposted. (d) F73's remaining siblings are sealed too: the Document Vault, LMS material (served inline to pupils) and a pupil's assignment file answer — the last an integrity hole, a file handed in at the deadline swappable afterwards. Lesson VIDEOS and recordings (up to 1.5 GB) are sealed too, by a copy INSIDE storage that is then checked — the bytes never pass through the API (`sealLargeUpload`). The gate now counts every service that issues an upload link.


**Settlement routing (2026-10-23, branch `feat/settlement-routing`).** Four fixes to how a school's money reaches its own bank, found tracing the request → link → settle path before go-live: (1) the platform's cut has ONE source — a subaccount is created at 0% and `PLATFORM_FEES_COMMISSION_PERCENT` is removed; (2) an approved settlement account is applied once, after the approval commits (`school_settlement_account`, rls/130, hourly `fees.settlementAccountApply`, update-in-place, find-by-change-id before create, a definite refusal terminal); (3) where each charge's money went is recorded with it (`payment_attempt.splitTo`, `student_virtual_account.splitTo`) and settlement reads that, a checkout is handed back only to the same destination, and a prepayment is split to the school — refused until it has an account; (4) `PAYSTACK_SETTLEMENT_SYNC=dry-run` rehearses the pull against the live account and writes nothing, with the switch-on procedure in the incident runbook. Then (5): every kind of school money the platform holds is owed on screen and released together — `platform_held_receipt` (rls/131) for prepayments, transfers to credit and admission form fees, backfilled only where certain.

---

## 16. Definition of done (adapted)

The source's 20 points, with this repository's equivalents:

1. Migrations replay from scratch (`migrate deploy` on an empty DB) **and** apply to a populated one; RLS files registered and applied.
2. Demo seed (`SEED_DEMO_DATA=true`) includes schedules, invoices, payments, allocations, a refund and a reconciliation case.
3. Schedules can be created, approved by a different person, and published.
4. Generation cannot duplicate (database constraint, re-publish test).
5. Parents see only linked children (IDOR test → 404).
6. Full, partial and multi-invoice payments work through the web.
7. Verification is independent of the redirect (webhook-first and redirect-first both tested).
8. Duplicate and concurrent callbacks post once.
9. Receipts exist only for verified posted payments; void keeps history.
10. Overpayment creates visible credit.
11. Refunds are maker-checker, reserved, idempotent at the provider.
12. Reconciliation exposes every mismatch as a case; nothing silently changes a balance.
13. Every protected action is audited with a correlation id.
14. `rls.e2e-spec` green with a case for every new table.
15. `test:db`, web tests and the role route smoke pass; every new guard mutation-validated.
16. Typecheck and lint clean.
17. `API.md` regenerated (`build:api-doc`) and the `/reference` guides updated (`module-reference-is-complete`).
18. New environment variables documented (and fail-closed at boot where a mis-set value is unrecoverable).
19. Runbook sections: failed webhooks, stuck pending attempts, unmatched transfers, reconciliation failures, generation-run recovery.
20. A security review of the finished module with no unresolved high-severity finding.
