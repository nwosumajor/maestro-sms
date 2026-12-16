# CLAUDE.md — School Management System (SMS)

## What this is
A multi-tenant, enterprise School Management System serving up to ~50 schools
concurrently from one deployment. Each school (tenant) gets: an LMS for students,
monitoring dashboards for teachers, a parent monitoring dashboard, and a
BPMN-style approval engine. Security posture: least-privilege access control and
defense in depth throughout.

This file is durable project context — the CONTRACT a change is taken against.
Follow it on every task. If a request conflicts with it, flag the conflict before
proceeding.

**Where the rest lives.** This file holds the rules; the reasoning and the
evidence live beside it, and are worth opening rather than re-deriving:

| Document | What it answers |
|---|---|
| `docs/ENGINEERING-LOG.md` | **512 written-up fixes** — what was wrong, how it was measured, what was decided and why, and the `// GOTCHA` lines. Distilled into "Defect classes that keep recurring" below. **Grep it for a defect's shape before fixing one.** |
| `API.md` | Every route the API declares — GENERATED (`pnpm --filter @sms/api build:api-doc`), gated by `api-doc-is-current.spec.ts`. The same command feeds the staff page `/reference`, whose written per-module flows (`apps/web/lib/reference/guides-*.ts`) are gated by `module-reference-is-complete`. |
| `docs/RUNBOOK-INCIDENT-RESPONSE.md` | On-call: triage, per-symptom playbooks, rollback, the isolation/scope/permission probes. |
| `docs/RUNBOOK-BACKUP-RESTORE.md` | Backups, PITR and the verified restore drill. |
| `docs/ONBOARDING-MANUAL.html` | What the product PROMISES a school owner. Gated against the code by `what-the-help-page-promises.spec.ts`. |
| `DEAD_AND_WOUNDED_PLATFORM_SPEC.md` | The game platform's full spec — read it before any work on the game. |
| `docs/PRODUCTION_DEPLOYMENT.md`, `docs/SCHOOL_OWNER_PROPOSAL.md` | Deploying it; selling it. |

**The contract is split by topic.** This file is what ALWAYS applies. Module rules
live in `.claude/rules/*.md`, each loaded automatically when work touches the
paths in its `paths:` header. They are the same contract, not background reading:
**before changing a module, read its file** even if it did not load. A new rule
goes in the file for its module; only a rule that holds across modules goes here.
`claims-in-claude-md.spec.ts` reads this file AND every rules file, keeps this one
small, and fails on a rules file missing from the table below or a `paths:` glob
that matches no file (a rule that can never load).

| Rules file | Topic |
|---|---|
| `.claude/rules/academics.md` | Report cards, grades, CBT, timetable and analytics — loads for `apps/api/src/reportcards/**` … |
| `.claude/rules/attendance.md` | Attendance registers and promotion — loads for `apps/api/src/attendance/**` … |
| `.claude/rules/certificates-and-scan.md` | ID cards, scanning and certificates — loads for `apps/api/src/certificate/**` … |
| `.claude/rules/deploy-images.md` | Container images and registries — loads for `scripts/push-images.sh` … |
| `.claude/rules/games.md` | The Dead & Wounded game platform — loads for `apps/api/src/game/**` … |
| `.claude/rules/hardening-history.md` | Rules from the July and August 2026 review passes — loads for `apps/api/src/**` … |
| `.claude/rules/hr-and-payroll.md` | HR, payroll and staff attendance — loads for `apps/api/src/hr/**` … |
| `.claude/rules/integrity.md` | Assessment Integrity — loads for `apps/api/src/integrity/**` … |
| `.claude/rules/money.md` | Money, payments, billing and pricing — loads for `apps/api/src/fees/**` … |
| `.claude/rules/offline.md` | Offline work — loads for `apps/web/lib/offline/**` … |
| `.claude/rules/privacy.md` | Privacy, GDPR and archives — loads for `apps/api/src/privacy/**` … |
| `.claude/rules/region-and-time.md` | A school's region, timezone and calendar — loads for `packages/types/src/region.ts` … |
| `.claude/rules/scale-and-sweeps.md` | Scale, queries and background sweeps — loads for `apps/api/src/**` … |
| `.claude/rules/school-features.md` | Cross-cutting school features (notifications, cover, exams, meetings, search, MFA policy, backups) — loads for `apps/api/src/notifications/**` … |
| `.claude/rules/uploads-and-imports.md` | Uploads and bulk imports — loads for `apps/api/src/documents/**` … |
| `.claude/rules/web-ui.md` | Web UI correctness — loads for `apps/web/**` |

## Golden rules (non-negotiable)
1. EVERY tenant-scoped table has a non-null `school_id`. ONE named exception,
   `gateway_event`, because a verified webhook is RECORDED BEFORE its tenant is
   resolved from the event's own metadata; its RLS is written for that (INSERT
   with no GUC, tenant SELECT) and an unresolved row is invisible until
   resolution fills the column in. The rule is enforced, not merely stated:
   `rls.e2e-spec` fails on any OTHER nullable `schoolId`, and requires that one
   to still exist so the carve-out cannot go stale. A new nullable `schoolId` is
   not an exception to add — every RLS policy reads
   `schoolId = current_setting(...)`, and `NULL = anything` is NULL rather than
   TRUE, so such a row is invisible to every tenant: written, acknowledged and
   readable by nobody.
2. Tenant isolation is enforced at THREE layers: JWT claim → NestJS guard →
   Postgres Row-Level Security. Never rely on a single layer.
3. Never trust `school_id` from the request body or query params. It comes only
   from the verified JWT, set into the DB session, and enforced by RLS.
4. Least privilege everywhere: the app DB role cannot DROP/ALTER/TRUNCATE;
   migrations run under a separate privileged role. No wildcard permissions.
5. Minors' data (student records, AND behavioral/integrity telemetry) is
   sensitive. All reads/writes to student PII and all integrity events are
   audit-logged. Apply NDPR-aligned consent and retention rules.
6. No secrets in code or committed env files. Use env vars / secrets manager.
7. When unsure about a security or multi-tenancy decision, choose the more
   restrictive option and leave a `// SECURITY:` comment explaining why.
8. No automated punitive action against a student. Integrity tooling produces
   SIGNALS for human review only — never a verdict, score penalty, or record
   entry on its own.

## Stack
- Frontend (web): Next.js (App Router) + TypeScript, Server Components,
  TanStack Query, Tailwind + shadcn/ui.
- Design system: a small fixed set of design tokens (color, spacing, type,
  radius) drives all UI and enables per-tenant theming via theme swap, not
  per-school redesigns. AI tools (Google AI Studio / Stitch / v0) may be used to
  EXPLORE visual direction, but shipped UI is rebuilt in shadcn/ui + tokens.
  Generated one-off screens are never the foundation.
- Mobile (later): React Native (Expo), sharing types via a shared package.
- Auth: Auth.js (NextAuth) in the Next.js layer. It owns login + session and
  issues a signed JWT containing `userId`, `school_id`, `roles`, `permissions`.
- Backend API: NestJS + TypeScript. Stateless. VERIFIES the JWT on every
  request; never issues sessions itself.
- ORM: Prisma. RLS is enforced at the Postgres layer, NOT only via Prisma.
- DB: PostgreSQL with Row-Level Security. Redis for cache/rate-limit/queues.
- Storage: S3 / Cloudflare R2 for files (report cards, assignments). Never
  store files in Postgres.
- Async: BullMQ (Redis) for notifications, report generation, AND integrity
  detection jobs.
- Approval engine: BUILT as an internal Postgres state machine (deterministic
  transitions + an immutable WorkflowAuditLog), NOT Temporal/Camunda. See
  `apps/api/src/workflow`.
- DB content: flexible/unstructured data (LMS course/quiz/forum content) lives in
  Postgres JSONB, NOT MongoDB — one DB keeps the RLS tenant-isolation model intact.
- Infra: Docker + docker-compose for local orchestration (`infrastructure/`).
  Target cloud: ECS Fargate, Terraform, GitHub Actions OIDC, CloudFront + WAF,
  ALB, private subnets, NAT. Write container-ready code.

## Multi-tenancy model
- Shared schema + Postgres Row-Level Security (RLS). One `school_id` column on
  every tenant-scoped table. This scales smoothly past 50 tenants.
- App opens each request transaction with `SET LOCAL app.current_school_id` (and
  `app.current_user_id`) so RLS policies can read them via
  `current_setting('app.current_school_id')`.
- RLS policies: `USING (school_id = current_setting('app.current_school_id')::uuid)`
  on SELECT/UPDATE/DELETE, plus a matching `WITH CHECK` on INSERT/UPDATE.
- Global (non-tenant) tables are listed and GATED, not merely described:
  `rls.e2e-spec.ts` fails if any table has row security off and is not on its
  documented list. Exactly seven qualify — `_prisma_migrations`, `school`, `role`,
  `permission`, `role_permission`, and the deliberate cross-tenant Ultimate arena
  pair (`ultimate_competition`, `ultimate_participant`).
  // GOTCHA: "global" is NOT the same as "unprotected", and calling them
  RLS-EXEMPT undersold the posture. `plan_price`, `module_addon_price`,
  `platform_fee_config`, `promo_code`, `agent` and `school_group` have no
  `schoolId` AND have RLS ENABLED with restrictive policies — app-role SELECT-only or deny-all, writes
  through the privileged client. Only the seven above have no row security at
  all, and a new one cannot be added quietly.

