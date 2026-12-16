import type { ModuleGuide } from "./guide-types";

// People & communication — staff (HR, leave, payroll, attendance, recruitment),
// the approval engine, messaging and the calendar, announcements and
// notifications, parent meetings, and the engagement tools.

export const PEOPLE_GUIDES: ModuleGuide[] = [
  {
    key: "hr",
    title: "HR, payroll & staff attendance",
    group: "People & communication",
    modules: ["hr"],
    roles: [
      { role: "HR clerk / HR manager", does: "Employment records, leave types, duty rosters, documents, training, checklists, recruitment, exits." },
      { role: "Payroll runner (hr.payroll.run)", does: "Creates payroll runs; a different person finalises." },
      { role: "Salary approver (hr.salary.approve)", does: "The second signature on salary changes, loans, employment changes and exits." },
      { role: "Every member of staff (hr.self)", does: "Own profile, leave, payslips, loans, appraisals, clock-in and clock-out, own attendance calendar." },
    ],
    summary:
      "Employment records with encrypted salaries (every read audited), maker-checker on all pay, payroll by country pack (Nigeria and the UK; refused elsewhere), payslips as snapshots, leave through the staged approval chain, staff attendance as a clock-in/clock-out span closed each evening, recruitment with the public careers page, and exits settled rather than deleted.",
    paths: ["/hr", "/public/careers", "/public/biometric"],
    flows: [
      {
        title: "Employment records",
        steps: [
          { who: "HR", text: "The staff register, one record, its pay components and the org chart; analytics. An edit never changes title, grade, contract end or exit (those are two-person flows), and nobody edits their own record. Every allowance or deduction, added or removed, is a request a second person (salary approver — never the requester or the employee) decides.", routes: ["GET /hr/employees", "GET /hr/employees/:userId", "PUT /hr/employees/:userId", "GET /hr/employees/:userId/components", "POST /hr/employees/:userId/components", "DELETE /hr/components/:id", "POST /hr/components/:id/decide", "GET /hr/org", "GET /hr/analytics"] },
          { who: "HR → approver", text: "Salary change: requested (password re-confirmed), approved by a different person; the request history IS the salary history.", routes: ["POST /hr/salary/employees/:employeeId/changes", "GET /hr/salary/changes", "POST /hr/salary/changes/:id/decide"] },
          { who: "HR → approver", text: "Employment changes (confirmation, promotion, renewal) under maker-checker; official letters.", routes: ["GET /hr/employment/changes", "POST /hr/employment/changes", "POST /hr/employment/changes/:id/decide", "GET /hr/letters/:userId/pdf"] },
          { who: "HR", text: "Staff documents (with expiry reminders), training, onboarding/offboarding checklists, appraisals and disciplinary files.", routes: ["GET /hr/staff/documents", "POST /hr/staff/:userId/documents", "POST /hr/staff/documents/reminders/run", "GET /hr/staff/training", "POST /hr/staff/:userId/training", "GET /hr/staff/checklists", "POST /hr/staff/:userId/checklists", "POST /hr/staff/checklist-items/:itemId/toggle", "GET /hr/appraisals", "POST /hr/staff/:userId/appraisals", "PUT /hr/appraisals/:id", "POST /hr/appraisals/:id/submit", "GET /hr/disciplinary", "POST /hr/staff/:userId/disciplinary", "POST /hr/disciplinary/:id/entries", "POST /hr/disciplinary/:id/status"] },
        ],
      },
      {
        title: "Leave and duties",
        steps: [
          { who: "Staff member", text: "Apply for leave (a sick note can be attached), see balances and requests; the request travels head → HR manager → principal and the balance updates on approval.", routes: ["GET /hr/leave/types", "GET /hr/leave/balances/me", "POST /hr/leave/requests", "GET /hr/leave/requests/me", "GET /hr/leave/calendar"] },
          { who: "HR manager", text: "Leave types and every request.", routes: ["POST /hr/leave/types", "PUT /hr/leave/types/:id", "GET /hr/leave/requests"] },
          { who: "HR", text: "Duty rosters for non-timetabled staff; staff see their own.", routes: ["GET /hr/duty", "POST /hr/duty", "DELETE /hr/duty/:id", "GET /hr/duty/me"] },
        ],
      },
      {
        title: "Staff attendance",
        steps: [
          { who: "Staff member", text: "Clock in with the code on the school's display and clock out on leaving; late = after the staff resumption time + grace. See your own records and month calendar.", routes: ["POST /hr/attendance/clock-in", "POST /hr/attendance/clock-out", "GET /hr/attendance/me", "GET /hr/attendance/me/calendar"] },
          { who: "Gate display", text: "Show the rotating code (and nothing else).", routes: ["GET /hr/attendance/kiosk/code"] },
          { who: "HR", text: "Kiosk settings (window, network), biometric devices and enrolments; devices post signed events.", routes: ["GET /hr/attendance/kiosk", "PUT /hr/attendance/kiosk", "GET /hr/attendance/devices", "POST /hr/attendance/devices", "DELETE /hr/attendance/devices/:id", "GET /hr/attendance/enrollments", "POST /hr/attendance/enrollments", "DELETE /hr/attendance/enrollments/:id", "POST /public/biometric/:slug/events"] },
          { who: "HR", text: "The day's register, the monthly summary, one person's history and month; correct a mark (older than 7 days needs a senior's approval; nobody marks their own).", routes: ["GET /hr/attendance/register/:date", "GET /hr/attendance/summary", "GET /hr/attendance/staff/:userId", "GET /hr/attendance/staff/:userId/calendar", "POST /hr/attendance/mark"] },
          { who: "System", text: "Each evening on the school's clock: no clock-in → absent, approved leave → on leave.", routes: ["POST /hr/attendance/day-close/run"] },
        ],
      },
      {
        title: "Payroll",
        steps: [
          { who: "Payroll runner → a different finaliser", text: "Create a run (country statutory deductions and loan recoveries computed; refused for a country with no pack), finalise it.", routes: ["GET /hr/payroll/runs", "POST /hr/payroll/runs", "GET /hr/payroll/runs/:id", "POST /hr/payroll/runs/:id/finalize"] },
          { who: "Payroll runner", text: "Bank export, statutory remittance schedules, payslips.", routes: ["GET /hr/payroll/runs/:id/bank-export", "GET /hr/payroll/runs/:id/remittance", "GET /hr/payroll/remittance-schedules", "GET /hr/payroll/runs/:id/payslips", "GET /hr/payroll/runs/:id/payslips/:userId/pdf"] },
          { who: "Staff member", text: "Own payslips; request a loan (approved by a different person).", routes: ["GET /hr/payroll/me/payslips", "GET /hr/payroll/me/payslips/:runId/pdf", "POST /hr/loans", "GET /hr/loans/me", "GET /hr/loans", "POST /hr/loans/:id/decide"] },
        ],
      },
      {
        title: "Recruitment",
        steps: [
          { who: "HR", text: "Open a vacancy (published on the public careers page), add applicants, move them through the stages.", routes: ["GET /hr/recruitment/requisitions", "POST /hr/recruitment/requisitions", "POST /hr/recruitment/requisitions/:id/status", "POST /hr/recruitment/requisitions/:id/applicants", "GET /hr/recruitment/applicants", "POST /hr/recruitment/applicants/:id/stage", "GET /hr/recruitment/applicants/:id/cv"] },
          { who: "Candidate (public)", text: "Find openings and apply with a PDF CV (5 MB).", routes: ["GET /public/careers", "GET /public/careers/:slug", "POST /public/careers/:slug/apply"] },
          { who: "HR", text: "Convert a hire into a staff account and employment record (their CV is filed with it).", routes: ["POST /hr/recruitment/applicants/:id/convert"] },
        ],
      },
      {
        title: "Exits and self-service",
        steps: [
          { who: "HR → approver", text: "Raise an exit: the final settlement (pro-rata pay + unused leave − loans) is approved by a different person; access is revoked when it falls due.", routes: ["GET /hr/exits", "POST /hr/exits", "POST /hr/exits/:id/decide", "POST /hr/exits/revoke-elapsed", "GET /hr/staff/:userId/handover"] },
          { who: "Staff member", text: "Own profile, appraisals (acknowledge), data export and erasure of self-service fields.", routes: ["GET /hr/me", "PUT /hr/me", "GET /hr/appraisals/me", "POST /hr/appraisals/:id/acknowledge", "GET /hr/me/export", "POST /hr/me/erase-personal"] },
        ],
      },
    ],
    rules: [
      "Clock-in works OFFLINE: the kiosk display keeps the next eight hours of codes in memory (GET /hr/attendance/kiosk/codes, audited) and a clock-in recorded offline is checked against the code for the moment it CLAIMS, so it stays proof of presence. It replaces the evening sweep's automatic absence if it syncs after 19:00.",
      "A candidate who is not hired has their CV removed 6 months after being turned down.",
      "Payroll is implemented for Nigeria and the UK (England, Wales, Northern Ireland); elsewhere a run is refused rather than computed with the wrong rules.",
    ],
  },
  {
    key: "approvals",
    title: "Approvals",
    group: "People & communication",
    modules: ["workflow"],
    roles: [
      { role: "Any staff (workflow.create)", does: "Raises a request and attaches its evidence." },
      { role: "Stage approvers", does: "Decide their stage — head, HR manager, principal; each stage a different person, never the initiator." },
      { role: "Board", does: "May veto." },
    ],
    summary:
      "The internal approval engine behind leave, staff requests, purchases, fee runs, results, content and more: ordered stages, separation of duties enforced, an immutable trail, and up to five attached files per request (sick notes readable only by those deciding).",
    paths: ["/workflows", "/approvals"],
    flows: [
      {
        title: "Raise, decide, finish",
        steps: [
          { who: "Staff member", text: "See who would approve, raise a request as a draft, attach evidence (PDF/JPEG/PNG, 10 MB each, up to 5; only while a draft or sent back), submit it.", routes: ["GET /workflows/approvers", "POST /workflows", "POST /workflows/:id/attachments/presign", "POST /workflows/:id/attachments/confirm", "DELETE /workflows/:id/attachments/:attachmentId", "POST /workflows/:id/submit"] },
          { who: "Stage approver", text: "See what is waiting at your stage, open the request and its files, approve, reject or send back for revision.", routes: ["GET /approvals/pending", "GET /workflows", "GET /workflows/:id", "GET /workflows/:id/attachments/:attachmentId/url", "POST /workflows/:id/review"] },
          { who: "Board", text: "Veto a request.", routes: ["POST /workflows/:id/veto"] },
        ],
      },
    ],
    rules: ["Attachments are kept for 6 years after the decision, then removed (the entry stays, marked removed)."],
  },
  {
    key: "communication",
    title: "Messages, calendar, announcements & notifications",
    group: "People & communication",
    modules: ["messaging", "calendar"],
    roles: [
      { role: "Everyone", does: "Messages staff, reads the calendar and announcements, manages their own notifications." },
      { role: "Staff with announcement.manage / event.write", does: "Announce and publish events." },
    ],
    summary:
      "Two-way message threads (families and pupils may only message staff), the school calendar (everyone or staff-only), announcements, and the notification inbox with per-person channel choices — email, SMS and WhatsApp — where SMS and WhatsApp spend message credits only once delivery is confirmed.",
    paths: ["/messages", "/events", "/calendar", "/announcements", "/notifications"],
    flows: [
      {
        title: "Message and announce",
        steps: [
          { who: "Anyone", text: "Start a thread with a contact, reply, search; new messages notify the recipient.", routes: ["GET /messages/contacts", "POST /messages/threads", "GET /messages/threads", "GET /messages/threads/:id", "POST /messages/threads/:id/reply", "GET /messages/search"] },
          { who: "Staff", text: "Publish, correct or remove a calendar event (all, or staff only) — a change or removal by its creator or the school's leadership only; announce to the school.", routes: ["GET /events", "POST /events", "PUT /events/:id", "DELETE /events/:id", "GET /calendar/month", "GET /announcements", "POST /announcements", "DELETE /announcements/:id"] },
        ],
      },
      {
        title: "Notifications",
        steps: [
          { who: "Anyone", text: "The inbox: read one or all.", routes: ["GET /notifications", "POST /notifications/:id/read", "POST /notifications/read-all"] },
          { who: "Anyone", text: "Choose channels and mute categories (essential notices ignore a mute, never a switched-off channel); phone number and language.", routes: ["GET /notifications/me/preferences", "PUT /notifications/me/preferences", "GET /notifications/me/phone", "PUT /notifications/me/phone", "GET /notifications/me/language", "PUT /notifications/me/language"] },
          { who: "Staff", text: "Send a notification; see deliveries that failed and why; re-send stranded ones.", routes: ["POST /notifications", "GET /notifications/deliveries/problems", "POST /notifications/deliveries/recovery/run"] },
        ],
      },
    ],
  },
  {
    key: "meetings",
    title: "Parent–teacher meetings",
    group: "People & communication",
    modules: [],
    roles: [
      { role: "Teacher / host", does: "Opens slots, answers meeting requests." },
      { role: "Guardian", does: "Books a slot for their own child, or requests a meeting." },
    ],
    summary: "Slots booked by guardians for their own children with capacity claimed in one transaction, meeting requests a host decides, and notices to both parties on every booking and cancellation.",
    paths: ["/meetings"],
    flows: [
      {
        title: "Book a meeting",
        steps: [
          { who: "Host", text: "Open slots for an audience; see your own; withdraw an unbooked one.", routes: ["GET /meetings/audiences", "POST /meetings/slots", "GET /meetings/slots/mine", "DELETE /meetings/slots/:id"] },
          { who: "Guardian", text: "See open slots and book one for your child (a full slot is refused); see and cancel your bookings.", routes: ["GET /meetings/slots/open", "POST /meetings/bookings", "GET /meetings/bookings/mine", "DELETE /meetings/bookings/:id"] },
          { who: "Guardian → host", text: "Request a meeting; the host reviews and decides it.", routes: ["POST /meetings/requests", "GET /meetings/requests", "DELETE /meetings/requests/:id", "POST /meetings/requests/:id/review", "POST /meetings/requests/:id/decide"] },
        ],
      },
    ],
  },
  {
    key: "engagement",
    title: "Tasks, polls, discussion & forms",
    group: "People & communication",
    modules: ["task", "poll", "discussion", "form"],
    roles: [
      { role: "Staff", does: "Assign tasks, run polls and forms, moderate discussion groups." },
      { role: "Pupils and staff", does: "Do tasks, vote, take part in discussions, respond to forms." },
    ],
    summary: "Assigned work with attachments and comments; anonymous polls; moderated topic groups with reporting; and school surveys whose anonymous answers are not tied to the respondent in the audit trail.",
    paths: ["/tasks", "/polls", "/discussion", "/forms"],
    flows: [
      {
        title: "Tasks",
        steps: [
          { who: "Staff", text: "Assign a task and update its status.", routes: ["POST /tasks", "PUT /tasks/:id/status"] },
          { who: "Assignee", text: "See tasks, update your own progress, comment, attach a file (presign → confirm; PDF, JPEG or PNG, 10 MB, bytes checked on confirm; refused once the task is closed). The file opens for you and the task's creator only.", routes: ["GET /tasks", "PUT /tasks/:id/me", "POST /tasks/:id/comments", "POST /tasks/:id/attachment/presign", "POST /tasks/:id/attachment/confirm", "GET /tasks/:id/assignments/:assignmentId/attachment"] },
        ],
      },
      {
        title: "Polls and forms",
        steps: [
          { who: "Staff", text: "Create, edit, set options, close or delete a poll.", routes: ["POST /polls", "PUT /polls/:id", "PUT /polls/:id/options", "POST /polls/:id/close", "DELETE /polls/:id"] },
          { who: "Voter", text: "See polls and vote.", routes: ["GET /polls", "POST /polls/:id/vote"] },
          { who: "Staff → respondents", text: "Build a form, collect responses, close it, read the responses.", routes: ["POST /forms", "GET /forms", "POST /forms/:id/respond", "POST /forms/:id/close", "GET /forms/:id/responses"] },
        ],
      },
      {
        title: "Discussion groups",
        steps: [
          { who: "Moderator", text: "Create groups; remove posts or comments.", routes: ["POST /discussion/groups", "DELETE /discussion/posts/:id", "DELETE /discussion/comments/:id"] },
          { who: "Participant", text: "Read and post, comment, report a post, search.", routes: ["GET /discussion/groups", "GET /discussion/groups/:id/posts", "POST /discussion/groups/:id/posts", "POST /discussion/posts/:id/comments", "POST /discussion/posts/:id/report", "GET /discussion/search"] },
        ],
      },
    ],
  },
];
