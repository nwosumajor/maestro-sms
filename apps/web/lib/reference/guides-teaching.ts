import type { ModuleGuide } from "./guide-types";

// Teaching & learning — classes and the LMS, the academic year, marks and report
// cards, attendance, the timetable, examinations, CBT, integrity and games.

export const TEACHING_GUIDES: ModuleGuide[] = [
  {
    key: "academic-year",
    title: "The academic year",
    group: "Teaching & learning",
    modules: [],
    roles: [
      { role: "School administrator / principal", does: "Creates sessions and terms, dates them, sets the current term, declares holidays and the grading policy." },
      { role: "Everyone", does: "Reads the calendar shape — it decides which days are school days and which term work is filed under." },
    ],
    summary:
      "Sessions, terms, holidays and the grading policy. The CURRENT term is a pointer every register, mark and report card is filed against; moving it never alters past terms. Term dates and holidays also decide which days are school days for attendance.",
    paths: ["/academic"],
    flows: [
      {
        title: "Set up a school year",
        steps: [
          { who: "Administrator", text: "Read the school's year shape (three terms, two semesters, four quarters or trimesters), then quick-create a dated standard session, or create a session and add its terms one by one.", routes: ["GET /academic/shape", "POST /academic/sessions/standard", "POST /academic/sessions", "POST /academic/sessions/:id/terms"] },
          { who: "Administrator", text: "Correct a term's name, order or dates; remove one added by mistake.", routes: ["PUT /academic/terms/:id", "DELETE /academic/terms/:id", "PUT /academic/sessions/:id", "DELETE /academic/sessions/:id"] },
          { who: "Administrator", text: "Declare holidays — no register is due on them and they show as holidays on every attendance calendar.", routes: ["GET /academic/holidays", "POST /academic/holidays", "DELETE /academic/holidays/:id"] },
          { who: "Anyone with class read", text: "Check the calendar's health — missing dates, overlaps, no current term — before the year starts.", routes: ["GET /academic/health", "GET /academic/sessions"] },
        ],
      },
      {
        title: "Move to the next term",
        steps: [
          { who: "Administrator", text: "Advance to the next term (or the next session's first term) in one action, or point the current term at whichever term's dates contain today. Only the pointer moves; past terms, registers and results are untouched.", routes: ["POST /academic/advance-term", "POST /academic/sync-current", "PUT /academic/terms/:id/current", "PUT /academic/sessions/:id/current"] },
          { who: "System", text: "A daily sweep moves the pointer for any school that forgot; the platform operator can run it for every school.", routes: ["POST /academic/progression/run"] },
        ],
      },
      {
        title: "Grading policy",
        steps: [
          { who: "Administrator", text: "Set the letter scale and the component weights (exam, mid-term, assignment, class note — they must total 100, otherwise the default is used).", routes: ["GET /academic/grading-policy", "PUT /academic/grading-policy"] },
        ],
      },
    ],
  },
  {
    key: "lms",
    title: "Classes & learning (LMS)",
    group: "Teaching & learning",
    modules: ["lms"],
    roles: [
      { role: "Administrator", does: "Creates classes and arms, subjects and offerings, enrols pupils, assigns form and subject teachers, links guardians." },
      { role: "Teacher", does: "Creates lessons, PDF materials, videos, quizzes, assignments and forums; runs live classes; plans the term's scheme of work; grades work." },
      { role: "Head teacher / head of administration, then principal", does: "Approve learning content in two stages before pupils can see it." },
      { role: "Pupil", does: "Works through published content for the subjects they take; attempts quizzes; submits assignments; joins live classes." },
      { role: "Guardian", does: "Sees what their child sees, and a page of their child's schoolwork — to do, overdue, handed in and marked; is told when work is overdue." },
    ],
    summary:
      "Classes, enrolment, subjects and the learning content taught in them. A subject is owned by its teacher; a pupil sees only the subjects they offer (failing open where a school has approved no choices, and saying so). Nothing reaches pupils until the head teacher and then the principal approve it.",
    paths: ["/classes", "/content", "/modules", "/subjects", "/syllabus", "/live", "/my", "/guardians", "/students$", "/students/count", "/students/exited", "/students/:studentId/exit", "/students/:studentId/documents/release", "/students/:studentId/readmit", "/live-recordings", "/attempts", "/awards", "/xapi", "/users", "/promotions", "/question-banks", "/learning", "/lms-reminders", "/lms/late-policy"],
    flows: [
      {
        title: "Build classes and subjects",
        steps: [
          { who: "Administrator", text: "Create a class, or a stream's arms in one action; edit its level, next class and form teacher; delete it only while empty.", routes: ["POST /classes", "POST /classes/arms", "PUT /classes/:classId", "DELETE /classes/:classId", "GET /classes/overview"] },
          { who: "Administrator", text: "Create subjects (or copy them from the shared catalogue), then give each class its subject offerings with a teacher each, or copy one arm's set to the others.", routes: ["GET /subjects", "POST /subjects", "PUT /subjects/:subjectId", "DELETE /subjects/:subjectId", "GET /subjects/catalogue", "POST /subjects/from-catalogue", "GET /classes/:classId/subjects", "POST /classes/:classId/subjects", "POST /classes/:classId/subjects/bulk", "DELETE /classes/:classId/subjects/:subjectId", "POST /classes/:classId/subjects/copy-to-arms"] },
          { who: "Administrator", text: "Assign or remove a class teacher.", routes: ["POST /classes/:classId/teachers", "DELETE /classes/:classId/teachers/:teacherId"] },
        ],
      },
      {
        title: "Enrol pupils and link families",
        steps: [
          { who: "Administrator", text: "See who may be enrolled, enrol one or many (capacity checked once, already-enrolled skipped), and transfer, withdraw or graduate an enrolment.", routes: ["GET /classes/:classId/eligibility", "POST /classes/:classId/enrollments", "POST /classes/:classId/enrollments/bulk", "PUT /classes/:classId/enrollments/:studentId/status", "GET /classes/:classId", "GET /classes/:classId/info", "GET /classes/:classId/roster.csv"] },
          { who: "Administrator", text: "Link a parent to a child, or remove the link.", routes: ["POST /guardians", "DELETE /guardians/:parentId/:studentId"] },
          { who: "Any staff", text: "Pick pupils and staff for forms: relationship-scoped pupil lists with a true total, and a staff picker.", routes: ["GET /students", "GET /students/count", "GET /users", "GET /classes/mine"] },
        ],
      },
      {
        title: "Publish learning content",
        steps: [
          { who: "Teacher", text: "Create a lesson, PDF material, video (YouTube/Vimeo link or an uploaded MP4), quiz, assignment or forum as a DRAFT, tagged with a subject; group items into modules.", routes: ["GET /classes/:classId/content", "POST /classes/:classId/content", "PUT /content/:id", "GET /classes/:classId/modules", "POST /classes/:classId/modules", "PUT /modules/:id", "DELETE /modules/:id", "PUT /content/:id/module"] },
          { who: "Teacher", text: "Attach the file: presign, upload, confirm. The server checks the bytes arrived, fit the limit (PDF 25 MB, MP4 1.5 GB) and are the type claimed.", routes: ["POST /content/:id/upload", "POST /content/:id/upload/confirm"] },
          { who: "Teacher", text: "Submit for approval. Refused for an uploaded video until its file has arrived.", routes: ["POST /content/:id/submit"] },
          { who: "Teacher", text: "Say WHEN it is released and WHO it is for — a future release time keeps it hidden from pupils (even by link) until then, and naming pupils sets it for them alone, their parents included. Changeable at any status without re-approval; pupils added to a live item are told.", routes: ["PUT /content/:id/delivery"] },
          { who: "Teacher", text: "Make a module open in order — each pupil opens an item only once they have finished the one before (a quiz attempted, at its pass mark if one is set; an assignment handed in) — and arrange its order.", routes: ["PUT /modules/:id/order"] },
          { who: "Teacher", text: "Write a question once: import questions from the school's question banks into a quiz, save a quiz's questions into a bank (where a CBT exam can draw them), or open a bank for a subject you teach. The same banks and rules as the CBT exam hall.", routes: ["GET /question-banks", "POST /question-banks", "GET /question-banks/:id/questions", "POST /question-banks/:id/questions"] },
          { who: "Head teacher, then principal", text: "Review the queue, open the item (play the video, open the PDF) and approve, send back for revision with a comment, or reject. The principal's approval publishes it and notifies the pupils who take the subject and their guardians.", routes: ["GET /content/approvals/pending", "GET /content/:id", "POST /content/:id/review"] },
          { who: "Teacher", text: "Revision history: list, revert; clone an item or copy it to the other arms of the stream.", routes: ["GET /content/:id/revisions", "POST /content/:id/revert/:revisionId", "POST /content/:id/clone", "POST /content/:id/copy-to-arms"] },
        ],
      },
      {
        title: "Learn",
        steps: [
          { who: "Pupil", text: "See all their learning across classes, unfinished first; whether their lists are narrowed to approved subjects.", routes: ["GET /my/learning", "GET /my/subject-scope"] },
          { who: "Pupil", text: "Open an item, download its PDF, play its video, mark it complete.", routes: ["GET /content/:id", "GET /content/:id/download", "GET /content/:id/video", "POST /content/:id/complete", "DELETE /content/:id/complete"] },
          { who: "Pupil", text: "Attempt a quiz and see their own results; post in a course forum.", routes: ["POST /content/:id/quiz/attempt", "GET /content/:id/quiz/me", "GET /content/:id/forum", "POST /content/:id/forum"] },
          { who: "Pupil → teacher", text: "Submit an assignment; the teacher lists submissions and grades them; essay answers in a quiz are graded by hand.", routes: ["POST /content/:id/submission", "GET /content/:id/submission/me", "GET /content/:id/submissions", "POST /content/submissions/:id/grade", "GET /content/:id/attempts", "POST /attempts/:id/grade-essays"] },
          { who: "Pupil → teacher", text: "Answer with a FILE (a photo of handwritten work, a PDF): upload it, then hand it in with the submission — the bytes are checked then. The pupil, their parent and the subject's teacher can open it.", routes: ["POST /content/:id/submission/upload", "GET /content/submissions/:id/file"] },
          { who: "Administrator", text: "Set the school's late-work rule (percent off per day late, capped). An assignment that accepts late work uses it unless it states its own; each submission keeps the penalty that stood when handed in, and the teacher may waive it when marking. An assignment that does not accept late work refuses it after the deadline.", routes: ["GET /lms/late-policy", "PUT /lms/late-policy"] },
          { who: "Parent", text: "See one child's schoolwork — what is to do, overdue, handed in, missed or marked, with scores and feedback — computed by the same rule as the child's own list.", routes: ["GET /learning/pupils/:studentId"] },
          { who: "Teacher", text: "Topic mastery: per pupil and for the class, the share of marks earned on each scheme-of-work topic, from questions tagged with that topic. A guide to re-teaching, never a mark.", routes: ["GET /classes/:classId/mastery"] },
          { who: "System", text: "Every fifteen minutes: the \"now available\" notice for scheduled work, \"due within a day\" to pupils who have not done it, and \"overdue\" to them and their parents — each once. Teaching staff can send their school's now.", routes: ["POST /lms-reminders/run"] },
          { who: "Teacher", text: "Class progress, learning analytics and badges; xAPI statements for external tools.", routes: ["GET /classes/:classId/progress", "GET /classes/:classId/analytics", "GET /classes/:classId/awards", "POST /classes/:classId/awards", "DELETE /awards/:id", "GET /xapi/statements", "POST /xapi/statements"] },
        ],
      },
      {
        title: "Live classes and recordings",
        steps: [
          { who: "Teacher", text: "Schedule a Zoom, Meet or Jitsi session for a class and subject; edit it; see every session you can, searched and paged.", routes: ["GET /classes/:classId/live", "POST /classes/:classId/live", "PUT /live/:id", "GET /live"] },
          { who: "Pupil", text: "Join inside the join window — the join link is revealed and attendance recorded.", routes: ["POST /live/:id/join", "GET /live/:id/attendance"] },
          { who: "Teacher", text: "Attach the recording (MP4, 1.5 GB), replace it, or remove it — removal also clears the CDN's copy.", routes: ["POST /live/:id/recording/presign", "POST /live/:id/recording/confirm", "DELETE /live/:id/recording"] },
          { who: "Pupil", text: "Play the recording through a short-lived link; every play is audited.", routes: ["POST /live/:id/recording/play"] },
          { who: "System", text: "Recordings are removed at the end of the session they were taught in.", routes: ["POST /live-recordings/retention/run"] },
        ],
      },
      {
        title: "Plan the term (scheme of work)",
        steps: [
          { who: "Teacher", text: "Create or replace a term plan for an offering, copy it to the other arms, mark a week taught.", routes: ["GET /syllabus", "PUT /syllabus", "DELETE /syllabus/:id", "POST /syllabus/copy-to-arms", "PUT /syllabus/items/:id/status"] },
          { who: "Head teacher", text: "Review every plan for a term.", routes: ["GET /syllabus/term/:termId"] },
        ],
      },
      {
        title: "Year end: promotion and leavers",
        steps: [
          { who: "Administrator", text: "Stage a promotion batch (promote, retain or move each pupil); a DIFFERENT senior approves or rejects it, and approval moves the enrolments.", routes: ["GET /promotions", "POST /promotions", "GET /promotions/:id", "POST /promotions/:id/approve", "POST /promotions/:id/reject"] },
          { who: "Administrator → approver", text: "Raise a pupil's exit (the approver first sees classes, money owed and anything already closed), approve it, release or withhold their academic documents, or re-admit.", routes: ["GET /students/:studentId/exit/preview", "POST /students/:studentId/exit", "POST /students/:studentId/documents/release", "POST /students/:studentId/readmit", "GET /students/exited", "PUT /students/exited/retention"] },
        ],
      },
      {
        title: "From LMS scores to report-card marks",
        steps: [
          { who: "Teacher", text: "See the aggregated LMS scores for a class, subject and term as suggested continuous-assessment marks, then apply them into the gradebook as DRAFT — nothing is written until you apply.", routes: ["GET /classes/:classId/lms-grades", "POST /classes/:classId/lms-grades/apply"] },
        ],
      },
    ],
    rules: [
      "Content is visible to pupils only once PUBLISHED, and only for subjects they offer; untagged content reaches the whole class.",
      "Files: PDF materials up to 25 MB; MP4 videos and recordings up to 1.5 GB. Every upload is checked on arrival; an unfinished upload is removed after 24 hours.",
      "Recordings are removed at the end of the academic session they were taught in.",
    ],
  },
  {
    key: "gradebook",
    title: "Marks, results & report cards",
    group: "Teaching & learning",
    modules: ["gradebook"],
    roles: [
      { role: "Teacher", does: "Records marks per component, writes the class-teacher remark, rates skills and behaviour." },
      { role: "Head teacher, then principal", does: "Approve a term's results for publication." },
      { role: "Principal / school administrator", does: "Writes the head's remark (it carries their name and the attestation)." },
      { role: "Pupil / guardian", does: "See published results and report cards; choose electives where the school opens selection." },
    ],
    summary:
      "Term-weighted marks (exam, mid-term, assignment, class note), class positions on published results only, session-weighted annual reports, and the gridded report card with a public verification code.",
    paths: ["/grades", "/term-results", "/subject-selections", "/submissions", "/reportcards", "/public/report-card"],
    flows: [
      {
        title: "Record and publish a term's results",
        steps: [
          { who: "Teacher", text: "Open the roster for a class, subject and term and record marks; saving sends only the components changed.", routes: ["GET /term-results/roster", "POST /term-results"] },
          { who: "Teacher", text: "Request publication — it goes to the head teacher, then the principal; the principal's approval publishes the results and notifies pupils and guardians (\"Results published\").", routes: ["POST /term-results/publish"] },
          { who: "Leadership", text: "The broadsheet and result analytics.", routes: ["GET /term-results/broadsheet", "GET /term-results/analytics"] },
        ],
      },
      {
        title: "Report cards",
        steps: [
          { who: "Teacher", text: "Write the class-teacher remark and rate the twenty traits; see which pupils still need rating.", routes: ["GET /reportcards/:studentId/remarks", "PUT /reportcards/:studentId/remarks/class-teacher", "GET /reportcards/:studentId/traits", "PUT /reportcards/:studentId/traits", "GET /reportcards/classes/:classId/traits"] },
          { who: "Principal / administrator", text: "Write the head's remark — the card then carries a named attestation, the date and a verification QR.", routes: ["PUT /reportcards/:studentId/remarks/head"] },
          { who: "Staff / family", text: "Generate the card (filed into the Document Vault, guardians notified once the file exists), or download the term scoresheet and the whole-session report.", routes: ["POST /reportcards/:studentId/generate", "GET /term-results/report/:studentId/:sessionId", "GET /term-results/report/:studentId/:sessionId/:termId/pdf", "GET /term-results/report/:studentId/:sessionId/session-pdf"] },
          { who: "Anyone with the card", text: "Verify a card by its school and code — the public page shows the marks to compare.", routes: ["GET /public/report-card/verify/:slug/:code"] },
        ],
      },
      {
        title: "Pupils' own results and electives",
        steps: [
          { who: "Pupil / guardian", text: "See published marks, bounded to the current period.", routes: ["GET /grades/mine"] },
          { who: "Pupil → teacher", text: "Choose electives; a teacher approves the choice.", routes: ["GET /subject-selections/options", "POST /subject-selections", "GET /subject-selections", "POST /subject-selections/:id/review"] },
          { who: "Teacher", text: "Grade an assessment submission.", routes: ["GET /submissions/:submissionId/grade", "POST /submissions/:submissionId/grade"] },
        ],
      },
    ],
    rules: [
      "Score entry works OFFLINE: a queued mark carries `expected` (what each changed component was on the device) and is REFUSED with a 409 naming both values if that component changed meanwhile — never last-writer-wins. Publishing is blocked on the device while marks wait to sync.",
      "Positions and averages count PUBLISHED results only.",
      "Record CBT grades before a term is published: a mark written onto a published result sends it back to draft until re-approved.",
    ],
  },
  {
    key: "attendance",
    title: "Attendance",
    group: "Teaching & learning",
    modules: ["attendance"],
    roles: [
      { role: "Form teacher (and school administrator as cover)", does: "Takes the daily register for their own class." },
      { role: "Head teacher / principal", does: "Chase missing registers; approve corrections older than 7 days." },
      { role: "Principal / school administrator", does: "Set the school day (resumption times, grace) and the reminder hour." },
      { role: "Pupil / guardian", does: "See the pupil's month calendar and totals; guardians are told of absence or lateness." },
    ],
    summary:
      "The daily class register, the month calendars (pupil, class, whole school), the school day, the afternoon reminder for registers not taken, and the rules that keep a register evidence: direct correction for 7 days, approval after that, locked once a term ends.",
    paths: ["/attendance", "/classes/:classId/attendance", "/students/:studentId/attendance"],
    flows: [
      {
        title: "Take the register",
        steps: [
          { who: "Form teacher", text: "Open today's roll (the day's on-roll pupils), mark the exceptions, save. Guardians of absent or late pupils are notified.", routes: ["GET /classes/:classId/attendance/roll", "GET /classes/:classId/attendance", "POST /classes/:classId/attendance"] },
          { who: "Form teacher", text: "Correct a past day: up to 7 days directly; older, in the current term, the correction becomes an approval for a different senior; an ended term is locked.", routes: ["GET /attendance/term-lock", "POST /classes/:classId/attendance"] },
        ],
      },
      {
        title: "See it day by day",
        steps: [
          { who: "Pupil, guardian, teacher, leadership", text: "A pupil's month — green present, yellow late, red absent, blue excused, grey for a school day nobody recorded — plus the compiled month/term/session totals and the day log.", routes: ["GET /students/:studentId/attendance/calendar", "GET /students/:studentId/attendance/compiled", "GET /students/:studentId/attendance/summary", "GET /students/:studentId/attendance"] },
          { who: "Teacher", text: "A class's month — the register sheet, with a grey column for every register not taken.", routes: ["GET /classes/:classId/attendance/month"] },
          { who: "Leadership", text: "Every class against every school day, missed registers counted; the class-by-class overview and today's outstanding registers.", routes: ["GET /attendance/school-month", "GET /attendance/by-class", "GET /attendance/registers", "GET /attendance/terms"] },
        ],
      },
      {
        title: "The school day and reminders",
        steps: [
          { who: "Principal / administrator", text: "Set pupil and staff resumption times and the grace (on the school's own clock). A gate scan after resumption + grace marks a pupil late with the time; a staff clock-in after the staff time + grace is late.", routes: ["GET /attendance/school-day", "PUT /attendance/school-day"] },
          { who: "Principal / administrator", text: "Set the local hour the afternoon reminder runs.", routes: ["GET /attendance/reminder-hour", "PUT /attendance/reminder-hour"] },
          { who: "System / any register-taker", text: "Remind each form teacher once whose register is still outstanding (this school only when pressed); refresh the term rollups.", routes: ["POST /attendance/register-reminder/run", "POST /attendance/rollup/refresh"] },
        ],
      },
    ],
    rules: [
      "Works OFFLINE: a register taken without a connection is kept on the device and sent when it returns (once — the send carries an Idempotency-Key). The class roll is kept for the day when the register is opened while connected. A register older than seven days arrives as a correction for a senior to approve, as online.",
      "Only the class's named supervisor (plus a school administrator as cover) takes its register.",
      "A day nobody recorded is counted beside the attendance figure, never inside it.",
      "Days follow the school's own calendar and week — holidays and days outside term owe no register.",
    ],
  },
  {
    key: "timetable",
    title: "Timetable & cover",
    group: "Teaching & learning",
    modules: ["timetable"],
    roles: [
      { role: "Administrator", does: "Defines periods and rooms, places lessons or generates the timetable, records teacher availability, assigns cover." },
      { role: "Teacher / pupil / guardian", does: "See their own week; teachers see their cover duties." },
    ],
    summary:
      "Periods, rooms and the weekly lesson grid with double-booking refused, an automatic generator over lesson quotas, teacher availability and room constraints, and cover for teachers on approved leave.",
    paths: ["/timetable"],
    flows: [
      {
        title: "Build the timetable",
        steps: [
          { who: "Administrator", text: "Define periods (or generate a day of them) and rooms.", routes: ["GET /timetable/periods", "POST /timetable/periods", "PATCH /timetable/periods/:id", "DELETE /timetable/periods/:id", "POST /timetable/periods/generate", "GET /timetable/rooms", "POST /timetable/rooms", "PATCH /timetable/rooms/:id", "DELETE /timetable/rooms/:id"] },
          { who: "Administrator", text: "Record when each teacher cannot teach.", routes: ["GET /timetable/availability", "PUT /timetable/availability/:teacherId"] },
          { who: "Administrator", text: "Place lessons by hand (a clash with a teacher, room or class is refused), or generate the grid from each offering's weekly quota — already-placed lessons are kept and reported.", routes: ["GET /timetable/entries", "POST /timetable/entries", "PATCH /timetable/entries/:id", "DELETE /timetable/entries/:id", "POST /timetable/generate", "GET /timetable/unstaffed", "GET /timetable/load"] },
          { who: "Anyone", text: "See a class's week, the whole grid by class, teacher or room; export or print it.", routes: ["GET /timetable/classes/:classId", "GET /timetable/view", "GET /timetable/export.csv", "GET /timetable/print.pdf"] },
        ],
      },
      {
        title: "Cover an absent teacher",
        steps: [
          { who: "Administrator", text: "List every dated lesson whose teacher is on approved leave in a window; assign a reliever (self-cover and double-booking refused) — the reliever is notified.", routes: ["GET /timetable/cover", "POST /timetable/cover", "DELETE /timetable/cover/:id"] },
          { who: "Teacher", text: "See your own cover duties.", routes: ["GET /timetable/cover/mine"] },
        ],
      },
    ],
  },
  {
    key: "exams",
    title: "Exam logistics",
    group: "Teaching & learning",
    modules: [],
    roles: [
      { role: "Exams officer (exam.manage)", does: "Schedules sittings in halls, seats classes, rosters invigilators, records attendance." },
      { role: "Head teacher, then principal", does: "Approve the term's exam schedule." },
      { role: "Pupil / guardian / teacher", does: "See their own hall, time and seat, or their invigilation duties." },
    ],
    summary:
      "Physical examinations: dated sittings in halls, automatic seating with capacity enforced, invigilator rosters, exam-day attendance and hall packs, and an approval before the schedule is released.",
    paths: ["/exams"],
    flows: [
      {
        title: "Schedule and release the exams",
        steps: [
          { who: "Exams officer", text: "Create a term schedule, add sittings (hall, date, time), edit or remove them; clashes are detected.", routes: ["GET /exams/schedules", "POST /exams/schedules", "GET /exams", "POST /exams", "PATCH /exams/:id", "DELETE /exams/:id", "GET /exams/day"] },
          { who: "Exams officer", text: "Seat a whole class 1..N (capacity enforced) or a whole schedule; adjust seats.", routes: ["POST /exams/:id/seat", "GET /exams/:id/seats", "POST /exams/:id/seats", "POST /exams/schedules/:id/seat"] },
          { who: "Exams officer", text: "Roster invigilators (staff only; each is notified).", routes: ["GET /exams/:id/invigilators", "POST /exams/:id/invigilators", "DELETE /exams/:id/invigilators/:staffId"] },
          { who: "Exams officer → head teacher → principal", text: "Submit the schedule for approval; once approved it is released to pupils and families.", routes: ["POST /exams/schedules/:id/submit", "POST /exams/:id/release"] },
        ],
      },
      {
        title: "On the day",
        steps: [
          { who: "Invigilator / exams officer", text: "Record who sat, print the attendance sheet.", routes: ["GET /exams/:id/attendance", "POST /exams/:id/attendance", "GET /exams/:id/attendance.pdf"] },
          { who: "Pupil / guardian / teacher", text: "Own hall, time and seat — only once the schedule is approved (a sitting in no schedule: once seated); pupils and guardians are notified on approval. Invigilators see their duties at once.", routes: ["GET /exams/mine", "GET /exams/invigilations/mine"] },
        ],
      },
    ],
  },
  {
    key: "cbt",
    title: "CBT exam hall",
    group: "Teaching & learning",
    modules: ["cbt"],
    roles: [
      { role: "Teacher (cbt.manage)", does: "Builds question banks and timed exams, marks theory answers anonymously, records grades." },
      { role: "Reviewer", does: "Approves publication (single stage, not the author); the principal releases answers." },
      { role: "Pupil", does: "Sits the exam on a server-controlled clock." },
    ],
    summary:
      "Computer-based tests: banks of objective and theory questions, timed exams that sample questions per sitting, answer keys withheld until a sitting closes, anonymous human marking of theory, and recording into the gradebook.",
    paths: ["/cbt"],
    rules: [
      "Works OFFLINE once started: answers are kept on the pupil's device and sent in one batch to POST /cbt/sittings/:id/sync. Only answers GIVEN by the deadline count, the newest per question wins, the batch must arrive within eight hours of the end, a marked theory answer is not changed, and a paper the clock closed is re-scored. Late arrivals show as “sent late (offline)” on Results — a fact, never a penalty. The answer key never leaves the server.",
    ],
    flows: [
      { title: "Answers given offline", steps: [{ who: "Student", text: "Keeps answering after the connection drops; the exam room keeps each answer on the device and sends the unconfirmed ones in one batch when it can. A paper that ends with no connection is closed on the device and sent with its submission.", routes: ["POST /cbt/sittings/:id/sync"] }] },
      {
        title: "Author and publish",
        steps: [
          { who: "Teacher", text: "Create a bank under a subject (rename or move it later), add and edit questions.", routes: ["GET /cbt/authoring-options", "GET /cbt/banks", "POST /cbt/banks", "PUT /cbt/banks/:id", "GET /cbt/banks/:id/availability", "GET /cbt/banks/:id/questions", "POST /cbt/banks/:id/questions", "PUT /cbt/questions/:id", "DELETE /cbt/questions/:id"] },
          { who: "Teacher → reviewer", text: "Create a timed exam and request publication; a reviewer who is not the requester approves.", routes: ["POST /cbt/exams", "GET /cbt/exams/all", "POST /cbt/exams/:id/request-publish", "PUT /cbt/exams/:id/status", "GET /cbt/exams/:id/paper.pdf"] },
        ],
      },
      {
        title: "Sit",
        steps: [
          { who: "Pupil", text: "See available exams, start a sitting (the clock is the server's), answer objective and theory questions (each saves), report focus events, submit — or the sitting submits itself at time.", routes: ["GET /cbt/exams", "POST /cbt/exams/:id/start", "GET /cbt/sittings/:id", "POST /cbt/sittings/:id/answer", "POST /cbt/sittings/:id/answer-theory", "POST /cbt/sittings/:id/integrity", "POST /cbt/sittings/:id/submit"] },
        ],
      },
      {
        title: "Mark, release and record",
        steps: [
          { who: "Teacher", text: "Mark theory answers without seeing whose script it is; follow progress; read results and integrity signals.", routes: ["GET /cbt/exams/:id/marking", "GET /cbt/exams/:id/marking/progress", "POST /cbt/marking/:answerId", "GET /cbt/exams/:id/results", "GET /cbt/exams/:id/integrity"] },
          { who: "Teacher → principal", text: "Request the answer release (the principal gates it); print the answer key.", routes: ["POST /cbt/exams/:id/request-answer-release", "GET /cbt/exams/:id/answer-key.pdf"] },
          { who: "Teacher", text: "Record the scores as the exam component in the gradebook — BEFORE the term is published.", routes: ["POST /cbt/exams/:id/record-grades"] },
        ],
      },
    ],
  },
  {
    key: "integrity",
    title: "Assessment integrity",
    group: "Teaching & learning",
    modules: ["integrity"],
    roles: [
      { role: "Teacher", does: "Sets assessments, reads integrity reports, grants accessibility exemptions, decides what a signal means." },
      { role: "Pupil", does: "Takes the assessment; autosaves are kept as drafts." },
    ],
    summary:
      "Written assessments with paste, focus and typing signals and similarity checks — SIGNALS for a teacher's judgement, never a verdict or a penalty. Consent-gated, retention-bounded, with exemptions for assistive technology.",
    paths: ["/assessments", "/integrity"],
    flows: [
      {
        title: "Set and take an assessment",
        steps: [
          { who: "Teacher", text: "Create or edit an assessment with its integrity settings.", routes: ["GET /assessments", "POST /assessments", "PUT /assessments/:assessmentId"] },
          { who: "Pupil", text: "Open, start, autosave, upload a file (presign → confirm), submit; the browser posts signals as they happen.", routes: ["GET /assessments/:assessmentId/take", "POST /assessments/:assessmentId/submissions/:submissionId/start", "POST /assessments/:assessmentId/submissions/:submissionId/autosave", "POST /assessments/:assessmentId/submissions/:submissionId/file/presign", "POST /assessments/:assessmentId/submissions/:submissionId/file/confirm", "GET /assessments/:assessmentId/submissions/:submissionId/file", "POST /assessments/:assessmentId/submissions/:submissionId/signals", "POST /assessments/:assessmentId/submissions/:submissionId/submit"] },
          { who: "Teacher", text: "Read the submissions and each one's integrity report — flags with evidence — and decide.", routes: ["GET /assessments/:assessmentId/submissions", "GET /assessments/:assessmentId/submissions/:submissionId/integrity-report"] },
        ],
      },
      {
        title: "Exemptions and retention",
        steps: [
          { who: "Teacher", text: "Grant or remove an exemption for a pupil using assistive technology.", routes: ["GET /integrity/exemptions", "POST /integrity/exemptions", "DELETE /integrity/exemptions/:id"] },
          { who: "System", text: "Telemetry on minors is purged after the school's retention period.", routes: ["POST /integrity/retention/run", "GET /integrity/retention/runs"] },
        ],
      },
    ],
  },
  {
    key: "games",
    title: "Games",
    group: "Teaching & learning",
    modules: ["games"],
    roles: [
      { role: "Pupil", does: "Plays duels, rings, races, chess and checkers; enters leagues and the cross-school arena (with consent)." },
      { role: "Teacher", does: "Hosts Live Quiz, Hangman and Typing Races; opens class races." },
      { role: "School administrator", does: "Configures games for the school; enrols it in the cross-school arena." },
    ],
    summary:
      "Dead & Wounded number-guessing modes, classroom games (Live Quiz, Typing Race, Hangman, Chess, Checkers) and competitions. Scoring and turn order are server-authoritative; games only ever produce points and practice — never a grade or a record.",
    paths: ["/games", "/game-settings", "/rings", "/races", "/race-tournaments", "/competitions", "/ultimate", "/quizzes", "/quiz-sessions", "/typing-races", "/hangman", "/chess", "/checkers"],
    flows: [
      {
        title: "Dead & Wounded — duels, rings and races",
        steps: [
          { who: "Pupil", text: "Open a duel or join an open one; each player sets a secret (N distinct digits, checked by the server); guess in turn until one cracks the other's; forfeit, cancel or end.", routes: ["GET /games/open", "POST /games", "POST /games/:id/join", "POST /games/:id/secret", "POST /games/:id/guess", "GET /games/:id", "POST /games/:id/forfeit", "POST /games/:id/cancel", "POST /games/:id/end"] },
          { who: "Pupil", text: "Elimination ring: join, set a secret, start; a cracked player is eliminated and the cracker inherits their history; turns time out.", routes: ["POST /rings", "POST /rings/:id/join", "POST /rings/:id/secret", "POST /rings/:id/start", "POST /rings/:id/guess", "POST /rings/:id/timeout", "POST /rings/:id/forfeit", "POST /rings/:id/end", "GET /rings/:id"] },
          { who: "Teacher → pupils", text: "Class race: a teacher opens it for their class; pupils join and race to crack one shared target (each sees only their own guesses).", routes: ["GET /races", "POST /races", "POST /races/:id/join", "POST /races/:id/start", "POST /races/:id/guess", "POST /races/:id/end", "GET /races/:id", "POST /race-tournaments", "GET /race-tournaments/:id"] },
          { who: "Organiser", text: "Leagues and knockouts: create, start, sweep overdue matches, cancel; standings update as matches finish.", routes: ["GET /competitions", "POST /competitions", "GET /competitions/:id", "POST /competitions/:id/start", "POST /competitions/:id/sweep", "POST /competitions/:id/cancel"] },
        ],
      },
      {
        title: "Classroom games",
        steps: [
          { who: "Teacher", text: "Live Quiz: author a quiz, run a session — pupils join and answer, the teacher moves to the next question and ends it.", routes: ["GET /quizzes", "POST /quizzes", "GET /quizzes/:id", "PUT /quizzes/:id", "DELETE /quizzes/:id", "GET /quiz-sessions", "POST /quiz-sessions", "GET /quiz-sessions/:id", "POST /quiz-sessions/:id/join", "POST /quiz-sessions/:id/answer", "POST /quiz-sessions/:id/next", "POST /quiz-sessions/:id/end"] },
          { who: "Teacher", text: "Typing Race (WPM computed by the server) and Hangman for the class.", routes: ["GET /typing-races", "POST /typing-races", "GET /typing-races/:id", "POST /typing-races/:id/join", "POST /typing-races/:id/start", "POST /typing-races/:id/progress", "POST /typing-races/:id/end", "GET /hangman", "POST /hangman", "GET /hangman/:id", "POST /hangman/:id/join", "POST /hangman/:id/start", "POST /hangman/:id/guess", "POST /hangman/:id/end"] },
          { who: "Pupil", text: "Chess and checkers duels: open or join, move, resign, claim a win on time.", routes: ["GET /chess", "POST /chess", "GET /chess/:id", "POST /chess/:id/join", "POST /chess/:id/move", "POST /chess/:id/resign", "POST /chess/:id/claim-time", "GET /checkers", "POST /checkers", "GET /checkers/:id", "POST /checkers/:id/join", "POST /checkers/:id/move", "POST /checkers/:id/resign", "POST /checkers/:id/claim-time"] },
        ],
      },
      {
        title: "The cross-school Ultimate arena",
        steps: [
          { who: "School administrator → guardian", text: "Enrol the school in an arena competition; a guardian consents for their child. Only a handle, the school's name and scores cross schools — never a pupil's name.", routes: ["GET /ultimate/competitions", "POST /ultimate/competitions/:id/enroll", "PUT /ultimate/consent"] },
          { who: "Pupil", text: "Enter with a handle, guess, follow the cross-school leaderboard.", routes: ["POST /ultimate/competitions/:id/enter", "POST /ultimate/competitions/:id/guess", "GET /ultimate/competitions/:id/leaderboard", "GET /ultimate/competitions/:id/me"] },
          { who: "Platform owner", text: "Create or cancel an arena competition.", routes: ["POST /ultimate/competitions", "POST /ultimate/competitions/:id/cancel"] },
        ],
      },
      {
        title: "School settings",
        steps: [
          { who: "School administrator", text: "Turn games on or off and set difficulty, race rate-limits, ring turn limits and league windows.", routes: ["GET /game-settings", "PUT /game-settings"] },
        ],
      },
    ],
    rules: ["Live views also stream over the /ws/watch socket (see API.md); secrets never leave the server."],
  },
];