## RBAC model (custom, data-driven)
- Roles live in DB tables (`Role`/`Permission`/`RolePermission`/`UserRole`),
  seeded in `packages/db/prisma/seed.ts`: super_admin (cross-tenant), board
  (read-only oversight + workflow veto), principal, school_admin, teacher,
  student, parent, accountant, hr_clerk, hr_manager (owns leave/salary/payroll +
  stage-2 approver), head_teacher / head_admin (stage-1 approvers for the staff-
  request chain), warden (their own hostel), driver (read-only own vehicle),
  head_warden (EVERY hostel), head_driver (whole fleet), librarian (library
  module), junior_admin (day-to-day operational tier under school_admin: records/
  attendance/timetable/documents + fee RECORDING + admissions review, but NO
  approval powers — no rbac.manage / fee.approve / workflow.review; split by risk
  of escalation like platform manager_admin), finance: bursar (accountant +
  fee.approve), cashier (records only, always held for approval), auditor (reads
  finance + audit, mutates nothing) — scopes `FINANCE_READ_ROLES`/`_OFFICE_ROLES`
  — and the PLATFORM roles super_admin + manager_admin (duties LENT, see below). TWENTY-TWO roles in all: 20 school-scoped plus those two. `ROLE_PERMISSIONS` in `@sms/types` is the single source and the seed
  reads it; `claims-in-claude-md.spec.ts` fails if this paragraph and that map
  stop agreeing, because a count typed into prose rots the moment a role is added
  — this one said "18 school roles" and had never heard of manager_admin.
  Adding a role/permission is a seed change, not new code.
- Admin-tier governance guards (AdminService): nobody may remove their OWN
  school_admin/principal role, and the LAST managing role in a school can't be
  removed (only the operator can vacate it). Any grant that TOUCHES the
  junior-admin tier (appointing a junior_admin, or stacking further roles onto
  one) is maker-checker: it raises an ADMIN_APPOINTMENT workflow request
  (systemOnly type) that a DIFFERENT workflow.review holder approves; the grant
  lands in-tx via the finalized hook, audited to the initiator.
- Permissions are fine-grained strings (e.g. `student.read`, `grade.write`,
  `workflow.review`, `integrity.report.read`) in `packages/types/src/permissions`.
- Authorization is checked in NestJS via `@RequirePermission('grade.write')` +
  the global PermissionGuard, AND backstopped by RLS at the DB.
- Relationship scoping beyond role IS IMPLEMENTED (LmsService is the reference):
  teacher→their classes, student→enrolled, parent→their children. Coarse
  permission gates the endpoint; membership joins narrow the rows; RLS backstops.
- **A SUBJECT IS OWNED BY ITS TEACHER; THE ROOM IS NOT.** `teachesClass` is the
  UNION (supervise ∪ teach-a-subject) and answers "may I see this class" —
  **`teachesSubjectInClass` is the narrow one** and decides who may plan,
  publish, schedule or grade a subject. Untagged is the deliberate hole: a form
  tutor addresses the whole room. The READING half mirrors it — a pupil sees
  only the subjects they OFFER, failing OPEN where a school has no approved
  selections, and every screen SAYS when it failed open, because "you take them
  all" and "nobody has approved your choices" looked identical.
  // GOTCHA: **COUNT THE DOORS — there were SIX and two were guarded**, on
  // WRITE (create/update/clone/copy-to-arms for content, create/update for a
  // live class) and two more on READ (`join`, `playRecording`, which took an id
  // and asked only about CLASS enrolment, so hiding a lesson left the link
  // working). `a-subject-rule-written-once` asks about SPELLING and passed over
  // a door in the very file it vouches for; `every-door-that-tags-a-subject`
  // COMPUTES the writer set from source. `mayUseSubject` is the predicate,
  // `assertMayUseSubject` the throwing form, `assertOffersSubject` the by-id
  // refusal (404) — one rule, three shapes, because the per-arm copy must SKIP
  // with a reason rather than abort halfway.
  // GOTCHA: **the server half was INERT for as long as it existed** — the
  // scheduling form never sent a `subjectId`, so every live class was untagged
  // and reached the whole class whatever the rule said.
  // `a-field-no-screen-can-fill-in` cannot catch this (the name is on dozens of
  // screens); only DRIVING the form does. The picker offers the caller's OWN
  // subjects — an option the server refuses is a form that fails on Save rather
  // than a control that is absent.
  // GOTCHA: a spec here PASSED throughout while its double answered a query
  // selecting `classId` with rows shaped `{ subjectId }`, so `classIdsTaughtBy`
  // collected `[undefined]`: false in the test, true in production.
- **Inside a school, duties move BOTH ways.** Bottom-up (existing): a junior_admin
  REQUESTS a permission, a DIFFERENT senior approves, it auto-expires — 49 of the 54
  permissions school_admin holds and junior_admin lacks are reachable this way.
  Top-down (new): `SecurityService.delegateElevation` lets a senior HAND OVER a duty
  they already hold, unasked, for cover — `POST /security/elevation/delegate`
  (`security.elevation.approve`), `privilege_grant.delegated = true`, ACTIVE at once,
  revocable via the existing revoke, audited. Reuses privilege_grant, so it inherits
  that table's RLS and the guard's `hasActiveGrant`. **The check that makes top-down
  safe: the granter must ALREADY HOLD the permission** — a handover moves authority
  sideways, never manufactures it. `isElevatable` still applies, so the maker-checker
  authorities (`fee.approve`, `hr.salary.approve`, `rbac.manage`,
  `security.elevation.approve`, `billing.manage`) can be lent by nobody, to nobody,
  for any duration: lending the approving half of a two-person rule removes the
  control rather than sharing the work. `HandoverPanel` on /admin/security offers
  only the caller's OWN permissions, and names the unlendable ones rather than
  hiding them.
- **Platform duties are LENT, not held.** `manager_admin`'s standing role is the bare
  floor (`platform.tenants.read` + `notification.read`). Every real duty —
  provisioning, onboarding triage, audit reads, account lookup/unlock, grace,
  feedback, plus a higher tier (`platform.tenants.status`,
  `platform.subscription.manage`) — is LENT by the owner for a bounded window via
  `platform_delegation` (migration `20261115000000`, rls/99, owner-only behind
  `platform.staff.manage` + step-up, never self-granted, ≤90 days, audited at grant,
  USE and revoke). The guard reads the table on a permission MISS, so a hand-back
  applies on the manager's very next request rather than when their session ends.
  THREE tiers, and the distinction is the point: `PLATFORM_STAFF_BASELINE_PERMISSIONS`
  (standing) ⊂ `DELEGABLE_PLATFORM_PERMISSIONS` (may be a role permission) ⊂
  `LENDABLE_PLATFORM_PERMISSIONS` (may be lent briefly). Impersonation,
  platform.operate, plan credentials, pricing, student records and hiring platform
  staff are in NONE of them — lending one for a week is giving it away. Deliberately
  NOT the JIT-elevation path, which is bottom-up and closed to every platform.*
  permission. // GOTCHA: narrowing the role only takes effect when the SEED RE-RUNS
  (it reconciles role→permissions with a deleteMany), and the seed needs the
  PRIVILEGED URL — the app role is SELECT-only on `school`.
- **`super_admin` holds NO standing role scope over a tenant's data.** Each service
  keeps its own "sees everything" set (`SCHOOL_WIDE_ROLES` / `ROSTER_WIDE` /
  `STAFF_WIDE`); 26 of them listed `super_admin`, each copied from the last. It was
  defence in depth rather than a live hole — a platform user's JWT carries the
  PLATFORM org's school_id, so RLS confines them to an org with no pupils, and
  impersonation mints the TARGET user's roles, never super_admin — but it became
  real the moment anyone granted super_admin inside a school. All 31 occurrences are
  gone and `test/security/no-standing-superadmin.spec.ts` fails the build if one
  returns, naming the file and constant. The supported route to tenant data is
  impersonation: step-up gated, time limited, audited against the operator by name.
  Attendance goes further — `REGISTER_COVER_ROLES` (who may TAKE a register) is
  `school_admin` only, since the register records who physically looked at the room.

## Project structure
- Monorepo (Turborepo + pnpm workspaces).
  - `apps/web` — Next.js + Auth.js
  - `apps/api` — NestJS; modules: `foundation` (auth/RBAC/audit/consent/tenant-db
    runner), `integrity`, `lms`, `gradebook`, `workflow`
  - `packages/types` — shared TS types / DTOs / permission constants. NOTE:
    `apps/api` imports these via the package BARREL (`@sms/types`), not subpaths.
  - `packages/db` — Prisma multi-file schema (`prisma/schema/`), tracked
    migrations (`prisma/migrations/`), and RLS SQL applied SEPARATELY
    (`prisma/rls/*.sql`, ordered) — NOT inside Prisma migrations.
  - `packages/tokens` — design tokens
  - `infrastructure/` — docker-compose, nginx, Postgres init
