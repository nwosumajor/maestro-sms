// Dev/demo seed: a school, the RBAC permission/role graph, two users with
// bcrypt-hashed passwords, role assignments, NDPR integrity consent for the
// student, and one assessment. Run as a privileged role (RLS-bypassing) via
// `prisma db seed`. Idempotent.
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { ROLE_PERMISSIONS, DEFAULT_CALENDAR_TEMPLATE, defaultSessionFor, generateCalendar, pickOpeningTerm } from "@sms/types";

const prisma = new PrismaClient();

const PERMS = [
  "assessment.read",
  "assessment.write",
  "submission.read",
  "submission.write",
  "integrity.signal.create",
  "integrity.report.read",
  "integrity.exemption.read",
  "integrity.exemption.write",
  "integrity.retention.run",
  // SIS
  "student.profile.read",
  "student.profile.write",
  "student.contact.read",
  "student.contact.write",
  "student.medical.read",
  "student.medical.write",
  // Attendance
  "attendance.read",
  "attendance.write",
  // Notifications
  "notification.read",
  "notification.send",
  // Fees / Billing
  "fee.read",
  "fee.manage",
  "fee.approve",
  // Hostel Management
  "hostel.read",
  "hostel.manage",
  // Transport Management
  "transport.read",
  "transport.manage",
  // Library Management
  "library.read",
  "library.borrow",
  "library.manage",
  // Task System
  "task.assign",
  "task.participate",
  // Polling System
  "poll.manage",
  "poll.vote",
  // Discussion Hub
  "discussion.participate",
  "discussion.moderate",
  // Discipline Room
  "discipline.file",
  "discipline.manage",
  // Certificate / ID generator
  "certificate.issue",
  // CBT mock-exam hall (add-on module)
  "cbt.manage",
  "cbt.review",
  "cbt.take",
  // Alumni
  "alumni.manage",
  // Form builder
  "form.manage",
  "form.respond",
  // Document Vault
  "document.read",
  "document.write",
  // Timetabling
  "timetable.read",
  "timetable.write",
  // Security
  "security.audit.read",
  "security.elevation.request",
  "security.elevation.approve",
  // Privacy / NDPR
  "privacy.erasure.review",
  // Messaging + Calendar
  "message.read",
  "message.send",
  "event.read", "announcement.read",
  "event.write",
  // HR
  "hr.read",
  "hr.self",
  "hr.write",
  "hr.salary.request",
  "hr.salary.approve",
  "hr.leave.manage",
  "hr.payroll.run",
  "hr.appraisal.manage",
  "hr.disciplinary.manage",
  "hr.recruit.manage",
  "school.branding.manage",
  // Admin / RBAC
  "rbac.manage",
  "directory.search",
  // Announcements
  "announcement.manage",
  "announcement.read",
  // Platform operator. `platform.operate` is the OWNER-IDENTITY marker (cross-school
  // directory + owner console framing); the granular platform.* set below gates the
  // operator endpoints so duties can be delegated to manager_admin without handing
  // over owner identity. Split by risk of escalation — see permissions/operator.ts.
  "platform.operate",
  "platform.tenants.read",
  "platform.tenants.write",
  "platform.onboarding.review",
  "platform.audit.read",
  "platform.user.read",
  "platform.user.unlock",
  "platform.grace.manage",
  "platform.feedback.review",
  // owner-only (each is, or becomes, absolute control)
  "platform.impersonate",
  "platform.user.credentials",
  "platform.tenants.status",
  "platform.subscription.manage",
  "platform.pricing.manage",
  "platform.student.read",
  "platform.staff.manage",
  // Platform billing (self-serve subscription + dunning)
  "billing.read",
  "billing.manage",
  "billing.dunning.run",
  // Admissions
  "admission.review",
  // Dead & Wounded game (steps 3–8: play/leaderboard + league create + class race
  // open/tournament + match moderate + settings manage + the cross-school Ultimate
  // enroll/consent/admin) — the full finalized §8 permission set
  "game.play",
  "game.leaderboard.read",
  "game.quiz.host",
  "game.hangman.host",
  "game.typing.host",
  "game.league.create",
  "game.race.open",
  "game.race.tournament",
  "game.match.moderate",
  "game.settings.manage",
  "game.ultimate.enroll",
  "game.ultimate.consent",
  "game.ultimate.admin",
  // LMS
  "class.read",
  "class.write",
  "enrollment.read",
  "enrollment.write",
  "guardian.write",
  "subject.manage",
  "subject.select",
  "subject.selection.approve",
  "student.import",
  "family.read",
  "parent.import",
  "class.promote",
  "class.promote.approve",
  "academic.manage",
  // LMS learning content
  "lms.content.read",
  "lms.content.write",
  "lms.content.approve",
  "lms.quiz.attempt",
  "lms.forum.post",
  // Gradebook
  "grade.read",
  "grade.write",
  // Approval workflow
  "workflow.create",
  "workflow.read",
  "workflow.review",
  "workflow.veto",
  // Multi-stage staff-request chain (head -> HR -> principal)
  "workflow.review.head",
  "workflow.review.hr",
  "workflow.review.principal",
  // Scholarship (platform-sponsored)
  "scholarship.apply",
  "scholarship.read",
  "scholarship.admin",
];

