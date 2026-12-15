---
paths:
  - "apps/api/src/attendance/**"
  - "apps/web/components/attendance/**"
  - "apps/web/app/**/attendance/**"
  - "apps/api/src/lms/**"
---

# Attendance registers and promotion

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## Promotion: a pupil returning to a class is not "already there"
`@@unique([classId, studentId])` means ONE enrolment row per pupil per class,
whose status is the latest state — so a pupil sent back to a class they have
been in before must have that row REACTIVATED, never skipped and never
duplicated. `enrollInto` skipped anyone holding any row for the destination,
which is right for an ACTIVE one and wrong for a CLOSED one — and a closed one
is the normal shape of a DEMOTION, because demoting means sending a pupil back
to the class they came from. Measured over five simulated years: the pupil ended
with no ACTIVE enrolment anywhere, off every register and out of the seat count,
and the roll read 119 of 120 with nothing saying where the other went. A
reactivation also takes a place, so it counts against the destination's
capacity.
// GOTCHA: the same method returns students LANDED, not rows written. That is
right — someone already ACTIVE there still ends the batch in it — but it was
true of everyone only once the reactivation existed; before that the count said
a demoted pupil had landed somewhere they had not.

## The register nobody took — a daily reminder, and a board that names WHO
`RegisterReminderService` (`attendance.registerReminder` in the jobs catalogue)
tells each class teacher, once, that their register is still outstanding.
Nothing did this before: the only attendance notification the platform sent went
to GUARDIANS about a child already marked absent, and the teacher who had marked
NOBODY heard nothing — which matters because an unrecorded absence is
indistinguishable from a pupil who was present, and past `STALE_REGISTER_DAYS`
the correction needs a second member of staff to approve it.
// GOTCHA: **NOT EVERY SCHOOL WEEK IS MONDAY TO FRIDAY.** The reminder hard-coded
a Saturday/Sunday weekend, which gets BOTH ends wrong in Egypt and Saudi Arabia
(both in the catalogue), where the week runs Sunday to Thursday: a register
missed on a SUNDAY would never be chased, and every teacher would be nagged on
their FRIDAY off. `CountryProfile.schoolDays` is the week, as data — a new
country is a row, never a branch — and `isSchoolDay` reads it. Verified live on
one Friday: the Cairo school reported NON_SCHOOL_DAY while the Lagos school was
chased normally.
// The reminder HOUR is per school too (`school.registerReminderHour`, migration
`20270204000000`, nullable so nothing moves for a school already live; the
control is on the register board behind `rbac.manage` + step-up, privileged
write like every other `school` registry setting). An out-of-range stored value
is IGNORED rather than obeyed — a stored 25 would mean a school silently never
reminded, which is the failure this sweep exists to make visible.
// GOTCHA: **a daily reminder needs an HOURLY sweep.** A fleet spans timezones,
so there is no single instant that is mid-afternoon everywhere — the same moment
is 14:00 in Lagos and 09:00 in Toronto. It runs hourly and acts on a school only
when THAT school's local clock reads `REGISTER_REMINDER_LOCAL_HOUR` (14), so
each school is reminded once in its own afternoon and 23 of the 24 ticks
correctly do nothing. `skipped` is therefore a large, healthy number here.
// It does not nag: weekends and days outside the term are skipped, a class with
nobody on roll is not an outstanding register, and a teacher gets ONE message
listing all their classes rather than one per class.
// `notified` counts TEACHERS TOLD, not registers walked; `unreachable` counts
outstanding registers whose class has no ACTIVE supervisor — nobody can be
reminded about those. The board says so (`teacherActive: false`), because
"nobody is assigned" is a different problem from "the teacher forgot".
// GOTCHA, and the reason `reminderOffReason` is ONE shared function: a school
that never set a CURRENT TERM is skipped every day for ever, and the only trace
was a `skipped` count in an operator console the school never opens — the board
looked exactly like one whose teachers were reminded daily. It states it now, and
sharing the predicate gave the sweep HOLIDAY awareness it never had (it would
have chased every teacher on a mid-term break).
// GOTCHA in the same shape: the button reported "Every register has been taken
today" whenever nothing was outstanding — INCLUDING when the sweep had not
looked. `skipped > 0` now says so.
// **WHO MAY TAKE A REGISTER IS ONE FUNCTION** (`canTakeRegister`): the class's
NAMED supervisor, plus `school_admin` as cover. It was written TWICE — the
enforcement and the by-class board's `canTake` — while the outstanding board had
no such field and drew a "take" button for everybody. The principal HOLDS
`attendance.write` and is refused at row scope, so the form rendered, they marked
the class, and Save 403'd: a dead grant showing as a form that fails rather than a
control that is absent. The form is built from the server's takeable list now, and
the heading follows what the reader can DO.
// **The rule is RESPONSIBILITY, not rank** — verified: a principal is 403 on a
class they do not supervise and **201 the moment they are named its supervisor**,
so a teaching head needs no exception. Two reasons not to widen it: principals
hold `attendance.amend.review`, so authoring would make the approver of a
correction its author; and a register attests "I looked at this room" — a gap that
is VISIBLE is safer than one filled in by somebody who was not there.
// GOTCHA: **head_teacher was a DEAD GRANT here** — they hold
`attendance.amend.review`, making them the second person on the chain that
corrects a stale register, and the API returned them ZERO classes because they
were missing from `SCHOOL_WIDE_ROLES`: an approver who cannot see what the
decision turns on. Its own neighbour asserted the intent all along, which is a
comment claiming an agreement that did not exist. It grants SIGHT, not cover.
// `GET /attendance/registers` now carries the class teacher, and `RegisterBoard`
on /attendance shows BOTH lists — still-to-take with the person to ask, and a
collapsed "Taken (n)" — where it used to show only a count of the gaps. The
manual trigger is SCHOOL-scoped (`attendance.write`), never the fleet.

