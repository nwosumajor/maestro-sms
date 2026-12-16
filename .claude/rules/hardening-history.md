---
paths:
  - "apps/api/src/**"
  - "apps/web/**"
---

# Rules from the July and August 2026 review passes

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## July 2026 review-and-hardening sweep — BUILT
Three full application reviews (security / consistency / efficiency / revenue)
plus user-driven fixes, all verified against the live stack:
- **Concurrency guards**: workflow transitions write via optimistic `updateMany`
  on `(id, state, currentStage)` (no lost approvals / double stage-advance);
  hostel allocation row-locks the room (`SELECT … FOR UPDATE`) before the
  capacity count; library issue atomically CLAIMS a copy (`updateMany
  availableCopies >= 1` + decrement). Proven with live concurrent requests.
- **Role-based "student" everywhere**: `listStudents` (staff path) and the
  operator's cross-tenant student view list users holding the student ROLE
  (ROSTER_WIDE_ROLES governs the school-wide list; enrollment-derived lists hid
  every not-yet-enrolled student). Relationship-scoped paths unchanged. One
  definition of "student" = the billing seat count.
- **FEE_SCHEDULE maker-checker** (workflow type, systemOnly): hostel/transport
  fee runs move money, so a (head-)warden / head-driver run creates an approval
  request (initiator billing scope snapshotted into the payload); a
  `workflow.review` holder (≠ initiator, engine-enforced) approves and a
  WorkflowHooks reactor posts the run in the SAME tenant tx. Admins post direct.
- **Rename/delete parity** with dependency guards (409 + a message saying what
  blocks it): classes (empty-only), subjects (+ case-insensitive duplicate guard
  on create; offering-removal endpoint), library books (no loan history),
  hostels (no rooms) + rooms (no allocation history), vehicles (no routes) +
  route rename. Ledger history is never deletable.
- **Error interpretation**: `apps/web/lib/api-error.ts` + `sendSms(method, …)`
  in `play-ui.tsx` — every mutation failure carries the server message PLUS a
  plain-language status interpretation; all postSms consumers upgraded at once.
- **Bulk SIS import credentials**: approval generates a UNIQUE random temp
  password per student (hashed OUTSIDE the tx — bcrypt×N would blow the 5s
  interactive-tx cap; guarded batch claim), returns them ONCE (`credentials` on
  the approve response; login-slips CSV in the UI, formula-guarded), and sets
  `passwordChangedAt=null` to force a first-login reset.
- **HR account↔employment bridge**: /hr flags staff accounts awaiting an
  employment record; `hr/analytics` headcount adds `staffAccounts`+`unrecorded`;
  per-row inline Edit on the register (salary excluded — pay stays maker-checker).
- **Operator console at scale**: `GET /operator/tenants` is server-side
  searched/filtered/paginated (`q`/`plan`/`billing`/`page` → `TenantPageDto`);
  the registry query runs on the PRIVILEGED client (the subscription relation is
  tenant-scoped — an app-role relation filter under the operator's GUC silently
  matches nothing). Enrichment costs pageSize, not fleet-size. Light
  `GET /operator/tenant-names` feeds pickers.
- **Frontend "Register" identity**: Spectral display serif via next/font (the
  `--font-*` vars must be bound ONLY by next/font — a `:root` redeclaration
  later in the bundle silently beats next/font's class and disables the
  webfonts) + the `--rule` exercise-book margin-rule token (decorative only).
- **Efficiency**: analytics counts via `groupBy`/`count()`; competition
  standings `createMany` + batched result reads; messaging thread reads capped
  at 500 most-recent.

## August 2026 correctness pass — what changed, and the rules behind it
Twenty-five fixes found by asking, of each control, "is it applied on every path
that does the thing?" The durable facts:

- **A REGISTER IS NOT A QUEUE.** `LIST_CAP = 500` claims inbox views "only
  surface the most-recent page" — true of live work, false when the list is also
  the record a school reads LATER. Approvals, leave and assessments take filters
  + `page` and return the MATCHING total (before: 702 workflow requests returned
  500). Filter in SQL, and a search must AND onto the caller's scoping. `mine=1`
  is narrowed in memory ON PURPOSE (a stage permission inside JSON), safe only
  because live work is bounded. A fee run's DRAFTs finish with
  `POST /invoices/issue-bulk` — there was no batch way to issue a batch.
- **ELEVATION REACHES THE UI.** `activeGrantPermissions` is the ONE definition of
  what a grant gives, called by the guard AND by login/refresh. Before, a grant
  was honoured by the API and lit up no screen. A stage decided under a grant is
  in the IMMUTABLE trail — the reviewer's comment no longer REPLACES the
  system's notes (`??` became a join), which is where that fact vanished.
- **"TODAY" IS THE SCHOOL'S DAY** — including the transport boarding register
  (keyed on `(passenger,date,direction)`, so a wrong day OVERWRITES another
  journey). Remaining `toISOString()` uses label a document, never key a record.
- **A CONTROL WITH ANOTHER WAY ROUND IT IS NOT A CONTROL.** The leaver document
  gate ran on `getDownloadUrl`, not `streamFile` — the door the web uses. Both
  call one `assertReleasable`. A RECEIPT is never gated: withholding personal
  data over a debt is unlawful, not firm.
- **EXITED USERS CANNOT AUTHENTICATE.** `validateLogin`, `refreshClaims` and the
  password-reset path all refuse a non-ACTIVE user, which BOUNDS a whole class of
  "a leaver still has X" worries. A class change deliberately does NOT end a
  conversation, because that moves it to WhatsApp.
- **MONEY MUST SAY WHERE IT WENT.** A library fine lands on an ISSUED invoice (a
  DRAFT is not a bill — hidden from families and out of receivables, so an UNPAID
  fine was visible only by being paid), records the METHOD, and bills the charge
  rather than taking cash with nothing on the ledger.
- **REPORT WHAT YOU DID NOT DO.** The exeat sweep marked every overdue boarder
  as handled including the ones it could tell nobody about; it now marks only
  what it alerted, and alerts the FAMILY in their own words. An alumni broadcast
  reports `unreachable` (records with no linked account). The attendance rollup
  had no sweep at all — built, consumed by `useRollup`, and never populated;
  nightly now (`attendance.rollup` in the jobs catalogue), 452 ms -> 32 ms with
  IDENTICAL figures.
- **A SIGNAL IS NOT A PENALTY.** Scholarship signals report `disciplineUpheld`
  and `disciplineOpen` separately, never a DISMISSED complaint — `discipline.file`
  is held by students, so one count let a classmate's accusation count against a
  child asking for help with fees.

**Gates added, each validated by reintroducing the defect it exists for:**
`service-methods-nobody-calls` (a dead read is a query somebody can wire up in
one line; five removed, the sixth exempted with a reason),
`assertions-that-match-by-accident` (`not.toContain("5")` matched a digit in a
timestamp — made three times in this repo), `wire-shape-agrees` (`apiGet<T>`
ASSERTS the wire and never checks it; a paging change broke two pages with a
clean typecheck and 3,600 green tests). // GOTCHA: after ANY response-shape
change, grep the web consumers AND run `WEB_URL=http://localhost pnpm --filter
@sms/web smoke:routes` — the smoke is still the only thing that catches a
field-level break. Group console: also `node apps/web/scripts/group-console-walkthrough.mjs`.
