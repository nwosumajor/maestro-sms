---
paths:
  - "apps/api/src/hr/**"
  - "apps/web/components/hr/**"
  - "apps/web/app/**/hr/**"
  - "apps/web/app/**/leave/**"
  - "apps/api/src/workflow/**"
---

# HR, payroll and staff attendance

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

- **Payroll packs are VERSIONED BY TAX YEAR** (`payroll-uk.ts`). UK thresholds move
  every 6 April, so a pack that hard-codes one year is a bug with a start date.
  `UK_TAX_YEARS` is a table; the year is chosen from the period being PAID (so
  re-running an old month uses that month's rules); a period with no rates is
  REFUSED, never computed with the nearest year. Adding a year = one array entry,
  nothing else. Three things keep it from rotting: payslips are SNAPSHOTS
  (`breakdownEnc`, never recomputed) so history never moves; `payroll-uk.spec.ts`
  FAILS once the current date has no rates — a deliberate early warning, months
  before a school hits it; and a pack's throw is converted to a 400 in
  `PayrollService.createRun`, because "internal server error" sends a bursar to
  support instead of to whoever updates the rates. SCOPE: England/Wales/NI only —
  Scotland's bands differ and are deliberately unimplemented
  (`SCOTTISH_RATES_UNSUPPORTED`); non-cumulative (Month-1 basis), not HMRC-exact
  across a year of changing pay. Figures must be verified against HMRC before a
  real run. // GOTCHA: the STATUTORY REMITTANCE CSV — the one filed with a revenue
  authority and a pension administrator — divided by 100 and headed every column
  `(NGN)`, while the BANK EXPORT immediately beside it already asked the currency
  (`toMajor` + `currencyDecimals`) and interpolated `region.currency`. Classic
  sibling asymmetry: two exports off the same run, one right and one not. The
  figures AND the column names both follow the school's currency now. Also gone:
  an unreachable `catch` in the payslip PDF whose only body divided by 100 —
  `formatMoney` cannot throw (it falls back internally, still correctly scaled),
  so the single arm that would have been wrong was the one that could never run.
  LATENT, not live: `PAYROLL_PACKS` covers NG and GB only and `createRun` refuses
  a country without a pack, so no zero-decimal school can reach it — it would
  have gone wrong silently on the day one was added, which is the worst moment to
  find out, because the first evidence is a filing somebody has already made.

**HR maturity + multi-stage approvals + self-serve onboarding — BUILT**
(`apps/api/src/hr`, `apps/api/src/workflow`, `apps/api/src/operator`; migration
`20260627144259_*`, RLS `25_hr_payroll_rls.sql`; web `/leave`, `/hr`, `/hr/payroll`,
`/operator`). (1) The **Approval Workflow Engine is now multi-stage**: a
`WorkflowRequest` carries an ordered `stages` chain + a `currentStage` pointer +
an `approvals` log. An APPROVE advances the pointer (staying PENDING_REVIEW) until
the LAST stage finalizes to APPROVED; each stage's approver must hold that stage's
GRANULAR permission AND must not have acted before (separation of duties — every
stage decided by a different person). Empty `stages` = legacy single-stage (back-
compat). The staff chain `STAFF_REQUEST_CHAIN` (in `@sms/types`) is head
(`workflow.review.head`) → HR manager (`workflow.review.hr`) → principal
(`workflow.review.principal`); types `LEAVE` + `STAFF_REQUEST` auto-route through it.
A one-way `WorkflowHooksService` fan-out runs reactors IN-TX on a terminal state
(no engine→HR cycle). (2) **HR leave** (`leave_type`/`leave_balance`/`leave_request`):
any staff self-applies at `/leave`; the request rides the staged workflow, and the
finalized-hook (idempotent, PENDING-only) flips APPROVED + decrements the year's
balance, or REJECTED. (3) **Salary change approval + history** (`salary_change_request`):
maker-checker — request (`hr.salary.request`, step-up) then approve by a DIFFERENT
person (`hr.salary.approve`, step-up) applies the new salary to `employee.salaryEnc`;
each row IS the append-only history; old/new salaries encrypted at rest; `upsertEmployee`
no longer changes salary (create-only). (4) **Payroll** (`payroll_run`/`payslip`,
`hr.payroll.run`): a run snapshots active employees' decrypted salary into
field-encrypted payslips + aggregate totals; DRAFT→finalize. (5) **super_admin
self-serve onboarding** (`POST /operator/tenants` + `/operator/tenants/:id/admins`,
`platform.operate` + step-up, audited): creates a school + subscription + first
admin, or adds admins to an existing school. Because the least-privilege app role
has SELECT-only on the GLOBAL `school`/`role` tables, provisioning uses a PRIVILEGED
client (`DATABASE_MIGRATE_URL`→`DATABASE_RETENTION_URL`, like retention/dunning) —
503-disabled when unset. Verified: staged-chain + leave-hook + salary maker-checker +
payroll unit suites, the 6 new RLS cross-tenant cases (coverage gate green), web
typecheck + production build.
HR roadmap (15 items) is COMPLETE — the per-item build log is in
`docs/ENGINEERING-LOG.md` and git history; what a change is taken against is:
- **Money and pay are maker-checker throughout.** A salary change is
  request-then-approve by a DIFFERENT person (both step-up); `upsertEmployee`
  cannot touch salary at all (create-only); payroll FINALIZE has its own second
  signature (creator ≠ finalizer). Old and new salaries are field-encrypted.
  Pay components are requests (F11); nobody decides their OWN pay/promotion/exit (F70); upsertEmployee never moves title/grade/end/EXITED (F69).
- **Payslips are SNAPSHOTS** (`breakdownEnc`), never recomputed, so history
  never moves when a tax pack changes.
- **`hr.self` gates self-service** (`/hr/me*`, leave, appraisal acknowledge) —
  it used to overload `workflow.create`, which is every staff member.
- **Leave rides the staged workflow**; the finalized hook is idempotent and
  PENDING-only, and decrements the year's balance in-tx.
- **Staff NDPR erasure clears the self-service fields and RETAINS the statutory
  employment and payroll record** — the two obligations point opposite ways.
- Lifecycle, reviews, recruitment and analytics follow the standard module
  pattern (tenant tables + RLS file + cross-tenant case + audited mutations).
  `RecruitmentService.convert` maps the GLOBAL `user.email` unique violation to
  a 409, because the RLS-scoped pre-check only ever sees the same school.
Post-build consistency/security hardening: (a) `hr.salary.approve` granted to
principal + school_admin (not just hr_manager) so salary maker-checker actually has
a distinct second approver in single-HR schools; (b) `RecruitmentService.convert`
catches the GLOBAL `user.email` unique violation (P2002) → clean 409 instead of a
500 on a cross-school email collision (the RLS-scoped pre-check only sees same-school);
(c) a dedicated `hr.self` permission (seeded to all 8 staff roles) now gates HR
self-service (`/hr/me*`, leave self endpoints, appraisal acknowledge, `/leave` page
+ nav) instead of overloading `workflow.create`; (d) appraisal + disciplinary LIST
reads are now audit-logged (`hr.appraisal.read` / `hr.disciplinary.read`).
Auth is JWT-only — the dev `x-dev-principal` guard bypass has been removed; the
API verifies HS256 with `algorithms: ["HS256"]` pinned.

## Staff attendance: a SPAN, closed by a sweep, corrected by two people
It recorded ARRIVALS only and the biometric ingest dropped departure scans as
duplicates. Scans append to `staff_attendance_event` (rls/113, append-only); the
day row is a PROJECTION — first IN, last OUT. // GOTCHA: clock-OUT is NOT
windowed (a window catches a late ARRIVAL), and `minutesOnSite` is NULL not 0.
// **ABSENCE WAS NEVER RECORDED** — `summary()` counts rows that EXIST, so anyone
who never clocked in was neither. `StaffDayCloseService` acts on each school's own
19:00 (late, or evening activities become absences): unmarked -> ABSENT, approved
leave -> ON_LEAVE; `openSpans` apart; ONE `createMany` per school, counting what
was WRITTEN. // **EVERY READER COULD REWRITE THEIR OWN RECORD**:
`hr.attendance.read`/`.amend` split, self-marking REFUSED, past 7 days needs a
senior `.amend.review` holder. `/kiosk` shows the code alone — it needed
`hr.read`, so the corridor screen showed the register.

## A staff record is read PER PERSON, and must not grow with their service
`GET /hr/attendance/staff/:userId` + the card on `/hr/staff/[userId]`: months
COMPILED IN SQL and paged. A per-day read is O(length of SERVICE); on 250,440
rows the covering `INCLUDE (status, flagged, clocks)` took it 41.8ms -> 12.5ms
(Index Only Scan) while a plain composite did not pay for its write cost — for
PUPILS the same measurement said add NO index. // GOTCHA: `DROP INDEX; CREATE
INDEX CONCURRENTLY` in one `psql -c` is one transaction and CONCURRENTLY cannot
run in one — the pair rolls back and you then measure the index you think you
dropped.