## A pupil's attendance compiles at THREE grains, and says which are settled
`GET /students/:id/attendance/compiled?grain=month|term|session`. Scoping is
INHERITED from `assertCanAccessStudent`, not restated. // GOTCHA:
`attendance_term_rollup` covers ENDED terms ONLY, so reading it alone shows the
CURRENT term as zero — "never attended" rather than "not settled". Unrolled terms
compute LIVE, every bucket carries `source: ROLLUP|LIVE`, and a session is only as
settled as its least settled term. // GOTCHA: the rollup is keyed
`(termId, classId, studentId)` — a pupil who moved class mid-term has SEVERAL
rows and they must be SUMMED, or you report a fraction of the term and it looks
entirely normal. // A session is summed from the TERM buckets, never a second
query.

## Attendance register — write windows (BUILT)
Three tiers gate a register write (`AttendanceService.markAttendance`):
- **≤7 days old**: applied directly.
- **>7 days old (STALE), current term**: a plain teacher's edit raises an
  `ATTENDANCE_AMENDMENT` workflow (systemOnly; single-stage
  `ATTENDANCE_AMENDMENT_CHAIN`, perm `attendance.amend.review` held by
  head_teacher/school_admin/principal) — a DIFFERENT senior approves (SoD,
  engine-enforced) and a WorkflowHooks reactor applies the marks in-tx. Scan
  CHECK_IN is always today → never stale.
  // GOTCHA: this said amend.review holders edit stale registers DIRECTLY —
  **false for two of the three roles holding it**. BOTH branches call
  `assertCanTakeRegister`, so a correction is gated like a fresh register.
  Measured at day 10: teacher 201 pendingApproval, school_admin 201 direct,
  principal AND head_teacher **403**. amend.review APPROVES an amendment, never
  authors one (`who-corrects-a-stale-register.spec.ts`). KNOWN, NOT FIXED: a
  school may run with a principal and NO school_admin, so if the supervisor has
  LEFT, that class's stale register can be corrected by nobody.
- **Past/ended term**: fully LOCKED (409), no edit even with approval — boundary
  is the `isCurrent` term's startDate (fail-open when unconfigured);
  `GET /attendance/term-lock` exposes it. `STALE_REGISTER_DAYS = 7`.
- **A register covers the day's ROLL** (`onRollWhere`, attendance/roll.ts; `endedAt` by trigger);
  unrecorded days sit BESIDE the rate; TAKEN = `takenAt`. NEW perms need a seed re-run.