// Role -> permission matrix (CLAUDE.md RBAC + spec section 2).
// Role -> permission matrix — imported from @sms/types (single source of truth;
// the web derives session permissions from the same map). Edit it THERE.
const ROLE_PERMS: Record<string, readonly string[]> = ROLE_PERMISSIONS;

// The permission REGISTRY is the union of the hand-listed PERMS and every key
// ROLE_PERMISSIONS references — so a permission added to the role map in
// @sms/types can never crash the seed (findUniqueOrThrow) by being missing
// from the list above. The list still exists for unassigned/elevation-only
// permissions no role holds by default.
const ALL_PERMS = [...new Set([...PERMS, ...Object.values(ROLE_PERMS).flat()])];

// SECURITY: demo fixtures are FAIL-CLOSED. The seed runs on every cloud deploy
// (the one-off `migrate` ECS task), so anything unconditional here lands in
// PRODUCTION. It previously created St. Andrews plus 17 @demo.school logins AND
// the platform super_admin, all on the public password "password123" — a total
// platform compromise for anyone who guessed the convention.
//
// Demo data now requires SEED_DEMO_DATA=true (set for local compose / CI only).
// Production seeds ONLY what it genuinely needs: the platform org, the SYSTEM
// audit actor, and the role/permission registry — which must keep re-running so
// new permissions reach a live DB.
const SEED_DEMO_DATA = process.env.SEED_DEMO_DATA === "true";

// The platform accounts exist in every environment, but must NEVER carry a known
// password. Each takes its OWN variable — owner@ from PLATFORM_OWNER_PASSWORD,
// manager@ from PLATFORM_MANAGER_PASSWORD. Without one the account is created
// UNUSABLE (bcrypt can never match a "!" literal) and an operator has to set the
// password deliberately. Demo mode keeps the convenient default.
//
// SECURITY: the manager account used to be given the OWNER's password, so in
// production whoever knew the lower-privileged manager's password knew the
// owner's. The owner can invite further platform staff from the console; the
// seeded manager stays unusable unless its own password is supplied.
async function platformPasswordHash(envVar: string, email: string): Promise<{ hash: string; explicit: boolean }> {
  const explicit = process.env[envVar];
  if (explicit) return { hash: await bcrypt.hash(explicit, 10), explicit: true };
  if (SEED_DEMO_DATA) return { hash: await bcrypt.hash("password123", 10), explicit: false };
  console.warn(
    `[seed] ${envVar} unset -> ${email} created with an UNUSABLE password. ` +
      `Set ${envVar} and re-run the seed to enable sign-in.`,
  );
  return { hash: "!no-password-set", explicit: false };
}

