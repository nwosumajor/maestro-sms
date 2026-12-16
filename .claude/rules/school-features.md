---
paths:
  - "apps/api/src/notifications/**"
  - "apps/api/src/timetable/**"
  - "apps/api/src/exam/**"
  - "apps/api/src/meeting/**"
  - "apps/api/src/search/**"
  - "apps/api/src/security/**"
  - "infrastructure/scripts/**"
---

# Cross-cutting school features (notifications, cover, exams, meetings, search, MFA policy, backups)

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

**Cross-cutting batch (July 2026, eight items)** — each with an RLS file + a
cross-tenant case, a scoping e2e, and role-gated web UI:
- **Notification preferences** (`notification_preference`, rls/84): per-user
  EXTERNAL-channel toggles (email/SMS/WhatsApp) + per-type mutes. The in-app
  inbox is ALWAYS created; the delivery producer filters channels through the
  pure `allowedChannels()` in `@sms/types` — ESSENTIAL types
  (`ESSENTIAL_NOTIFICATION_TYPES` — the billing/platform types plus
  DISCIPLINE_OUTCOME and ATTENDANCE_ABSENCE, each added later with its reason
  beside it) ignore per-type mute but still respect channel toggles. Read the
  constant, not this sentence — which has now rotted TWICE: it once listed the
  billing types as if they were all of them, written before the two that matter
  most to a family were added; and it then said "six" of them while one was
  `ADMIN_APPOINTMENT`, a WORKFLOW type no notification has ever carried, so the
  true figure was five. The count is gone; the constant is typed against
  `NOTIFICATION_TYPES`, so it can no longer name a notification that does not
  exist. NO preference row = deliver all (historical default). `/account` card.
- **Teacher cover** (`lesson_cover`, rls/85): joins APPROVED leave × the weekly
  timetable to list each dated lesson whose regular teacher is out (bounded
  62-day window). Assign a reliever — self-cover 400, double-booking (their own
  lesson OR another cover that period) 409, reliever notified. `CoverPanel` on
  /timetable; `GET /timetable/cover/mine` is the teacher's own duty list.
- **Exam logistics** (`exam_sitting`/`exam_seat`/`exam_invigilator`, rls/87 —
  seats and rosters are INSERT/DELETE only, so a change reads as a real
  remove+re-add): dated sittings in halls, auto-seat a class 1..N with capacity
  enforced (409), invigilator rosters (staff-only; assigning a student is
  refused; assignee notified). Students/parents see their OWN hall/time/seat;
  staff see their duties (both on `timetable.read`). New perm `exam.manage`.
  `/exams` page.
- **Parent-teacher meetings** (`meeting_slot`/`meeting_booking`, rls/86): hosts
  open slots (`meeting.host`), parents book for their OWN child only
  (`meeting.book`, 403 otherwise) with an in-tx capacity claim (full → 409, and
  the slot drops out of the open list); both parties notified on book/cancel.
  `/meetings` page.
- **Global search** (`SearchService`, no new table): in-tenant omnibox over
  students / staff / classes / invoices at `GET /search?q=`. Each category is
  included ONLY if the caller holds its read permission, and students are
  relationship-scoped — whole-school staff see all, a teacher their classes, a
  parent ONLY their own children and their own invoices. `GlobalSearch` in the
  AppShell header.
- **Per-school MFA policy** (`School.requireStaffMfa`): when on, login flags
  `mfaEnrollRequired` for any STAFF member (any role but student/parent;
  super_admin exempt) who hasn't enrolled — the same NON-blocking enforcement as
  the per-user mandate (session granted, web holds them on /account).
  `GET/PUT /admin/security/mfa-policy` (rbac.manage; PUT step-up + privileged
  registry write). Card on /admin/roles.
- **Verified backup/restore** (`infrastructure/scripts/`, `terraform/backup.tf`,
  `docs/RUNBOOK-BACKUP-RESTORE.md`): `backup.sh` (logical pg_dump + pruning) and
  `restore-drill.sh`, which restores into a THROWAWAY scratch DB and asserts
  pg_restore was error-free, tables+rows exist, **RLS is still enabled on every
  tenant table** (`ultimate_participant` is the one documented exemption), and
  **tenant isolation still holds** (app role under tenant A's GUC sees zero of
  B's rows). AWS Backup vault + weekly/monthly plan gives 90/365-day archival
  BEYOND the 14-day RDS PITR window.
  // GOTCHA the drill caught: a pg_dump NEWER than the server emits
  // `SET transaction_timeout`, which an older server REJECTS on restore — the
  // dump looks healthy and is unrestorable. Both scripts take `PG_CONTAINER`
  // to run a version-matched client; backup.sh warns on a newer host client.
