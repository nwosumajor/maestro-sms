// =============================================================================
// Role -> permission matrix — THE single source of truth for RBAC assignment.
// =============================================================================
// Moved here from packages/db/prisma/seed.ts so ONE definition drives all three
// consumers, which previously could drift:
//   1. the SEED (packages/db/prisma/seed.ts imports this to write Role/
//      Permission/RolePermission rows — the DB the API resolves from),
//   2. the WEB session callback (derives session.user.permissions from the
//      cookie's ROLES via permissionsForRoles — the permissions array itself no
//      longer rides in the Auth.js cookie, keeping it small forever), and
//   3. the API's RolePermissionsService DB-outage fallback.
// Role->permission assignment is platform-level configuration ("adding a role/
// permission is a seed change, not new code" — CLAUDE.md); per-user ROLE
// assignment stays data (user_role rows), and JIT elevation stays additive at
// the API guard. Changing this map still requires a re-seed to update the DB.
export const ROLE_PERMISSIONS: Record<string, readonly string[]> = {
  // Platform owner: cross-tenant operator console + audited impersonation.
  // super_admin is the cross-tenant operator; the ONLY game permission it holds
  // is the cross-school Ultimate admin (+ leaderboard read to view it).
  // notification.read: the operator's in-app inbox (new-onboarding-request
  // alerts). Self-scoped reads only — grants no reach into tenant data.
  super_admin: [
    // Owner identity + EVERY platform power, including the ones never delegated.
    "platform.operate",
    "platform.tenants.read", "platform.tenants.write", "platform.tenants.region", "platform.onboarding.review",
    "platform.audit.read", "platform.user.read", "platform.user.unlock", "platform.grace.manage",
    "platform.feedback.review", "platform.revenue.read",
    "platform.impersonate", "platform.user.credentials", "platform.tenants.status",
    "platform.subscription.manage", "platform.pricing.manage", "platform.student.read",
    "platform.staff.manage",
    "billing.dunning.run", "fee.reconcile.run", "security.audit.read", "directory.search",
    "game.ultimate.admin", "game.leaderboard.read", "scholarship.admin", "scholarship.read",
    "notification.read",
  ],
  // Platform STAFF, employed by the owner to run day-to-day duties. Lives in the
  // platform org alongside super_admin, but is NOT the owner: it deliberately does
  // NOT hold `platform.operate` (so no cross-school directory / owner framing), nor
  // anything that is or becomes absolute control —
  //   impersonate .......... becomes any user
  //   user.credentials ..... a temp password / MFA reset IS a login for that account
  //   tenants.status ....... takes a paying school offline
  //   subscription/pricing . changes what customers pay
  //   student.read ......... minors' PII across every tenant (Golden Rule #5)
  //   rbac.manage .......... would let it grant itself roles
  // All of the above are ALSO non-elevatable, so it cannot JIT-elevate into them.
  // Every action it takes is audited and attributed to it, exactly like the owner's.
  // A platform manager holds almost nothing permanently. Every real duty —
  // provisioning, onboarding triage, audit reads, account lookup and unlock, grace
  // extension, feedback, and the higher tier — is LENT by the owner with an expiry
  // date (PlatformDelegation), so responsibility can be handed over for a trip and
  // handed back on return without anyone editing a role.
  //
  // This role used to carry all eight delegable duties permanently, which made
  // time-bound delegation a no-op: there was nothing left to lend. Narrowing it is
  // what turns the feature from machinery into control.
  manager_admin: [
    "platform.tenants.read", // see the registry; the floor for doing any platform job
    "notification.read", // own inbox (onboarding alerts)
  ],
  // Board: read-only oversight + ultimate veto on workflows.
  board: ["poll.vote", "discussion.participate", "discipline.file", "form.respond", "class.read", "grade.read", "integrity.report.read", "workflow.read", "workflow.veto", "notification.read", "fee.read", "fee.report.read", "document.read", "timetable.read", "message.read", "message.send", "event.read", "announcement.read", "billing.read", "scholarship.read",
  ],
  // Principal: full operational view of their school (can grade, review workflows).
  principal: ["directory.people.read", "offline.sync.read", "cbt.review", "attendance.amend.review", "member.scan", 
    // Stage 2 of a pupil's exit — the principal ALONE authorises it.
    //
    // AND DELIBERATELY NOT THE STAGE-1 PERMISSION. A principal holding both is
    // eligible for both stages; the engine then bars them from the second
    // because they already acted on the first, leaving a request nobody can
    // finish. Holding only the approve half makes that impossible rather than
    // merely discouraged. It is also the right posture — the final approver
    // should not be the person who raised what they are approving.
    "student.exit.approve",
    "assessment.read", "assessment.write", "submission.read",
    "integrity.report.read", "integrity.exemption.read", "integrity.exemption.write",
    "integrity.retention.run",
    "student.profile.read", "student.profile.write", "student.contact.read",
    "student.contact.write", "student.medical.read", "student.medical.write",
    "attendance.read", "attendance.write",
    // `class.promote.approve` sits here as well as on school_admin, and it has to.
    // Both roles may STAGE a promotion, but only school_admin could approve one —
    // so in a school with a single school_admin, a batch that admin staged could
    // never be approved by anyone. The engine enforces requester ≠ approver
    // correctly; there was simply nobody left to be the approver. The same fix the
    // salary chain needed (`hr.salary.approve` on principal + school_admin): a
    // two-person rule needs a second person who actually exists.
    "class.read", "class.write", "enrollment.read", "enrollment.write", "guardian.write", "subject.manage", "student.import", "parent.import", "parent.import.approve", "class.promote", "class.promote.approve", "academic.manage",
    "grade.read", "grade.write",
    "workflow.create", "workflow.read", "workflow.review", "workflow.review.principal",
    "notification.read", "notification.send",
    "fee.read", "fee.manage", "fee.approve", "fee.schedule.write", "fee.refund.request", "fee.refund.process", "fee.reconcile.read", "fee.reconcile.manage", "fee.report.read",
    "hostel.read", "hostel.manage",
    "transport.read", "transport.manage",
    "library.read", "library.borrow", "library.manage",
    "task.assign", "task.participate",
    "poll.manage", "poll.vote",
    "discussion.participate", "discussion.moderate", "discipline.file", "discipline.manage", "certificate.issue", "cbt.manage", "alumni.manage", "form.manage", "form.respond",
    "document.read", "document.write",
    "timetable.read", "timetable.write", "meeting.host", "meeting.request.read", "exam.manage", "exam.release",
    "security.audit.read", "security.elevation.request", "security.elevation.approve",
    "privacy.erasure.review", "privacy.compliance.manage", "privacy.archive.manage", "message.read", "message.send", "event.read", "announcement.read", "event.write",
    "hr.read", "hr.self", "hr.write", "hr.attendance.read", "hr.attendance.amend", "hr.attendance.amend.review", "hr.kiosk.display", "hr.salary.approve", "hr.payroll.run", "hr.appraisal.manage", "hr.disciplinary.manage", "hr.recruit.manage", "school.branding.manage", "rbac.manage", "admission.review", "directory.search", "announcement.manage", "announcement.read",
    "game.league.create", "game.leaderboard.read",
    "game.race.open", "game.race.tournament", "game.match.moderate", "game.quiz.host", "game.hangman.host", "game.typing.host",
    "game.ultimate.enroll",
    "lms.content.read", "lms.content.approve",
    "billing.read", "billing.manage",
    "scholarship.read", "scholarship.apply",
  ],
  // School Administrator: SIS / enrollment / workflows — but NOT grade books, NOT veto.
  school_admin: ["directory.people.read", "offline.sync.read", "cbt.review", "attendance.amend.review", "member.scan", 
    // Stage 1 of a pupil exit — raise it, or approve one a colleague raised.
    // NOT the approve half: ending a child's access takes two people.
    "student.exit.request",
    "class.read", "class.write", "enrollment.read", "enrollment.write", "guardian.write", "subject.manage", "subject.selection.approve", "student.import", "parent.import", "parent.import.approve", "class.promote", "academic.manage",
    "assessment.read", "integrity.report.read", "integrity.exemption.read", "integrity.exemption.write",
    "integrity.retention.run",
    "grade.read", "grade.write",
    "student.profile.read", "student.profile.write", "student.contact.read",
    "student.contact.write", "student.medical.read", "student.medical.write",
    "attendance.read", "attendance.write",
    "workflow.create", "workflow.read", "workflow.review",
    "notification.read", "notification.send",
    "fee.read", "fee.manage", "fee.approve", "fee.schedule.write", "fee.refund.request", "fee.refund.process", "fee.reconcile.read", "fee.reconcile.manage", "fee.report.read",
    "hostel.read", "hostel.manage",
    "transport.read", "transport.manage",
    "library.read", "library.borrow", "library.manage",
    "task.assign", "task.participate",
    "poll.manage", "poll.vote",
    "discussion.participate", "discussion.moderate", "discipline.file", "discipline.manage", "certificate.issue", "cbt.manage", "alumni.manage", "form.manage", "form.respond",
    "document.read", "document.write",
    "timetable.read", "timetable.write", "meeting.host", "meeting.request.read", "exam.manage", "exam.release",
    "security.audit.read", "security.elevation.request", "security.elevation.approve",
    "privacy.erasure.review", "privacy.compliance.manage", "privacy.archive.manage", "message.read", "message.send", "event.read", "announcement.read", "event.write",
    "hr.read", "hr.self", "hr.write", "hr.attendance.read", "hr.attendance.amend", "hr.attendance.amend.review", "hr.kiosk.display", "hr.salary.approve", "hr.appraisal.manage", "hr.disciplinary.manage", "hr.recruit.manage", "school.branding.manage", "rbac.manage", "admission.review", "directory.search", "announcement.manage", "announcement.read",
    // School admin approves end-of-session promotions (maker-checker checker).
    // The PRINCIPAL holds it too — see the note beside their `class.promote`.
    "class.promote.approve",
    "game.league.create", "game.leaderboard.read",
    "game.race.open", "game.race.tournament", "game.match.moderate", "game.quiz.host", "game.hangman.host", "game.typing.host",
    "game.settings.manage",
    "game.ultimate.enroll", "game.ultimate.consent",
    "lms.content.read", "lms.content.write", "lms.forum.post",
    "billing.read", "billing.manage",
    "scholarship.read",
  ],
  // Junior school admin: the DAY-TO-DAY operational tier under school_admin,
  // split (like platform manager_admin) by RISK OF ESCALATION. Records fees and
  // reviews admissions, but every APPROVAL power stays senior-only:
  //   rbac.manage .......... could assign itself school_admin
  //   fee.approve .......... checker side of the money maker-checker
  //   workflow.review ...... would make it an approver of its own tier's requests
  //   hr.* / salary ........ staff pay + records stay with HR/senior
  //   medical / privacy .... minors' sensitive PII (Golden Rule #5, restrictive)
  //   billing / branding / game settings / audit ... governance, senior-only
  // Appointing a junior_admin (or adding roles to one) is itself maker-checker
  // via the ADMIN_APPOINTMENT workflow. JIT elevation covers the occasional
  // senior need; NON_ELEVATABLE_PERMISSIONS blocks the dangerous set.
  junior_admin: ["directory.people.read", "member.scan", 
    "class.read", "class.write", "enrollment.read", "enrollment.write", "guardian.write", "student.import", "parent.import",
    "assessment.read", "integrity.report.read", "integrity.exemption.read",
    "grade.read",
    "student.profile.read", "student.profile.write", "student.contact.read", "student.contact.write",
    "attendance.read", "attendance.write",
    "workflow.create", "workflow.read",
    "notification.read", "notification.send",
    "fee.read", "fee.manage",
    "hostel.read", "transport.read", "library.read",
    "task.assign", "task.participate", "poll.vote",
    "discussion.participate", "discipline.file", "form.respond",
    "document.read", "document.write",
    "timetable.read", "timetable.write", "exam.manage",
    "security.elevation.request",
    "message.read", "message.send", "event.read", "event.write", "announcement.read", "announcement.manage",
    "hr.self", "admission.review", "directory.search",
    "lms.content.read",
  ],
  teacher: ["directory.people.read", "fee.status.read", "member.scan", "hr.self", "task.assign", "task.participate", "poll.manage", "poll.vote",
    "discussion.participate", "discussion.moderate", "discipline.file", "discipline.manage", "certificate.issue", "cbt.manage", "alumni.manage", "form.manage", "form.respond",
    "assessment.read", "assessment.write", "submission.read",
    "integrity.report.read", "integrity.exemption.read", "integrity.exemption.write",
    "student.profile.read", "student.contact.read",
    "attendance.read", "attendance.write",
    "class.read", "enrollment.read", "grade.read", "grade.write",
    "workflow.create", "workflow.read",
    "notification.read", "notification.send",
    "document.read", "document.write",
    "timetable.read", "meeting.host", "meeting.request.read",
    "security.elevation.request", "message.read", "message.send", "event.read", "announcement.read", "event.write",
    "game.play", "game.leaderboard.read", "game.quiz.host", "game.hangman.host", "game.typing.host", "game.race.open", "game.match.moderate",
    "lms.content.read", "lms.content.write", "lms.forum.post",
    "scholarship.apply",
  ],
  student: [
    "assessment.read", "submission.read", "submission.write",
    "integrity.signal.create", "class.read", "grade.read", "subject.select",
    "student.profile.read", "student.profile.self", "attendance.read",
    "notification.read", "fee.read", "document.read",
    "timetable.read", "message.read", "message.send", "event.read", "announcement.read",
    "game.play", "game.leaderboard.read", "cbt.take",
    "lms.content.read", "lms.quiz.attempt", "lms.forum.post",
    "library.read", "library.borrow",
    "task.participate", "poll.vote", "discussion.participate", "discipline.file", "form.respond",
    "scholarship.apply",
  ],
  parent: ["directory.people.read", 
    "poll.vote", "family.read", "meeting.book", "meeting.request", "meeting.request.read",
    "class.read", "grade.read",
    "student.profile.read", "student.profile.self", "student.contact.read", "student.medical.read",
    "attendance.read",
    "notification.read", "fee.read", "document.read",
    "timetable.read", "message.read", "message.send", "event.read", "announcement.read",
    "lms.content.read",
    "scholarship.apply",
  ],
  // Non-teaching staff: narrow. Both can raise workflow requests (POs / leave).
  // The accountant owns Fees/Billing.
  accountant: ["directory.people.read", "hr.self", "poll.vote", "discussion.participate", "discipline.file", "form.respond", "workflow.create", "workflow.read", "notification.read", "fee.read", "fee.manage", "fee.schedule.write", "fee.refund.request", "fee.refund.process", "fee.reconcile.read", "fee.reconcile.manage", "fee.report.read", "document.read", "document.write", "security.elevation.request", "message.read", "message.send", "event.read", "announcement.read", "billing.read",
  ],
  // FINANCE TIER (decision D2 in docs/plans/INVOICE-PAYMENT-EXTENSION.md).
  //
  // BURSAR — the finance office's own APPROVER: everything the accountant does
  // plus `fee.approve`, the second signature on large payments, refunds and
  // adjustments. Without it, a school whose finance approvals sat only with the
  // principal and school_admin could not separate money decisions from every
  // other decision those two make.
  bursar: ["directory.people.read", "hr.self", "poll.vote", "discussion.participate", "discipline.file", "form.respond", "workflow.create", "workflow.read", "notification.read", "fee.read", "fee.manage", "fee.approve", "fee.schedule.write", "fee.refund.request", "fee.refund.process", "fee.reconcile.read", "fee.reconcile.manage", "fee.report.read", "document.read", "document.write", "security.elevation.request", "message.read", "message.send", "event.read", "announcement.read", "billing.read",
  ],
  // CASHIER — takes money at the desk and records it. `fee.payment.record` only:
  // every payment a cashier records waits for a `fee.approve` holder, a cashier
  // can never approve one, and cannot raise invoices or record refunds.
  cashier: ["directory.people.read", "hr.self", "poll.vote", "discussion.participate", "form.respond", "workflow.create", "workflow.read", "notification.read", "fee.read", "fee.payment.record", "security.elevation.request", "message.read", "message.send", "event.read", "announcement.read",
  ],
  // AUDITOR — reads every finance record and the audit trail; mutates NOTHING.
  // Deliberately no `security.elevation.request`: an auditor who could ask to
  // be lent `fee.manage` is an auditor who could end up changing what they
  // audit. No `workflow.create` for the same reason.
  auditor: ["directory.people.read", "hr.self", "notification.read", "fee.read", "fee.reconcile.read", "fee.report.read", "billing.read", "security.audit.read", "document.read", "message.read", "message.send", "event.read", "announcement.read",
  ],
  hr_clerk: ["directory.people.read", "hr.self", "poll.vote", "discussion.participate", "discipline.file", "form.respond", "workflow.create", "workflow.read", "notification.read", "security.elevation.request", "hr.read", "hr.write", "hr.attendance.read", "hr.attendance.amend", "hr.kiosk.display", "message.read", "message.send", "event.read", "announcement.read", "student.import", "parent.import", "class.read", "enrollment.read", "document.read",],
  // HR Manager: owns leave/salary/payroll + is the HR (stage-2) approver of the
  // staff-request chain. Salary maker-checker still needs TWO distinct managers.
  hr_manager: ["directory.people.read", "hr.self", "task.assign", "task.participate", "poll.vote", "discussion.participate", "discipline.file", "form.respond",
    "workflow.create", "workflow.read", "workflow.review", "workflow.review.hr",
    "hr.read", "hr.write", "hr.attendance.read", "hr.attendance.amend", "hr.attendance.amend.review", "hr.kiosk.display", "hr.salary.request", "hr.salary.approve", "hr.leave.manage", "hr.payroll.run",
    "hr.appraisal.manage", "hr.disciplinary.manage", "hr.recruit.manage",
    // Coarse gate for the admissions review surface; the HR stage of the
    // maker-checker still requires the granular workflow.review.hr above.
    "admission.review", "student.import", "parent.import",
    // HR may view class lists + rosters (read-only) for onboarding/oversight.
    "class.read", "enrollment.read",
    "notification.read", "notification.send", "security.elevation.request",
    "message.read", "message.send", "event.read", "announcement.read", "document.read",],
  // Head of teaching: stage-1 approver for teaching staff requests.
  head_teacher: ["directory.people.read", 
    // Stage 1 of a pupil exit — raise it, or approve one a colleague raised.
    // NOT the approve half: ending a child's access takes two people.
    "student.exit.request",
    // Stage 1 of LMS_CONTENT_PUBLISH_CHAIN is the HEAD TEACHER, but the review
    // route gates on lms.content.approve, which only the principal held — so
    // stage 1 was refused at the door and the chain could never complete.
    // Lesson notes and materials could be submitted and never published.
    // The route gate says "you may act on content approvals"; the ENGINE
    // decides which stage you may act on, and enforces a different person each.
    "lms.content.approve", "lms.content.read",
    // AND THE SAME SHAPE FOR LEAVE, found by driving a head teacher's day.
    // Stage 1 of STAFF_REQUEST_CHAIN is the head of teaching, and they held
    // neither the leave picture nor the timetable — so the person the platform
    // asks FIRST whether a teacher may be away could not see which lessons the
    // absence leaves uncovered. Measured, three staff off one week: who else is
    // out 403, lessons uncovered 403 — and they could approve regardless.
    // `timetable.read` is the rest of the academic read set they already hold
    // (class, enrolment, grade, attendance); the timetable was the one missing.
    // ASSIGNING the reliever stays with the administrators who hold
    // timetable.write — seeing the consequence is not the same act as
    // rewriting the grid.
    "timetable.read",
    "attendance.amend.review", "member.scan", "hr.self", "cbt.review", "task.assign", "task.participate", "poll.vote", "discussion.participate", "discipline.file", "form.respond", "exam.release",
    // A head teacher sits in parent meetings as a matter of course — usually
    // alongside the form teacher. Without this they could be ADDED to one and
    // then get a 403 on their own meetings list: told to attend, unable to see it.
    "meeting.host",
    "class.read", "enrollment.read", "attendance.read", "grade.read", "subject.selection.approve",
    "workflow.create", "workflow.read", "workflow.review", "workflow.review.head",
    "notification.read", "notification.send", "security.elevation.request",
    "message.read", "message.send", "event.read", "announcement.read", "document.read",],
  // Head of administration: stage-1 approver for non-teaching staff requests.
  head_admin: [
    // The other holder of workflow.review.head: same stage, same need to see
    // what an absence leaves uncovered. See head_teacher above.
    "timetable.read",
    // AND THE SAME DOOR. head_admin is named stage 1 of the content publish
    // chain by the very permission above, and could not open the route that
    // decides it — measured: head teacher 201, head admin 403 on the identical
    // request. So with the head teacher away the chain simply stalled. The role
    // map already records this exact defect for head_teacher and left the
    // sibling holding the stage without the key.
    "lms.content.approve", "lms.content.read",
    "directory.people.read", "hr.self", "task.assign", "task.participate", "poll.vote", "discussion.participate", "discipline.file", "form.respond",
    "workflow.create", "workflow.read", "workflow.review", "workflow.review.head",
    "document.read", "notification.read", "notification.send", "security.elevation.request",
    "message.read", "message.send", "event.read", "announcement.read",
  ],
  // Hostel warden — manages ONLY the hostel(s) they are assigned to (scoped in the
  // service by Hostel.wardenId). Basic staff comms + self-service.
  warden: ["directory.people.read", "member.scan", "hr.self", "hostel.read", "hostel.manage", "notification.read",
    "message.read", "message.send", "event.read", "announcement.read", "task.participate",
  ],
  // Head warden — supervises EVERY hostel (module-wide scoping in HostelService);
  // fee runs they schedule are maker-checker (FEE_SCHEDULE workflow -> admin approves).
  head_warden: ["directory.people.read", "member.scan", "hr.self", "hostel.read", "hostel.manage", "workflow.create", "workflow.read",
    "notification.read", "message.read", "message.send", "event.read", "announcement.read", "task.participate",
  ],
  // Transport driver — reads ONLY their own vehicle / route / passengers (scoped in
  // the service by Vehicle.driverId). Read-only on transport; basic staff comms.
  driver: ["directory.people.read", "hr.self", "transport.read", "notification.read",
    "message.read", "message.send", "event.read", "announcement.read", "task.participate",
  ],
  // Head driver — manages the WHOLE fleet (vehicles/routes/assignments; module-wide
  // scoping in TransportService); fee runs are maker-checker like the head warden's.
  head_driver: ["directory.people.read", "hr.self", "transport.read", "transport.manage", "workflow.create", "workflow.read",
    "notification.read", "message.read", "message.send", "event.read", "announcement.read", "task.participate",
  ],
  // Librarian — owns the library module (catalogue, loans, fines, exports).
  librarian: ["directory.people.read", "member.scan", "hr.self", "library.read", "library.borrow", "library.manage", "workflow.create", "workflow.read",
    "notification.read", "message.read", "message.send", "event.read", "announcement.read", "task.participate",
  ],
};