async function main() {
  // The platform-owner organization. NOT a customer tenant — it only hosts the
  // super_admin (the platform owner who sells the SMS to schools). Excluded from
  // the public directory, operator tenant list, directory search and billing. The
  // super_admin is therefore a member of NO customer school.
  const platformOrg = await prisma.school.upsert({
    where: { slug: "sms-platform" },
    update: { isPlatform: true, name: "MAESTRO-SMS" },
    create: { name: "MAESTRO-SMS", slug: "sms-platform", isPlatform: true },
  });

  // SYSTEM actor (fixed zero UUID = SYSTEM_ACTOR_ID in the api). Webhook/system
  // paths (e.g. the referral-reward grant) write audit entries attributed to it;
  // audit_log.actorId carries a FK to user, so the row must exist. NO roles, a
  // DISABLED status and an unusable password hash — it can never log in.
  await prisma.user.upsert({
    where: { id: "00000000-0000-0000-0000-000000000000" },
    update: { schoolId: platformOrg.id, status: "DISABLED" },
    create: {
      id: "00000000-0000-0000-0000-000000000000",
      schoolId: platformOrg.id,
      email: "system@sms.platform",
      name: "System",
      passwordHash: "!system-no-login",
      status: "DISABLED",
    },
  });

  for (const key of ALL_PERMS) {
    await prisma.permission.upsert({ where: { key }, update: {}, create: { key } });
  }
  for (const [roleName, keys] of Object.entries(ROLE_PERMS)) {
    const role = await prisma.role.upsert({
      where: { name: roleName },
      update: {},
      create: { name: roleName },
    });
    // Make the seed authoritative for role -> permissions (reconcile, not just add).
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
    for (const key of keys) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId: perm.id } },
        update: {},
        create: { roleId: role.id, permissionId: perm.id },
      });
    }
  }

  // ---- Platform accounts: REQUIRED in every environment -------------------
  const { hash: ownerHash, explicit: ownerPasswordExplicit } = await platformPasswordHash(
    "PLATFORM_OWNER_PASSWORD",
    "owner@sms.platform",
  );
  // Only an EXPLICIT PLATFORM_OWNER_PASSWORD rewrites an existing hash — that is
  // the documented recovery path. Without it we never touch a password the owner
  // may have already changed themselves.
  const ownerPasswordUpdate = ownerPasswordExplicit ? { passwordHash: ownerHash } : {};
  const owner = await prisma.user.upsert({
    where: { email: "owner@sms.platform" },
    update: ownerPasswordUpdate,
    create: { schoolId: platformOrg.id, email: "owner@sms.platform", name: "Platform Owner", passwordHash: ownerHash },
  });
  // SELF-HEAL: upsert never moves an existing user, so a DB seeded before the
  // platform-org model leaves the owner parked in the demo school (their console
  // then reads "St. Andrews Academy"). Relocate explicitly on every seed.
  await prisma.user.update({ where: { id: owner.id }, data: { schoolId: platformOrg.id } });
  // Platform STAFF employed by the owner: same org, deliberately fewer powers.
  const { hash: managerHash, explicit: managerPasswordExplicit } = await platformPasswordHash(
    "PLATFORM_MANAGER_PASSWORD",
    "manager@sms.platform",
  );
  const managerAdmin = await prisma.user.upsert({
    where: { email: "manager@sms.platform" },
    update: managerPasswordExplicit ? { passwordHash: managerHash } : {},
    create: { schoolId: platformOrg.id, email: "manager@sms.platform", name: "Platform Manager", passwordHash: managerHash },
  });
  await prisma.user.update({ where: { id: managerAdmin.id }, data: { schoolId: platformOrg.id } });

  const roleByName = async (name: string) =>
    (await prisma.role.findUniqueOrThrow({ where: { name } })).id;
  for (const [userId, roleId] of [
    [owner.id, await roleByName("super_admin")],
    [managerAdmin.id, await roleByName("manager_admin")],
  ] as const) {
    await prisma.userRole.upsert({
      where: { userId_roleId: { userId, roleId } },
      update: { schoolId: platformOrg.id },
      create: { schoolId: platformOrg.id, userId, roleId },
    });
  }

  // ---- Everything below is DEMO fixture data ------------------------------
  if (!SEED_DEMO_DATA) {
    console.log("Seeded platform essentials (org, system actor, RBAC registry). Demo data skipped — set SEED_DEMO_DATA=true to include it.");
    return;
  }

  const school = await prisma.school.upsert({
    where: { slug: "demo" },
    update: {},
    create: { name: "St. Andrews Academy", slug: "demo" },
  });

  // Explicit subscription so the demo does NOT rely on the entitlement default
  // (which is now fail-closed to the entry tier) — the demo runs the full suite.
  await prisma.schoolSubscription.upsert({
    where: { schoolId: school.id },
    update: {},
    create: { schoolId: school.id, plan: "ENTERPRISE", status: "ACTIVE" },
  });

  // A CALENDAR. The demo school had none, so a fresh local stack started with no
  // current term — which silently switches off the past-term register lock,
  // automatic roll-over and the term archive sweep. Every feature that scopes to
  // a term then behaves differently on a fresh database than on a real school's,
  // which is the worst possible property for the environment people develop in.
  //
  // Created ONLY when the school has no session at all. The seed re-runs on every
  // deploy, so an upsert keyed on a name would overwrite dates a school had since
  // corrected — the calendar is exactly the kind of data a re-seed must not touch
  // once it exists.
  if ((await prisma.academicSession.count({ where: { schoolId: school.id } })) === 0) {
    const { name: sessionName, yearStart } = defaultSessionFor(new Date());
    // Template-aware, though the demo school is THREE_TERM so this is unchanged.
    const termDates = generateCalendar(DEFAULT_CALENDAR_TEMPLATE, yearStart);
    const academicSession = await prisma.academicSession.create({
      data: {
        schoolId: school.id,
        name: sessionName,
        startDate: new Date(termDates[0].startDate),
        endDate: new Date(termDates[termDates.length - 1].endDate),
        isCurrent: true,
      },
    });
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    // The term containing today, so the demo behaves like a school that is IN a
    // term rather than one perpetually about to start its first.
    const currentIdx = pickOpeningTerm(termDates, today);
    await prisma.term.createMany({
      data: termDates.map((t, i) => ({
        schoolId: school.id,
        sessionId: academicSession.id,
        name: t.name,
        sequence: t.sequence,
        startDate: new Date(t.startDate),
        endDate: new Date(t.endDate),
        isCurrent: i === currentIdx,
      })),
    });
    console.log(`Seeded academic calendar ${sessionName} (${termDates.length} terms, current: ${termDates[currentIdx].name}).`);
  }

  const passwordHash = await bcrypt.hash("password123", 10);
  const teacher = await prisma.user.upsert({
    where: { email: "teacher@demo.school" },
    update: {},
    create: { schoolId: school.id, email: "teacher@demo.school", name: "Demo Teacher", passwordHash },
  });
  const student = await prisma.user.upsert({
    where: { email: "student@demo.school" },
    update: {},
    create: { schoolId: school.id, email: "student@demo.school", name: "Demo Student", passwordHash },
  });
  const parent = await prisma.user.upsert({
    where: { email: "parent@demo.school" },
    update: {},
    create: { schoolId: school.id, email: "parent@demo.school", name: "Demo Parent", passwordHash },
  });
  const mkUser = (email: string, name: string, schoolId: string = school.id) =>
    prisma.user.upsert({
      where: { email },
      update: {},
      create: { schoolId, email, name, passwordHash },
    });
  const admin = await mkUser("admin@demo.school", "Demo Admin");
  const principal = await mkUser("principal@demo.school", "Demo Principal");
  const board = await mkUser("board@demo.school", "Demo Board Member");
  const accountant = await mkUser("accountant@demo.school", "Demo Accountant");
  const hrClerk = await mkUser("hr@demo.school", "Demo HR Clerk");
  const hrManager = await mkUser("hrmanager@demo.school", "Demo HR Manager");
  const headTeacher = await mkUser("headteacher@demo.school", "Demo Head Teacher");
  const headAdmin = await mkUser("headadmin@demo.school", "Demo Head of Admin");
  const warden = await mkUser("warden@demo.school", "Demo Hostel Warden");
  const driver = await mkUser("driver@demo.school", "Demo Bus Driver");
  const headWarden = await mkUser("headwarden@demo.school", "Demo Head Warden");
  const headDriver = await mkUser("headdriver@demo.school", "Demo Head Driver");
  const librarian = await mkUser("librarian@demo.school", "Demo Librarian");
  const juniorAdmin = await mkUser("junioradmin@demo.school", "Demo Junior Admin");
  // The finance tier (docs/plans/INVOICE-PAYMENT-EXTENSION.md, decision D2).
  const bursar = await mkUser("bursar@demo.school", "Demo Bursar");
  const cashier = await mkUser("cashier@demo.school", "Demo Cashier");
  const auditor = await mkUser("auditor@demo.school", "Demo Auditor");
  // owner/managerAdmin are created in the PLATFORM section above (they exist in
  // production too); only school-scoped demo roles are assigned here.
  for (const [userId, roleId] of [
    [teacher.id, await roleByName("teacher")],
    [student.id, await roleByName("student")],
    [parent.id, await roleByName("parent")],
    [admin.id, await roleByName("school_admin")],
    [principal.id, await roleByName("principal")],
    [board.id, await roleByName("board")],
    [accountant.id, await roleByName("accountant")],
    [hrClerk.id, await roleByName("hr_clerk")],
    [hrManager.id, await roleByName("hr_manager")],
    [headTeacher.id, await roleByName("head_teacher")],
    [headAdmin.id, await roleByName("head_admin")],
    [warden.id, await roleByName("warden")],
    [driver.id, await roleByName("driver")],
    [headWarden.id, await roleByName("head_warden")],
    [headDriver.id, await roleByName("head_driver")],
    [librarian.id, await roleByName("librarian")],
    [juniorAdmin.id, await roleByName("junior_admin")],
    [bursar.id, await roleByName("bursar")],
    [cashier.id, await roleByName("cashier")],
    [auditor.id, await roleByName("auditor")],
  ] as const) {
    // A role row must be scoped to the org the user actually BELONGS to — login
    // resolves roles for the user's own school, so a mismatch silently yields
    // roles:[] / permissions:[] (the account logs in and can do nothing). Every
    // user in THIS loop is a demo-school member; platform members are scoped to
    // platformOrg in the platform section above.
    const roleSchoolId = school.id;
    await prisma.userRole.upsert({
      where: { userId_roleId: { userId, roleId } },
      // Self-healing: corrects rows created before the platform-org model.
      update: { schoolId: roleSchoolId },
      create: { schoolId: roleSchoolId, userId, roleId },
    });
  }

  // --- HR: a couple of leave types so staff can apply immediately ---
  for (const [name, daysPerYear] of [["Annual", 20], ["Sick", 10]] as const) {
    await prisma.leaveType.upsert({
      where: { schoolId_name: { schoolId: school.id, name } },
      update: {},
      create: { schoolId: school.id, name, daysPerYear },
    });
  }

  // --- LMS: a class with the teacher assigned, the student enrolled, and the
  //     parent linked to the student (drives relationship scoping) ---
  // THE CLASS TEACHER IS `supervisorId`, not a join row. `class_teacher` was
  // retired in `20270118000000` — a class teacher IS the class supervisor, ONE
  // column — and this seed was still writing to the dropped table. Since
  // `.env.example` ships SEED_DEMO_DATA=true and the entrypoint treats a failed
  // seed as non-fatal, a fresh `docker compose up` started with NO demo data at
  // all and one line of log saying so: the documented demo logins simply did
  // not exist. Production was unaffected — without SEED_DEMO_DATA the seed
  // returns after the RBAC registry, above — which is exactly why nobody met it.
  const klass = await prisma.class.upsert({
    where: { id: "55555555-5555-5555-5555-555555555555" },
    update: { supervisorId: teacher.id },
    create: {
      id: "55555555-5555-5555-5555-555555555555",
      schoolId: school.id,
      name: "History 101",
      code: "HISTORY1", // matches the identity backfill's derivation
      supervisorId: teacher.id,
    },
  });
  await prisma.enrollment.upsert({
    where: { classId_studentId: { classId: klass.id, studentId: student.id } },
    update: {},
    create: { schoolId: school.id, classId: klass.id, studentId: student.id },
  });
  await prisma.parentChild.upsert({
    where: { parentId_studentId: { parentId: parent.id, studentId: student.id } },
    update: {},
    create: { schoolId: school.id, parentId: parent.id, studentId: student.id, relationship: "parent" },
  });

  const consent = await prisma.integrityConsent.findFirst({
    where: { studentId: student.id, revokedAt: null },
  });
  if (!consent) {
    await prisma.integrityConsent.create({
      data: { schoolId: school.id, studentId: student.id, grantedById: teacher.id },
    });
  }

  await prisma.assessment.upsert({
    where: { id: "33333333-3333-3333-3333-333333333333" },
    update: {},
    create: {
      id: "33333333-3333-3333-3333-333333333333",
      schoolId: school.id,
      classId: klass.id,
      title: "Argumentative Essay — The Industrial Revolution",
      createdById: teacher.id,
      pasteBlocked: true,
      focusTracked: true,
      typingTracked: true,
      integrityEnabled: true,
    },
  });

  // --- Live Quiz starter content (one themed quiz per subject) ---------------
  // So a school can host a quiz out of the box without authoring first.
  // Idempotent: only seeds when the school has no quizzes yet.
  const STARTER_QUIZZES: Array<{
    title: string;
    theme: string;
    difficulty: string;
    questions: Array<{ prompt: string; choices: string[]; answerIndex: number }>;
  }> = [
    {
      title: "World Capitals",
      theme: "GEOGRAPHY",
      difficulty: "EASY",
      questions: [
        { prompt: "What is the capital of Kenya?", choices: ["Nairobi", "Lagos", "Cairo", "Accra"], answerIndex: 0 },
        { prompt: "What is the capital of Japan?", choices: ["Seoul", "Tokyo", "Beijing", "Bangkok"], answerIndex: 1 },
        { prompt: "On which continent is Egypt?", choices: ["Asia", "Europe", "Africa", "South America"], answerIndex: 2 },
        { prompt: "Which is the longest river in the world?", choices: ["Amazon", "Nile", "Yangtze", "Congo"], answerIndex: 1 },
      ],
    },
    {
      title: "Science Basics",
      theme: "SCIENCE",
      difficulty: "MEDIUM",
      questions: [
        { prompt: "What gas do plants absorb from the air?", choices: ["Oxygen", "Nitrogen", "Carbon dioxide", "Hydrogen"], answerIndex: 2 },
        { prompt: "What is the chemical symbol for water?", choices: ["WO", "H2O", "HO2", "O2"], answerIndex: 1 },
        { prompt: "Which planet is known as the Red Planet?", choices: ["Venus", "Jupiter", "Mars", "Saturn"], answerIndex: 2 },
        { prompt: "What force pulls objects toward the Earth?", choices: ["Magnetism", "Gravity", "Friction", "Tension"], answerIndex: 1 },
      ],
    },
    {
      title: "Art & Artists",
      theme: "ART",
      difficulty: "MEDIUM",
      questions: [
        { prompt: "Who painted the Mona Lisa?", choices: ["Van Gogh", "Picasso", "Leonardo da Vinci", "Monet"], answerIndex: 2 },
        { prompt: "Which colours mix to make green?", choices: ["Red + Blue", "Blue + Yellow", "Red + Yellow", "Black + White"], answerIndex: 1 },
        { prompt: "A sculpture is a work of art that is…", choices: ["Painted flat", "Three-dimensional", "A photograph", "A song"], answerIndex: 1 },
        { prompt: "Which movement is Salvador Dalí associated with?", choices: ["Surrealism", "Cubism", "Impressionism", "Baroque"], answerIndex: 0 },
      ],
    },
    {
      title: "Classic Literature",
      theme: "LITERATURE",
      difficulty: "HARD",
      questions: [
        { prompt: "Who wrote 'Romeo and Juliet'?", choices: ["Charles Dickens", "William Shakespeare", "Jane Austen", "Mark Twain"], answerIndex: 1 },
        { prompt: "'Things Fall Apart' was written by…", choices: ["Wole Soyinka", "Chinua Achebe", "Ngũgĩ wa Thiong'o", "Ben Okri"], answerIndex: 1 },
        { prompt: "What is a group of lines in a poem called?", choices: ["Chapter", "Stanza", "Verse chapter", "Paragraph"], answerIndex: 1 },
        { prompt: "Who is the author of 'Pride and Prejudice'?", choices: ["Emily Brontë", "Jane Austen", "Virginia Woolf", "George Eliot"], answerIndex: 1 },
      ],
    },
  ];
  const existingQuizzes = await prisma.liveQuiz.count({ where: { schoolId: school.id } });
  if (existingQuizzes === 0) {
    for (const q of STARTER_QUIZZES) {
      const quiz = await prisma.liveQuiz.create({
        data: { schoolId: school.id, title: q.title, theme: q.theme, difficulty: q.difficulty, createdById: teacher.id },
      });
      await prisma.liveQuizQuestion.createMany({
        data: q.questions.map((qq, i) => ({
          schoolId: school.id,
          quizId: quiz.id,
          orderIndex: i,
          prompt: qq.prompt,
          choices: qq.choices,
          answerIndex: qq.answerIndex,
        })),
      });
    }
  }

  console.log("Seeded:", { school: school.id, teacher: teacher.id, student: student.id });
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error(e);
    await prisma.$disconnect();
    process.exit(1);
  });