- DTOs and permission string constants live in `packages/types` as the single
  source of truth across web, api, and (later) mobile.

## Build status
BUILT & verified (RLS-isolated, relationship-scoped, audited, tested, CI-gated):
foundation auth/RBAC/audit/consent, Assessment Integrity (incl. the NDPR
retention/purge job), LMS core (classes / enrollment / teaching / guardians),
Gradebook (manual grading), SIS Contact/Medical (student profile / emergency
contacts / medical record — medical reads AND writes audited), Attendance
(per-class daily register, teacher-of-class scoped, parent/student read),
Notifications (in-app inbox + async BullMQ multi-channel delivery via a pluggable
channel provider; self-scoped reads, relationship-scoped staff send; Attendance
ABSENT/LATE auto-notifies guardians), Fees/Billing (fee catalog + invoices +
payments; integer minor-unit money; DRAFT→ISSUED→PARTIALLY_PAID→PAID lifecycle;
parent→children / student→self / finance-staff→all scoping; issue + full-payment
notify guardians; no hard-delete of financial records), Document Vault (report
cards / receipts / certificates — METADATA in Postgres, bytes in S3/R2 via
presigned upload/download URLs from a pluggable StorageProvider; student /
guardian / teacher / staff scoping; downloads audited; guardians notified on
shareable docs), Timetabling (periods / rooms / weekly lesson grid with
teacher/room/class double-booking conflict detection -> 409; teacher→own /
student→enrolled / parent→children / staff→all scoping; PLUS CSP auto-generation:
a pure backtracking solver (`auto-timetable.ts` — MRV + step budget + greedy
fallback, exhaustively unit-tested) over per-offering `lessonsPerWeek` quotas,
`teacher_unavailability` slots (rls/77), and per-offering `preferredRoomId` hard
room constraints; preflight over-allocation diagnostics + per-lesson unplaced
reasons surface as operator evidence; POST /timetable/generate + availability
GET/PUT on the /timetable console), the Approval Workflow Engine, the Docker/Compose orchestration, and a
role-filtered web UI (login + AppShell nav gated by permissions; pages for
Notifications, Students/SIS profile, Classes, Timetable, Attendance incl.
take-register, Fees incl. record-payment, Documents incl. signed download,
Assessments, Approvals — server components via `apiGet`, client islands hit the
BFF). Staff admin/create UIs are built too: an `/admin` overview dashboard
(stats + quick actions, gated by `fee.manage`) plus per-module create/edit forms
— fee items & invoices (+issue/cancel/record-payment), SIS profile/contacts/
medical editing, timetable periods/rooms/conflict-checked lessons, document
upload, announcement send, and class create/assign-teacher/enroll/link-guardian.
A staff-gated `GET /users` and relationship-scoped `GET /students` back the
pickers. Security/access governance is BUILT: a scoped, filterable **audit-log
viewer** (`security.audit.read`) and **Just-In-Time privilege elevation** —
request → approve by a DIFFERENT person (separation of duties) → auto-expire, or
break-glass (self-activated, flagged); the global PermissionGuard consults active
`PrivilegeGrant` rows on a permission MISS and audit-logs the elevated use, so
elevation is additive to the JWT and never long-lived. **SECURITY: elevation
(incl. break-glass) can NEVER grant a platform/cross-tenant or maker-checker
permission** — `NON_ELEVATABLE_PERMISSIONS` / `isElevatable` in `@sms/types`
(platform.operate, billing.manage, billing.dunning.run, rbac.manage,
security.elevation.approve, fee.approve, hr.salary.approve, parent.import.approve, game.ultimate.admin, + every super_admin-only permission, computed)
is enforced BOTH at request time (`SecurityService.requestElevation`) and at use
time (`PermissionGuard.hasActiveGrant`), so a teacher can't self-escalate to
super_admin. `/admin/audit` + `/admin/security` UIs. Auth hardening is BUILT: **TOTP MFA** (hand-rolled
RFC-6238 via node crypto — enroll/verify/disable + login challenge; `/account`
setup UI + optional 2FA field on login), **account lockout** — ONE policy (`auth/lockout.ts`) at
EVERY credential check (password, 2FA, step-up, change-password): each 3rd
failure locks 15/30/60 min, the 10th until a password reset or operator unlock,
24h quiet resets; super_admin always 15 min (F6). Counters committed on refusal, a **30-day forced password reset** (super_admin
exempt; `passwordChangedAt=null` ⇒ change forced at next login), a **rate-limited
login** (`RateLimitGuard` 10/min per IP on POST /auth/login — the in-process
backstop to the edge WAF), and
**step-up re-auth** (`POST /security/stepup` mints a 5-min token; `@RequireStepUp`
+ guard enforce it — applied to medical edits and MFA-disable; BFF forwards the
`x-stepup` header). **Maker-checker on money** (large payments at or above the SCHOOL's own
threshold and ALL
refunds post as PENDING_APPROVAL and don't move the balance until a DIFFERENT
staff member with `fee.approve` approves; separation of duties enforced),
**field-level PII encryption** (medical fields AES-256-GCM with a per-tenant HKDF
key from `DATA_ENCRYPTION_KEY` — ciphertext at rest, decrypted only for
authorized readers), and an **access-recertification report** + anomaly signals
(`/admin/recertification`) are BUILT. Cross-cutting BUILT so far: **role-scoped
analytics** (`/analytics` — attendance %, fee collection, ops counts; school-wide
for staff, family-scoped for parents/students; the grade-band AND fees stats are
single Postgres aggregates via `$queryRaw` — FILTER band counts + numeric-exact
AVG, CTE SUMs over billable invoices/POSTED payments cast `::float8` (int4 can
overflow a lifetime kobo total; int8 → BigInt breaks JSON) — proven by a
real-DB e2e in `test/analytics/`) and **NDPR data-subject rights**
(`privacy.*`: scoped + audited data export bundle, and a governed right-to-erasure
request → controller review at `/admin/privacy`). **Two-way messaging**
(participant-scoped threads; non-staff may only message staff/teachers; new
messages notify via Notifications), a **calendar** (`school_event`, ALL vs STAFF
audience), and **report-card PDFs** (pdfkit, from grades + attendance, streamed
through the binary-aware BFF; `generate()` ALSO persists the PDF into the
Document Vault (type REPORT_CARD, best-effort — a vault failure never blocks the
caller's download) so the student/guardians get an independently retrievable
copy under the vault's own scoping no matter who generated it, and the guardian
notification rides DocumentsService's upload-confirmed notify path — the alert
is never sent before real bytes exist; ReportCardModule depends on
DocumentsModule, not NotificationModule. **Per-term REMARKS** print on the card:
`report_card_remark` (one row per student+term, upserted, rls/83) carries the
CLASS-TEACHER remark — writable by staff-wide OR a teacher/supervisor of a class
the student is enrolled in — and the HEAD remark — staff-wide only; reads use
report-card scope, `generate(...,termId)` folds them into a Remarks section, and
`RemarksEditor` on the student page drives both) are BUILT.
**Idle sessions are BUILT** (`apps/web/components/shell/SessionIdleGuard.tsx`,
`lib/auth.ts`): the session JWT lives 11 min and ROLLS (updateAge 60s; the
guard pings /api/auth/session every 4 active minutes); 9 min idle → blocking
60s-countdown dialog ("Continue session" extends — activity alone deliberately
does NOT dismiss it); 10 min → sign-out to `/login?next=<page+query>`, and the
middleware's unauth redirect carries the same `next` (relative-path-validated
both sides), so re-auth resumes exactly where the user was.