/** Union of every permission granted by `roles` (unknown roles contribute none). */
export function permissionsForRoles(roles: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of roles) for (const p of ROLE_PERMISSIONS[r] ?? []) out.add(p);
  return [...out];
}

// =============================================================================
// PLATFORM-TIER roles — never assignable, modifiable or even VISIBLE at school level
// =============================================================================
// A role is platform-tier if it carries ANY `platform.*` permission. Deriving
// this from the permission map (rather than hand-listing role names) is the
// point: `manager_admin` was added as a platform role long after the original
// hand-maintained denylist was written, and nobody updated the list — which
// left a school_admin/principal able to grant it, and with it seven
// CROSS-TENANT platform permissions. Any future platform role is now covered
// automatically, and the check fails safe.
//
// Only super_admin (the platform owner) administers these roles.
export const PLATFORM_TIER_ROLES: readonly string[] = Object.entries(ROLE_PERMISSIONS)
  .filter(([, perms]) => perms.some((p) => p.startsWith("platform.")))
  .map(([role]) => role);

/** True when `roleName` may only ever be administered by the platform owner. */
export function isPlatformTierRole(roleName: string): boolean {
  return PLATFORM_TIER_ROLES.includes(roleName);
}

// =============================================================================
// Defence in depth: platform permissions are INERT outside the platform org
// =============================================================================
// A `platform.*` permission only means anything for a member of the platform
// organisation — it is cross-tenant reach, and a customer school's user has no
// legitimate claim to it. Filtering at claim-resolution means that even if a
// platform-tier role is somehow attached to a school user (a grant made before
// the assignment guard existed, a hand-edited row, a restored backup), the
// permissions simply do not resolve. The guard stops NEW grants; this makes an
// EXISTING one harmless.
export function effectivePermissions(permissions: readonly string[], isPlatformOrg: boolean): string[] {
  if (isPlatformOrg) return [...permissions];
  return permissions.filter((p) => !p.startsWith("platform."));
}