#14 (cross-cutting) is DONE. By-role (#15) so far: **HR module**
(`/hr` — staff employment records with field-encrypted salaries; the `hr_clerk`
role's home; `hr.read`/`hr.write`. BOTH reads audited — incl. the list view, which
decrypts every salary — and an upsert records a `created` boolean in the
audit metadata WITHOUT ever writing the plaintext salary. Covered by an
`hr.service.spec` unit suite + the `employee` RLS cross-tenant case),
**tenant-scoped RBAC management** (`/admin/roles` — assign/remove a
user's roles; role→permission defs stay platform-level), and **bulk student
import** (`/admin/import` — CSV→accounts, idempotent on email) are BUILT
(`rbac.manage` + reuses `class.write`). Student/parent self-service is already
covered by the scoped analytics/fees/attendance/documents/messages/notifications
pages.
By-role (#15) is now DONE: **finance reports** (`/fees/reports` — receivables
aging + collection, billing-wide only), the **super_admin operator console**
(`/operator` — cross-tenant registry via per-school GUC; **audited, step-up-gated
impersonation** minting a scoped HS256 token), and the **public admissions portal**
(`/apply` → `@Public` intake quarantined from student data; staff review at
`/admin/admissions`) are all built. The full suggested-functionality program
(security spine + cross-cutting + by-role) is IMPLEMENTED and verified.
## Defect classes that keep recurring
Distilled from **512 written-up fixes in `docs/ENGINEERING-LOG.md`** — the case
law behind every rule below, with the measurement, the alternatives rejected and
the `// GOTCHA` lines. **Grep the log for a defect's SHAPE before fixing it**:
most defects here are the second or third instance of a class already recorded.
These are the rules; the log is why each one exists.

### The two that account for most of them
1. **SIBLING ASYMMETRY — the careful half is written first and the other is
   left.** Somebody reasons a rule out, writes it down in a comment, fixes the
   file in front of them, and does not sweep. Found dozens of times: a payroll
   bank export that asked the currency beside a statutory CSV that did not; a
   cohost checked three ways and the host not at all; `/help` corrected for the
   lockout while the manual kept the old sentence; five spellings of one staff
   set, four right. **When you fix one, sweep its siblings IN THE SAME COMMIT,
   and prefer one shared definition to a sixth correct copy.** A control written
   six times is right five times.
2. **A GUARD ON ONE DOOR IS NOT A GUARD.** Two write paths, one checked. A
   boundary schema and a service that both validate, and only one was tightened.
   A rule enforced in the module it was written in is not enforced. Drive EVERY
   door by direct id rather than reading the call graph — that is what found two
   open marking routes after a fix claimed to cover "all three".
   **COUNT THE DOORS.** Class capacity had SEVEN writers, enforced at four —
   `/classes/:id/enrollments` refused a full class while `/admin/import/students`
   and admissions filled it in silence. One `assertClassCapacity`, and a gate
   COMPUTING the writer set from source. // GOTCHA: **a pre-check in an EARLIER
   transaction is a snapshot, not a reservation** — re-assert inside the WRITE.

### Truth-telling
- **A count or claim typed into prose ROTS.** Role counts, RLS-file counts,
  README TODOs, an exemption's reason, `API.md`'s own headline. The durable fix
  is a **documentation gate that reads the constant**, not a fresher number:
  `claims-in-claude-md`, `pricing-consistency`, `runbook-freshness`,
  `what-the-help-page-promises`, `api-doc-is-current`.
- **A comment asserting agreement is not agreement.** Two files each carried
  "same rule as the report card" while disagreeing with it and each other — and
  `ClassAttendanceBoard` warned that `/classes/<id>` is not a route while three
  other files linked to it.
- **A CATEGORY NOBODY EMITS IS A FILTER THAT ANSWERS NOTHING, AND A SWITCH THAT
  GOVERNS NOTHING.** `NotificationInput.type` was `NotificationTypeValue |
  string`, so the union gated nothing and four hand-kept lists grew beside it.
  FIVE strings named notifications that do not exist. Measured: 67% of a
  parent's 3,320 notifications were unreachable through any menu option, and
  four of eight mute checkboxes did nothing. **A control that appears to work
  and does not is worse than one that is missing**, because the reader stops
  looking for the real switch. The fix is the type system, not a fresher list:
  the union is enforced at every emitter and `NOTIFICATION_TYPE_LABELS` is a
  `Record<union, string>`, so an unreachable category is a compile error. Gate:
  `every-notification-type-can-be-found`. // GOTCHA: a gate asking "is this type
  emitted?" must scan only NOTIFICATION call sites — the first version searched
  all source and passed a mutation, because the same string was a WORKFLOW type
  in the same file. That confusion IS the defect.
- **A COUNTER MUST COUNT WHAT WAS DELIVERED, NOT WHAT WAS ITERATED.** The fee
  reminder counted per INVOICE whether or not a guardian existed: 30 invoices,
  no guardian links, "30 reminded", nobody told. Count recipients.
- **REPORT WHAT YOU DID NOT DO.** Silent partial success is the commonest shape
  here: a sweep marking every overdue boarder handled including those it told
  nobody about; `notified: 2500` of 5,000. Count what was WRITTEN.
- **A refusal must not assert something untrue, and should name the way out.**
  "Not in this school" said of a classmate; "ask an administrator to reactivate
  it" where no such button exists. **404-not-403** so a refusal never confirms
  what it hides — and the inverse: it must not DENY what the product has already
  shown on screen.

### Money
- **Never sum across currencies**; return a currency with every total. A `_sum`
  cannot express a REFUND's sign. **"Paid" is the sum of an invoice's ALLOCATIONS** (stage 5): `netPaidMinor`/`netPaidByInvoice`/`netPaidByInvoiceSql`; money RECEIVED (collections, journal) stays on payments.
- **Scale by the CURRENCY, never by 100** (`formatMoney` / `minorFrom`); 11 of
  29 catalogued currencies are zero-decimal. Gate:
  `money-is-not-divided-by-a-hundred`.
- **A SHARED HELPER CALLED WITH ITS DEFAULT IS STILL A PLATFORM-CURRENCY SITE.**
  `money(amountMinor, currency = PLATFORM_REGION.currency)` — so `money(x)` is
  the bug written with the *correct* helper, the spelling that survived after
  every hand-rolled `₦${…}` was swept. `school-currency` scans `app/(app)` PAGES
  as well as `components/` (it did neither for server pages, where two live
  defects sat beside fixed siblings) and flags a bare `money(x)` unless shadowed
  by `useFormat()`. **A DTO that reports money must say what currency it is in.**
- **A gateway is ALWAYS told the currency**, and settlement REFUSES a mismatch
  before posting. One posting path (`InvoiceSettlementService`), so one guard.
- **A naira constant is not a rule for every school**, and the two fail-safes
  point OPPOSITE ways: an unset **control** tightens (every payment reviewed), an
  unset **charge** goes to zero (a charge that guesses bills a family).
- **There is no FX rate in this platform.** Refuse and say so; never convert. **Money CONTROLS** (settlement account, threshold raises) change by two fee approvers: `MONEY_CONTROL_CHANGE`.

### Time
- **"Today" is the SCHOOL's calendar day** (`schoolToday(tz)`), not the server's
  UTC day — registers, term locks, clock-ins, overdue states, expiry stages.
  Fifteen surfaces have been corrected for this.
- **A `@db.Date` is a DAY, not an instant** — midnight UTC, so a zone west of UTC
  shows the PREVIOUS day (`isCalendarDate`).
- **Validate a date by ROUND TRIP** (`isoDay`): JS ROLLS rather than refusing, so
  `2026-04-31` parses cleanly as 1 May — a shape check is not enough.

### Lists, queues and scale
- **A DIARY IS THE MIRROR OF A REGISTER, AND AN ASCENDING CAP EATS THE FUTURE.**
  A register is read oldest-first; a diary is read for what is NEXT. Meetings had
  `mySlots`/`myBookings` on `startsAt ASC` capped with NO date filter: a
  school-wide reader got 200 rows spanning **a single day three years earlier**
  and zero upcoming. Order so the cap keeps what the screen is FOR.
  // GOTCHA: `listOpenSlots` one method away filtered `startsAt >= now`, with a
  comment about this exact failure, and was never swept to the other two.
- **A capped list is worse when it is the only route to something else.** The
  billing history was the 50 most recent with no page, and a payment's id
  appears NOWHERE else, so its receipt went too. Ask what a dropped row was the
  key to.
- **"Live work is bounded" is an assumption, not a fact.** The approvals queue
  read the newest 500 PENDING rows and narrowed in memory — but live work is
  bounded by what the school never got round to DECIDING, and that grows: at
  three years, 666 pending, a reported total of 500, the 166 OLDEST unreachable
  at any page. Scan oldest-first on the one shared predicate; report a floor as
  a floor.
- **AN OVERDUE ROW IS AN OLD ROW**, so a newest-first cap discards what the
  screen is alarming about: 300 recent loans under a strip counting 1,316
  overdue, 14 reachable at ANY url. When a page shows a COUNT, the list beside it
  must produce those rows — as a FILTER, oldest-first.
- **WHEN A LIST IS CAPPED, ASK WHETHER THE CONTROL THE READER USES REACHES PAST
  IT.** The library searched in the browser over 200 of 1,800 titles; `/exams`
  filtered 200 of 540 locally. **Each time the server could already answer and
  the screen never asked** — `/exams` had accepted `q`, `hall`, `from`, `to` and
  `scheduleId` all along. A count is half the fix; the filter running in SQL is
  the other.
- **A PICKER IS THE ONLY ROUTE TO THE THING IT NAMES.** `/discipline/file-targets`
  returned the first 500 by name, no search, no count: on a 1,200-pupil roll
  that was A to K, so **690 pupils could not be named in a complaint at all**.
  Search inside the SCOPED set and return a total.
- **A TOTAL MUST COUNT ONLY WHAT THE CALLER MAY READ.** A capped list's count
  and search inherit the list's own scoping: the notice board is
  audience-filtered, so `count` and `q` carry the same filter — 501 for the
  principal, 400 for the parent. **Widening the REACH must never widen the
  RULE.**
- **A JUMP-TO BOX IS STILL A CAP.** The omnibox showed six per category with no
  count, so *not on the roll* and *one of the 144 I did not show* read alike.
  Return `shown`/`total`, order by a TOTAL order, and count only when the
  `PER_CATEGORY + 1`-th row proves more.
- **AND THE FILTER A TOTAL IS COMPUTED OVER CAN ITSELF BE TRUNCATED.** The
  operator revenue screen aggregated in SQL over the whole filter — while that
  filter was the first 500 name-matching schools: at 800 it reported NGN
  262,500,000 of 420,000,000.
- **A FIGURE COMPUTED FROM A CAPPED PAGE IS WORSE THAN A SHORT LIST.** The
  scholarship panel derived headlines from its fetched `take: 500` array:
  leadership saw **500 / 405 / 29** against a true **1,200 / 980 / 60**. A short
  list looks like a list; a wrong number looks like a fact.
- **A PREDICATE MATERIALISED AS IDS IS SENT TWICE.** "Every customer school"
  spelled out as a 5,000-element `ARRAY[…]` is a 195 KB statement at 2x the cost
  of the subquery, and the PLANNING half grows with the fleet (`operator-fleet`).
- **A CAP WITH NO COUNT IS THE COMMONEST DEFECT IN THIS REPO** — a scan of every
  `findMany` with a literal `take` and no `skip` found **65**. When you cap,
  return the TOTAL; a newest-first cap eats the record.
- **A MAKER-CHECKER QUEUE IS MONEY IN LIMBO, WORKED OLDEST-FIRST.**
  `listPendingPayments` was `createdAt DESC, take: 200` with no count, and a
  payment there has NOT moved the balance: at a 901 backlog **78% of the money
  awaiting a second signature was invisible**. Nor is it small by default — the
  threshold resolver returns 0 off the platform's currency.
- **A register is not a queue.** A capped newest-first list DROPS the oldest —
  the row a review queue exists to surface. Page and count **in SQL**; filtering
  in memory only sees rows that survived the cap. Never narrow a count by the
  filter.
- **A ROW THAT CAN CONTRIBUTE NOTHING MUST NOT OCCUPY A SLOT.** With no lower
  bound on recurring events, 600 dead series filled a 500 cap and each expanded
  to zero: **a blank calendar**. Filter on what makes a row USEFUL
  (`recurrenceUntil >= from`), and fetch one PAST the cap to detect truncation.
- **No silent truncation.** An export is complete or says it is short, and every
  row must be IDENTIFIABLE — the NDPR bundle returned 36 payslips as
  `{gross, net}` with no period, date or run: complete, and unreadable.
- **Measure as the APP ROLE, on a GENERIC plan, on volume, realistically, with
  the fixture's indexes DIFFED against the migrations** (`sms_perf` had drifted).
  Under RLS a non-leakproof predicate (`enum_eq`, `COALESCE`) is NEVER an index
  condition: only a partial index whose predicate the query states as a LITERAL
  helps, and Prisma states none — raw SQL, pinned to the migration by a test.
- **O(lifetime), not O(size)** is the shape that degrades invisibly — it tracks
  how long a school, or a PUPIL, has been here. `/grades/mine` returned every
  mark ever, unpaged: 2,430 rows / 831 KB for a parent of three, to see this
  week's work. Bound it to the period the SCREEN claims; keep the rest reachable.
- **ALUMNI ONLY EVER GROW**: a newest-first cap loses the OLDEST cohort, which
  is backwards for the one list whose value is its age.
- **Offset paging needs a TOTAL order.** `gradedAt` alone is not one: 239
  distinct rows of 270 across six pages. Add `id`. The test passed until the
  double SHUFFLED before sorting — `Array.sort` is stable in V8, Postgres is
  not. And **an index nothing selects is write amplification** — one added here
  by reasoning was chosen NEVER, because **an ordering column behind a
  NON-EQUALITY predicate is unreachable for ORDER BY** (`status IN (a,b)`
  cannot be walked in `lastRemindedAt` order). Put the predicate in a PARTIAL
  index and the ordering columns come to the front: 26.9ms Seq Scan + heapsort
  -> 2.5ms Index Scan, the sort GONE. Prove an index dead by DROPPING THE OTHER
  inside a transaction that ROLLS BACK — with both present the planner's choice
  says nothing about the loser.
- **THE ROW IS THE ROUTE.** The CBT console returned the 100 newest of 1,350
  exams — and an exam row is the only route to its RESULTS, PAPER, ANSWER KEY
  and grade RECORDING, so a cap strands four surfaces, not one.
- **Count in the database**; never `findMany().length`. Never a query per row —
  `.map(r => this.toDto(tx, r))` is a query multiplier, and so is a name lookup
  in a loop (open duels was N+1 twice: 200 round trips for 100 lobbies).
- **A TENANT-LEADING INDEX SERVES EVERY READ AND NO FOREIGN-KEY CHECK.**
  `(schoolId, studentId)` is right for every scoped read, and an FK check gets a
  bare `studentId` with no tenant to lead with, so it seq-scans — 73 of the 79
  FKs into `user`. Harmless until somebody purges a tenant: index the
  referencing columns, delete, drop them again.

### Authorization and tenancy
- **A permission has TWO halves**: the route gate says whether you may read at
  all, the service's wide-role set says whose. They drift — a grant whose row
  scope refuses it is dead, and renders as an empty screen rather than a 403.
- **`super_admin` holds no standing role scope over a tenant's data.** The
  supported route to it is impersonation: step-up gated, time limited, audited.
- **Work and approvals go only to somebody STILL HERE** (`assertStillHere`/`holdersOf`) — addressing a leaver is addressing nobody.
- **A stage-holder must open its own door**, and an approver must SEE what the
  decision turns on. Both have their own gates.
- **A chain resolved at SUBMIT goes stale when somebody LEAVES.** Admissions
  drops an unstaffable stage at submit and refuses an approval that would strand
  the rest — both look FORWARD, and neither reaches the approver who exits while
  the item waits. Measured: 252 of 5,000 schools' applications sat at a stage
  with no ACTIVE holder, undecidable in BOTH directions. There is no reassign,
  so SAY it — on the row, in a count no filter can hide, and in the refusal.
- **Never trust an id from the body.** Check the KIND (a pupil made a subject
  teacher, a guardian attached to staff), not merely that it exists. "MAY I reach
  this pupil" is not "IS this a pupil of ours", and for a school-wide caller the
  first returns without touching the database: the Vault stored a report card
  against ANOTHER SCHOOL's pupil on a 201. Check with the shared scope
  (`EVER_ENROLLED_STUDENT`, `NOT_A_STUDENT`) — ever-enrolled, since a school owes
  a leaver their records. **Order the checks so the refusals cannot differ.** An
  id naming nothing is a **400 (P2003 in `MalformedIdFilter`)**, not a 500.
- **Read-then-write at READ COMMITTED is not a guard.** Prefer a UNIQUE INDEX
  where the rule is expressible, an advisory lock where it is not — and the guard
  and the race must answer with the SAME status.

### Completeness of a change
- **A control the product imposes must have a way to FINISH it** — and a way OUT.
  A maker-checker raised on a tier whose decide route was module-gated; a
  recurring charge with no cancel; a model with a create and no update (**64**,
  one holding an answer key); an open duel only a TEACHER could close, which its
  own host could not even see.
- **A ROUTE GATE MUST BE DEFAULT-DENY, NOT A LIST OF WHAT TO PROTECT.**
  `middleware.ts` held a hand-kept `PROTECTED_PREFIXES` and the app outgrew it:
  eight sections answered **200 with no session**. That gate is THREE controls —
  the /login redirect, the 30-day forced reset and the MFA mandate — so a user
  with an expired password could open the exam hall and a child's report cards.
  No data escaped (the page streams its shell, then throws on `session!.user`) —
  a gap, not a leak. Inverted to a PUBLIC allowlist in `lib/public-routes.ts`;
  gate `every-signed-in-page-needs-a-session` walks the router. // GOTCHA: Next
  serves `app/icon.png` through the same matcher, so default-deny must exempt
  ASSETS. // GOTCHA: the rule lives in its OWN module so the test drives the REAL
  function — the first draft reimplemented it and disagreed about `/icon.png`.
- **A LINK TO A PAGE THAT IS NOT THERE** — the inverse of the rule below.
  `/attendance`'s "take →" pointed at `/classes/<id>`, not a route. Gate
  `a-link-to-a-page-that-is-not-there` matches every literal href against the
  declared routes; it found a fourth on its first run.
- **A PICKER MUST REMEMBER WHAT WAS PICKED.** The choice was re-derived from
  `[...seed, ...results]`; choosing clears the query, which clears `results`, so
  anybody found by SEARCH vanished on being chosen. Hold it in state.
- **SCROLL IS PART OF THE CONTROL, BOTH WAYS.** Next scrolls to the top on every
  push, hiding the history the attendance pupil-picker asked for
  (`{ scroll: false }`) — and its MIRROR: /attendance's Take-register button
  links to the URL you are ALREADY on, so it navigated nowhere, made zero
  requests and left the form 1,094px below the fold. Reveal the section yourself.
- **A ROUTE NO SCREEN CALLS IS A DOOR MISSING FROM THE OUTSIDE.** `GET
  /members/scan/today` was reached from nowhere — one level out from the gate
  that catches a service method no CONTROLLER reaches.
- **A SUMMARY MUST NOT NARROW WITH THE FILTER BELOW IT.** The desk's day counts
  are a `groupBy` over the whole day, independent of `?purpose=` and the page.
- **A field the API accepts that no screen sends** is a feature nobody has (`a-field-no-screen-can-fill-in`);
  **a method no controller reaches** shipped with no door (`service-methods-nobody-calls`); **a page
  nothing links to** is not delivered (`every-page-can-be-reached`). **A hidden nav item is not a gate**:
  a module page calls `requireModule` (`every-module-page-checks-the-plan`).
- **A duty given with a notice is taken away with one**; retract only what was SENT; announce a DECISION in `hooks.onCommitted`, never in-tx.
- **Fixing where it hurts and leaving the siblings is how the class survives.**

### Tests, gates and probes
- **Mutation-validate every gate**, compile-time ones included: break the fix,
  watch it fail *naming the right thing*. Gates have passed for the wrong reason
  repeatedly — a fixed-size source window spanning two methods, a same-named
  method vouching for dead code, `not.toContain("5")` matching a digit in a
  timestamp, an assertion satisfied by the COMMENT explaining its own fix (strip
  comments), an `as` cast defeating a `Record<Key,true>` check, and a detector
  matching only LITERALS while the needle was a variable.
- **`Tests: 0 total` is not a pass**, and a mutation that does not COMPILE — or
  that changes no behaviour — proves nothing. Read `Test Suites:` as well as
  `Tests:`; a jest pattern passed where a FLAG belongs matches nothing.
- **A gate that walks must assert it scanned something**: no files, no offenders.
- **A test on a helper proves nothing about its caller** — drive the real thing.
- **A 200 WITH NO BODY IS NOT JSON.** Nest sends a handler's `null` as a
  zero-byte 200, so `res.json()` THROWS — and in an effect the throw lands
  mid-way, so the state set after it never happens: the register form drew no
  pupils and no Save button for every class not yet marked. `apiGet` had the
  rule server-side; `lib/read-json.ts` is the client half. A fixture that
  already holds the row makes it impossible and reports success.
- **A NUMBER ASSERTED OVER A WHOLE DOCUMENT IS A LOTTERY.** `not.toMatch(/\b33\b/)`
  over a report-card PDF fails ~3.3% of runs on its "Generated … HH:MM:SS" line,
  and the POSITIVE form passes with the cell wrong whenever the clock reads
  `:29:`. Read the CELL, and fake `Date` only (pdfkit needs real timers).
- **Anchor a test to the PROPERTY, not the text** (nor a column's POSITION) —
  fixed-text assertions have gone red ten times on changes that STRENGTHENED what
  they guard. **And never prove an ABSENCE by searching a serialised document**:
  a uuid containing the secret ("…925d-**31234**1a1dd8c") failed CI on a test
  whose property held. Walk the parsed object and compare VALUES.
- **An over-wide gate is the same failure as a blind one** — an exemption granted
  for a false positive is a hole with a note on it. Delete the rule instead.
- **FIXTURE TRAPS, over and over:** a stub whose `findMany` ignores the `where`
  (or `take`/`orderBy`) passes against a service that stopped filtering; one
  missing a method every real client has (`createMany`, `groupBy`, `$queryRaw`,
  `text()`) fails in a way that reads as a code fault; one returning the live
  object a later `update` mutates makes an audit read the NEW value; and
  `$executeRaw` is a TAGGED TEMPLATE, so `q.values` is `Array.prototype.values`.
  **A double must model the CONTRACT, not the signature** — including that a
  `null` handler arrives as an EMPTY body.
- **A probe that guesses a field name reports a fact about itself.** Read the
  STATUS before the body; scope a probe's queries to the tenant under test; and
  prove the session took — 401 everywhere reads as "refused" for every route.
- **Drive it, do not read it** — and where a SCREEN is the report, drive the
  screen: the register form's real defect was a parse in the browser, invisible
  to every API-level check, and the tell was an absence (no POST ever sent).

### Operational safety
- **Fail closed at BOOT** where a mis-set value is unrecoverable afterwards
  (encryption key, auth secret, storage provider, public URL, email sender,
  `API_BASE_URL`). An env var set to an EMPTY STRING is not unset; `??` is blind
  to it.
  // GOTCHA: **"boot" means the process EXITS.** Two weaker versions of this
  check were built first and neither failed closed. A throw in the ACCESSOR is
  caught by the caller's own try/catch — `/schools` answered **200** with
  "refresh in a moment" and no log line naming the cause. A throw in
  `instrumentation.ts` is caught by Next, which prints `Failed to prepare
  server`, then prints `✓ Ready`, and serves. Only `process.exit(1)` fails the
  deploy. Verify against `node .next/standalone/…/server.js`, not `next start`,
  which refuses `output: standalone`; keep the check LAZY, since `next build`
  runs with `NODE_ENV=production` and the variable is legitimately absent then.
- **A secret's SHAPE is not its PROVENANCE** — a well-formed key published in this
  repo is compromised for ever (`PUBLISHED_SECRETS`). Never seed a demo account
  into production (`SEED_DEMO_DATA`, fail-closed). **THE ENCRYPTION KEY MUST BE THE ONE THE DATABASE WAS WRITTEN WITH.** `assertFieldCryptoConfigured` asks whether a key is SET; a DIFFERENT key is a well-formed key, and the app started with one — old values unreadable, new ones written under a key the old data cannot be opened with, and **a database backup holds the same ciphertext**. `encryption_key_check` (GLOBAL, rls/132: app SELECT-only, privileged write) stores a FINGERPRINT (`keyFingerprint`, an HMAC — never the key). `foundation/key-check.ts`: the WORKER stamps it once, **only after proving the key reads data already stored** (a first run must not enshrine a wrong key), before the module graph starts any queue; both processes compare at every start and EXIT on a mismatch. The API is lenient about "could not ask"; the worker fails closed. **`decryptField` THROWS** (`FieldDecryptionError`): it returned `""`, and `Number("")` is 0 — a salary read with the wrong key was a salary of nothing. Terraform: `prevent_destroy` on the key. Escrow, the quarterly check (`key-fingerprint.mjs`, key on STDIN), recovery: `RUNBOOK-BACKUP-RESTORE.md` §6. NO in-place rotation. // GOTCHA: `cp .env.example .env` OVERWRITES the file holding the local database's key — a local database lost 91 values that way. `cp -n`. **A BACKUP KEEPS ITS GRANTS** (`backup.sh` has no `--no-privileges`): restored without them, the app role read nothing and the drill hid it by granting SELECT itself. Create `major_user` BEFORE `pg_restore`; prove a move with `migration-verify.sh`. Single-server hosting (Cloudflare Tunnel, no published ports, `infrastructure/server/sms`) and the move to AWS: `docs/RUNBOOK-SINGLE-SERVER.md`, `docs/RUNBOOK-AWS-MIGRATION.md`.
- **One school's failure must not end the fleet's sweep.** Catch per school, NAME
  it, and COUNT it into the result the operator console reads.
- **NO NEW HIGH/CRITICAL DEPENDENCY ADVISORY REACHES MAIN** (`scripts/audit-gate.mjs`, a CI
  step). Known ones live in `security/accepted-advisories.json`, each with WHY it cannot
  reach production (verified, e.g. the image optimizer answers 404) and a `reviewBy` date;
  an expired or stale entry fails too. Fix with a same-major `pnpm.overrides` entry where
  one exists; the rest wait for the Next 15 / Nest 11 / zod 4 upgrades. The web app has
  NO Server Actions (gated) — that keeps a class of Next.js advisories off the table.
  Edge rules (Cloudflare WAF, rate limits, webhook skip): `docs/SECURITY-EDGE-CLOUDFLARE.md`.
- **Probe hygiene:** never overwrite a real user's password (mint a token);
  scope every cleanup by id or timestamp; check what the container is RUNNING
  before believing a live result; `git checkout` on an uncommitted file discards
  the FIX, not the mutation.

## Privileged work runs on the WORKER; the API never holds the credential
The API has no `DATABASE_MIGRATE_URL`/`_RETENTION_URL` (stripped in every mode); the **worker** (`src/worker.ts`, `terraform/worker.tf`, compose `worker`) holds it and runs every queue. A method touching `PrivilegedDatabaseService` is **`@RunsPrivileged()`** — run in place where the credential is, sent BY NAME over BullMQ from the API (`common/privileged-ops`); the worker runs only registered names. Gate `every-privileged-path-runs-on-the-worker` computes the set (incl. constructor-registered hooks, import order). Never retried; a timeout is a 503 saying it MAY still finish. No `tx` or function crosses — keep the privileged step narrow (posting a payment forwards only its alert). A cache a forwarded write drops must be broadcast over `RedisPubSubService`. A write the app role needs inside a tenant tx is a scoped SECURITY DEFINER function, never the privileged client. Deploy rolls the worker FIRST. Why and what it found: the engineering log.

## Every redirect is checked against OUR domains, not against a shape
`lib/safe-redirect.ts` is the ONE rule: a same-origin path passes, an absolute
URL passes only if its host is ours (`PUBLIC_WEB_URL` / `REDIRECT_ALLOWED_HOSTS`;
`*.domain` covers subdomains, never a bare `endsWith`), anything else becomes
the fallback, and an unconfigured deployment owns nothing. `?next=` is the only
visitor-controlled target; gateway callbacks are built from `publicWebUrl()`.
// GOTCHA: **a browser normalises `\` to `/`**, so the obvious guard
// (`startsWith("/") && !startsWith("//")`) shipped an OPEN REDIRECT on the
// SIGN-IN page — measured live, `/\evil.com` and `/%5Cevil.com` were emitted as
// `Location`. Written THREE times, every copy carrying the flaw: a copied check
// is right zero times. Refuse control characters rather than trimming (browsers
// STRIP them), decode once, and note `PUBLIC_WEB_URL` is server-only.

## Repo workflow & gotchas
- DB setup order: `prisma migrate deploy` → `pnpm --filter @sms/db rls` →
  `prisma db seed` (or `pnpm --filter @sms/db setup`). RLS lives in `prisma/rls/`,
  NOT prisma migrations — Prisma's shadow DB rejects the `major_user` GRANT.
- **The migration history REPLAYS from scratch — keep it that way.** It did not
  used to: `20260713020000_multi_currency_billing` ALTERs `plan_price`, a table
  not CREATEd until the LATER-stamped `20260726000000_plan_pricing`, so a fresh
  `migrate deploy` died on `relation "plan_price" does not exist` (P3018/42P01).
  The folders were simply mis-stamped — every already-migrated DB ran them in
  AUTHORING order (plan_pricing Jul 9, multi_currency Jul 13) and is consistent.
  It is fixed by a trio that touches no historical file, since renaming or
  reordering folders would break the checksum every already-migrated environment
  has recorded: `20260713010500_plan_price_replay_bootstrap` creates the table
  early IF ABSENT (marker COMMENT), `20260725999999_*_drop` removes it again
  ONLY if it still carries that marker, and `20260726000001_*_repair` re-applies
  the multi-currency column + composite PK idempotently. All three are no-ops on
  an already-migrated DB. // GOTCHA: without the third one `migrate deploy`
  reported SUCCESS while producing a single-currency `plan_price` — a silent
  divergence from production, strictly worse than the loud 42P01 it replaced.
  So a fresh DB is now built the SAME way production is: `migrate deploy` +
  `pnpm rls` + seed. **CI does this too, deliberately** — `db push` only knows
  the Prisma schema, and 31 FKs live only in migrations (the documented "scalar
  column + DB FK, no Prisma relation" pattern that keeps the `User` model lean,
  plus a dozen whose migration ON DELETE differs from Prisma's default), so
  `db push` gave CI 287 FKs against production's 318 — tests passing on
  referential integrity production lacks. It also means a broken migration now
  fails CI instead of failing on deploy.
- **A FAILED `migrate deploy` LOCKS THE WHOLE HISTORY**, and the tempting repair
  diverges the schema: `resolve --applied` on every unrecorded folder clears the
  error and lies — six of nine were genuinely ABSENT on the test DB, i.e. a clean
  history over missing schema, the `plan_price` failure again. RECIPE: verify the
  FAILED one's objects are ALL present (table, indexes AND constraints),
  `resolve --applied` just that one, `migrate deploy`, then **`pnpm --filter
  @sms/db rls`** — migrations bring TABLES, policies are separate, and a GLOBAL
  table landing with RLS off is invisible to the coverage meta-test, which keys
  on tables that HAVE a `schoolId`.
- RLS files use bare `CREATE POLICY` (Postgres has no IF NOT EXISTS for it), so
  they are order-sensitive, not idempotent — the entrypoint applies them per-file
  against a sentinel. A policy a MIGRATION also creates (02's audit_log, 08's
  attendance_record) must DROP-then-CREATE, and must never BE a sentinel: 08's
  was, so a fresh prod DB skipped 08 and attendance_session had no RLS or grants.
  Gate: `a-marker-a-migration-already-made` (computed from all three sources).
- New tenant table: add `prisma/rls/NN_*.sql` and a cross-tenant case to
  `apps/api/test/rls.e2e-spec.ts` (and its afterAll cleanup, child rows BEFORE
  parents — FK order matters). Register the file in
  `apps/api/docker-entrypoint.sh` (`apply_rls <file> <last-policy-name>`): the
  entrypoint applies RLS per-file idempotently, keyed on each file's LAST policy
  as a sentinel, so a new file lands on an initialised DB without re-running the
  others. Do NOT hand-edit `TenantTx` — it is `Prisma.TransactionClient`.
- Integrity retention: telemetry on minors (integrity_signal / submission_draft /
  submission_telemetry) is purged past `School.integrityRetentionDays` by a
  privileged daily sweep + `POST /integrity/retention/run`
  (`integrity.retention.run`). The app role has NO DELETE there; the purge uses
  `DATABASE_RETENTION_URL` (falls back to `DATABASE_MIGRATE_URL`); unset →
  retention DISABLED. See `apps/api/src/integrity/retention`, `prisma/rls/06_*`.
- Tests: **`pnpm --filter @sms/api test:db` runs ALL of it.** A bare `jest`
  SKIPS every DB-gated suite (the RLS e2e among them) because each
  `describe.skip`s without `TEST_DATABASE_URL`, so **a green local run says
  nothing about a quarter of the suite**. It now SAYS SO: `a-green-run-that-
  skipped-a-quarter-of-itself.spec.ts` prints the count and the command on every
  bare invocation, and DERIVES the count rather than restating it — the figures
  that used to be written here ("3,619 tests, 28 suites, 396 tests, CI runs
  4,015") had all rotted by the time I read them, which is what a number typed
  into prose does. As measured today: bare runs 4,433 and skips 427 across 33
  gated suites; `test:db` runs 4,858 in 460 suites, all passing — CI sat red for three days (0 of 71 runs after 17 Aug
  2026) on three of those tests and no local run could have shown it. The script
  reads `infrastructure/.env` and points at the `sms-test-pg` container on 5434.
  It needs FOUR variables, not two, and each was found by hitting it: the raw-pool
  RLS spec takes `TEST_DATABASE_URL` (app role) + `TEST_ADMIN_URL` (superuser, to
  seed across FKs); the Prisma-backed service e2es go through the `@sms/db`
  singleton and need `DATABASE_URL`; and the storage stub signs presigned URLs
  with `AUTH_SECRET` — without it the report-card vault write fails, is SWALLOWED
  by a best-effort catch, and the test fails two assertions later on a status.
  All are declared in `turbo.json` `test.passThroughEnv` — Turbo 2 strict env
  will otherwise SKIP the suite. // GOTCHA: on main the DEPLOY workflow fails on
  every push and always has (no AWS credentials), so "a red run" is ambiguous —
  check WHICH workflow with `gh run list --workflow=ci.yml`.
- **The full API suite needs `--maxWorkers` capped on a developer machine, and
  the right number depends on what else is resident.** Jest defaults to
  `cpus - 1`, each worker with its own ~2.2 GB V8 heap ceiling — on an
  8-core/15 GB box that is 7 workers against a ~15 GB peak. At the default it is
  killed at STARTUP before writing a line, which reads as a hang rather than an
  OOM; `--maxWorkers=3` survived a quiet machine (508 s, FASTER than the 865 s
  default run, because the workers stop contending) and was killed at suite 294
  of 612 when a browser was also open; `--maxWorkers=2` completed. Do not run a
  web build or a second suite beside it.
  // GOTCHA: **a worker killed for memory presents as a TEST failure.** The run
  // reports `FAIL <suite> ● Test suite failed to run — A jest worker process
  // was terminated by another process: signal=SIGTERM`, naming a suite that
  // never executed and has nothing wrong with it. Read the message before
  // chasing the named file: re-running that suite alone is what tells them
  // apart. CI sizes its own runner, so this is a local constraint, not a repo
  // one.
- **Fake timers must be CLEARED, not just switched off.** `jest.useRealTimers()`
  alone left the worker holding a handle, so jest force-exited it — and only
  when ANOTHER file ran after it in the same worker, which is why it was
  intermittent and invisible under `--runInBand`. Reproduced minimally:
  `tenant-cache.spec` plus `audit-cursor.spec` warned, either alone did not, and
  disabling `useFakeTimers` stopped it. Both sites now `jest.clearAllTimers()`
  first. // GOTCHA: `--detectOpenHandles` cannot diagnose this — on the full
  suite it OOMs the Node heap under its implied serial run (the trap this file
  already records), and on a subset it serialises enough that the warning
  disappears and it reports no handles at all. Bisecting by file is what found
  it. A residual warning still appears on the whole suite under parallel
  workers with no handle reported; it exits 0 and everything passes, but the
  same condition one step further is what HANGS the CI test step, so it is
  worth chasing rather than muting with `forceExit`.
- EVERY DB-gated e2e suite must `await prisma.$disconnect()` (the `@sms/db`
  singleton) in `afterAll`, even if it only touched the DB via a service — an
  undisconnected pool keeps the jest worker alive and HANGS the CI test step
  indefinitely. `--runInBand` locally masks it (another suite's disconnect in
  the shared process closes it for everyone), so a suite can look fine locally
  and still hang CI. Cleanup ordering: `audit_log` rows reference users
  (`audit_log_actorId_fkey`), so delete them BEFORE the suite's `"user"` rows.
- Seed permission registry: `seed.ts` upserts the UNION of its hand-listed `PERMS`
  and every key `ROLE_PERMISSIONS` references (`ALL_PERMS`), so a permission added
  to the role map cannot crash the seed or silently miss the DB. A LIVE DB gets
  new permissions only when the seed RE-RUNS (compose seeds on first provision
  only) — otherwise the new endpoint 403s even for super_admin.
- Raw SQL in tests supplies `updatedAt` (Prisma `@updatedAt` has no DB default)
  and quotes `"user"` (reserved word).
- Time columns like `Game.turnStartedAt` are `timestamp without time zone`. The
  app round-trips them via Prisma (consistently UTC), but a test that BACK-DATES
  one with raw SQL `now() - interval '…'` stores the DB session's LOCAL wall-clock
  while Prisma reads it back as UTC — a skew on a non-UTC DB. So run the e2e DB on
  UTC (RDS/CI default) OR write the value as `now() AT TIME ZONE 'UTC'`.
- RLS coverage gate: `rls.e2e-spec.ts` ends with a meta-test that introspects
  `pg_class`/`information_schema` for every table that has a `schoolId` column AND
  `relrowsecurity=true`, and FAILS if any is missing a cross-tenant deny case (or
  an append-only INSERT/UPDATE test). So a NEW tenant table can't silently skip the
  most-important test category — add it to the `cases` array (seed a row + an
  afterAll cleanup entry) or the meta-test goes red. The only documented exempt is
  the RLS-disabled `ultimate_participant` arena table (cross-tenant by design, no PII).
- Demo logins (password `password123`): `teacher@` / `student@` / `parent@` /
  `admin@` / `principal@` / `board@` / `accountant@` / `hr@` (hr_clerk) /
  `junioradmin@` /
  `hrmanager@` / `headteacher@` / `headadmin@` / `warden@` / `driver@` /
  `headwarden@` / `headdriver@` / `librarian@` / `bursar@` / `cashier@` / `auditor@demo.school` (+ platform owner
  `owner@sms.platform`).
- Local stack: `cd infrastructure && cp -n .env.example .env && docker compose up --build` (**`-n`: never overwrite an existing `.env` — it holds the key the local database is encrypted with**) →
  http://localhost; demo finance data via `pnpm --filter @sms/web seed:demo-finance` (real API).

## Coding conventions
- TypeScript strict mode on. No `any` without a `// reason:` comment.
- All API inputs validated (Zod or class-validator) at the boundary.
- Every mutation writes an audit-log entry (actor, action, entity, school_id, ts).
- Errors never leak cross-tenant existence — return 404, not 403, for
  cross-tenant access attempts.
- Tests: every RLS policy and every permission guard gets a test proving
  cross-tenant access is denied. This is the most important test category.

### Type-safety spine — `@sms/types` is the single source of truth
- Tenant DB handle: `TenantTx = Prisma.TransactionClient` (in
  `integrity.foundation.ts`) — every `tx.<model>` call is fully typed against the
  generated schema, so a wrong/renamed column fails the build. Do NOT reintroduce
  `any` casts (`as Array<Record<...>>`) on tx results.
- JSON columns: cast writes with `as Prisma.InputJsonValue` and narrow reads with
  `as unknown as <Shape>`. `Prisma.InputJsonValue`/`JsonValue` only resolve under a
  VALUE import (`import { Prisma } from "@sms/db"`), not `import type`.
- Response shapes: define server-form DTOs (Date fields are `Date`) in
  `packages/types/src/dto/`. Backend READ controllers annotate return types with
  them (`: Promise<XDto>`) so a service that drops/mistypes a field fails to
  compile. The web consumes `Serialized<XDto>` (the `Serialized<T>` mapped type
  turns Date→string for the JSON wire). One rename breaks producer AND consumer.
- Permissions: backend uses the `<DOMAIN>_PERMISSIONS` constant objects; the web
  uses `hasPermission(perms, perm: Permission)` from `@/lib/permissions` (the
  `Permission` union is every domain's values) — typo'd permission strings fail
  the build. Adding a permission = a new constant + seed change, never a literal.

## Operating the live system — runbooks
- **`docs/RUNBOOK-INCIDENT-RESPONSE.md`** — the on-call playbook: severity
  levels, 5-minute triage, per-symptom playbooks (outage / latency / DB / Redis
  / bad deploy / payments / auth / **tenant-isolation breach** / data loss /
  security / scheduled jobs), rollback (incl. why a destructive migration makes
  rollback the WRONG move), recovery verification, and the blameless post-mortem
  template. Post-mortems land in `docs/postmortems/`.
- **`docs/RUNBOOK-BACKUP-RESTORE.md`** — backups, PITR, and the restore drill.
- GOTCHA the runbook encodes: **`/api/health` is the WEB tier's liveness probe**
  and answers 200 without touching the API or DB. The API's own `/health` is not
  internet-reachable (the ALB forwards only `/ws/*` to the API target group; REST
  flows web→api over Cloud Map). For a real end-to-end probe use a public
  API-backed read such as `/api/public/plan-pricing`.
- When a fix changes operational behaviour, update the runbook in the SAME PR —
  a runbook that lags reality is worse than none, because it is trusted.
- **A PROCEDURE NOBODY HAS RUN IS A HYPOTHESIS.** `deploy.yml` has failed 100 of
  its last 100 runs (no AWS credentials), so the production path has never
  executed, and `PRODUCTION_DEPLOYMENT.md` is gated only for EXISTENCE.
  `infrastructure/scripts/go-live-rehearsal.sh` EXECUTES it instead:
  **PASS / FAIL / SKIP, where a SKIP is a FINDING** — a check that could not run
  is named with its reason, never counted as a pass, and an all-SKIP run exits
  non-zero because a rehearsal that checked nothing must not read like a clean
  one. // GOTCHA it found on its first run: the go-live gate's `/metrics` check
  **could never see what it was for** — the ALB forwards only `/ws/*` to the API,
  so `<domain>/metrics` hits the WEB tier and returns 307, and no METRICS_TOKEN
  mis-wiring could ever show as the 200 it warned about. Aim a check at the path
  that reaches the service, or assert the property the routing actually
  promises.

## Demo fixtures are FAIL-CLOSED (never seed a demo account into production)
The seed runs on EVERY cloud deploy (the one-off `migrate` ECS task calls
`prisma db seed`), so anything unconditional in `seed.ts` lands in PRODUCTION.
It previously created the demo school, 17 `@demo.school` logins AND the platform
`super_admin` — all on the public password `password123`, which the login page
also printed. That is a full platform compromise for anyone who guesses the
convention.
- `SEED_DEMO_DATA=true` (default FALSE) is now required for ANY demo fixture:
  the demo school, its users and its content. Set it in `infrastructure/.env`
  for local compose; NEVER set it in cloud.
- Production still seeds what it genuinely needs: the platform org, the SYSTEM
  audit actor, and the role/permission registry — the last must keep re-running
  so new permissions reach a live DB.
- `owner@`/`manager@sms.platform` exist everywhere; each takes its OWN `PLATFORM_OWNER_PASSWORD` /
  `PLATFORM_MANAGER_PASSWORD` (tf: bootstrap-only `platform_owner_password`). Unset in a non-demo run ⇒
  created with an UNUSABLE hash (`!no-password-set`, which bcrypt can never
  match) plus a warning. Setting the env var and re-running the seed DOES
  rewrite the hash — that is the documented recovery path — while a run WITHOUT
  it never clobbers a password the owner has since changed.
- The login page carries NO demo-credentials block at all — not even an
  env-gated one, since a single mis-set variable would turn it back into a
  public principal account. Demo logins for local work are listed in this file
  and in `/help`; a sign-in page never prints working credentials.
**If a cloud DB was ever seeded before this change, those accounts still exist.**
Audit with `SELECT email FROM "user" WHERE email LIKE '%@demo.school' OR email
LIKE '%@sms.platform';` and rotate/disable anything with the old password.

## When generating code
- Explain the multi-tenancy/security implication of each new table or endpoint.
- After scaffolding, output RLS SQL and migrations SEPARATELY for review before
  applying (RLS goes in `packages/db/prisma/rls/`, not Prisma migrations).
- Every new module follows the built pattern: tenant-scoped tables + non-null
  `school_id` + RLS, a service with relationship scoping (404 not 403), audited
  mutations, an RLS-e2e cross-tenant case, and a unit test for the scoping logic.
- Prefer small, reviewable commits over one giant change.
