import type { ModuleGuide } from "./guide-types";

// Pupils & records — the pupil's file, admissions, documents, ID cards and
// certificates, discipline, alumni, and the boarding, transport and library
// services a pupil uses.

export const RECORDS_GUIDES: ModuleGuide[] = [
  {
    key: "sis",
    title: "Student information",
    group: "Pupils & records",
    modules: ["sis"],
    roles: [
      { role: "Office / administrator", does: "Imports pupils and parents, maintains profiles and contacts, approves a profile once reviewed." },
      { role: "Class supervisor", does: "Checks a submitted profile and asks for changes with a note." },
      { role: "Family", does: "Completes the profile the school is not the authority on." },
      { role: "Medical-record holders", does: "Read and edit medical information — every read and write is audited and needs password re-confirmation to edit." },
    ],
    summary:
      "The pupil's file: profile, contacts, guardians and the encrypted medical record; bulk import of pupils and parents (maker-checker, idempotent on the admission number); the completion figure and the submit → check → approve review chain.",
    paths: ["/students/:studentId/profile", "/students/:studentId/contacts", "/students/:studentId/guardians", "/students/:studentId/medical", "/students/profile-reviews", "/students/my-profiles", "/admin/students/import", "/admin/import", "/admin/parents", "/family", "/admin/sis", "/admin/export"],
    rules: [
      "Pupils can be registered OFFLINE one at a time on Admin → Import: rows are kept on the device as typed and go as ONE batch to POST /admin/students/import — the same maker-checker import, matched on admission number.",
    ],
    flows: [
      {
        title: "Put pupils and parents on the system",
        steps: [
          { who: "Office", text: "Download the template, upload a CSV of pupils; a DIFFERENT person approves it — new pupils get accounts with one-time passwords, existing ones (matched on admission number) are updated, and a blank cell never clears a stored value.", routes: ["GET /admin/students/import/template", "POST /admin/students/import", "GET /admin/students/import", "GET /admin/students/import/:id", "POST /admin/students/import/:id/approve", "POST /admin/students/import/:id/reject"] },
          { who: "Office", text: "The same for parents (one at a time or by CSV), linking them to their children — both are SENT FOR APPROVAL, and a principal or school admin other than the sender reviews each row and approves; only then are accounts, links and one-time sign-in slips made, and the slips go to the approver.", routes: ["POST /admin/parents", "GET /admin/parents/import/template", "POST /admin/parents/import", "GET /admin/parents/import", "GET /admin/parents/import/:id", "POST /admin/parents/import/:id/approve", "POST /admin/parents/import/:id/reject"] },
          { who: "Office / approver", text: "Parents & children: every parent account and the children linked to each, with class and admission number — search by a parent's name, email or phone, or by a child's name or admission number to find their guardians; a count of parents with no child linked shows onboarding left half done. Every read is audited.", routes: ["GET /admin/parents/directory"] },
          { who: "Administrator", text: "Full exports of pupils and staff.", routes: ["GET /admin/export/students.csv", "GET /admin/export/staff.csv"] },
        ],
      },
      {
        title: "Keep the file complete",
        steps: [
          { who: "Family", text: "A pupil, or their parent for each child, fills in the family's half of the profile (never the admission number or the office's notes) and submits it. Refused while a reviewer has it; correcting an approved one sends it back.", routes: ["GET /students/my-profiles", "PUT /students/:studentId/profile/self", "POST /students/:studentId/profile/submit"] },
          { who: "Office", text: "Edit the profile and contacts; see the completion figure; submit the profile for review.", routes: ["GET /students/:studentId/profile", "PUT /students/:studentId/profile", "GET /students/:studentId/profile/completion", "GET /students/:studentId/contacts", "POST /students/:studentId/contacts", "PATCH /students/:studentId/contacts/:contactId", "DELETE /students/:studentId/contacts/:contactId", "GET /students/:studentId/guardians", "POST /students/:studentId/profile/submit"] },
          { who: "Class supervisor → administrator", text: "The supervisor checks it (or asks for changes with a note); an administrator approves.", routes: ["GET /students/profile-reviews", "POST /students/:studentId/profile/supervisor-review", "POST /students/:studentId/profile/approve"] },
          { who: "Medical-record holder", text: "Read and edit the encrypted medical record (edit needs the password again).", routes: ["GET /students/:studentId/medical", "PUT /students/:studentId/medical"] },
          { who: "System / administrator", text: "A nightly nudge to families and staff for profiles still incomplete.", routes: ["POST /admin/sis/nudge/run"] },
          { who: "Guardian", text: "The family overview across all their children.", routes: ["GET /family/overview"] },
        ],
      },
    ],
  },
  {
    key: "admissions",
    title: "Admissions",
    group: "Pupils & records",
    modules: ["admissions"],
    roles: [
      { role: "Family (public)", does: "Applies online, pays the form fee where one is set, sends the documents asked for." },
      { role: "Admissions reviewer", does: "Reviews, schedules an entrance exam, decides." },
      { role: "Administrator", does: "Converts an accepted applicant into a pupil." },
    ],
    summary:
      "The public application form, kept apart from pupil data until a decision; an optional form fee; reviewing and entrance exams; and converting an accepted applicant into an enrolled pupil whose documents follow them.",
    paths: ["/admissions", "/public/admissions"],
    flows: [
      {
        title: "Apply and decide",
        steps: [
          { who: "Family", text: "Apply on the school's public page and pay the form fee if the school charges one.", routes: ["POST /public/admissions", "POST /public/admissions/:id/pay/init"] },
          { who: "Family", text: "Send the documents the school asks for (birth certificate, previous report…) through the public checklist.", routes: ["GET /public/documents/checklist", "POST /public/documents/upload-url", "POST /public/documents/:id/confirm"] },
          { who: "Reviewer", text: "Review the queue and each application, schedule an entrance exam, record the decision.", routes: ["GET /admissions", "GET /admissions/:id", "POST /admissions/:id/exam", "POST /admissions/:id/review"] },
          { who: "Administrator", text: "Convert the accepted applicant into a pupil — an account, an enrolment, and their supplied documents moved onto them.", routes: ["POST /admissions/:id/convert", "POST /documents/promote"] },
          { who: "Finance", text: "Set the admission-form fee.", routes: ["GET /admissions/settings/form-fee", "PUT /admissions/settings/form-fee"] },
        ],
      },
    ],
    rules: ["A declined applicant's documents are removed 90 days after the decision."],
  },
  {
    key: "documents",
    title: "Document Vault & supplied documents",
    group: "Pupils & records",
    modules: ["documents"],
    roles: [
      { role: "Staff", does: "Upload report cards, receipts and certificates to a pupil or staff member; set which documents the school requires." },
      { role: "Family / staff member", does: "Download their own documents; supply required ones." },
    ],
    summary:
      "Files are stored in object storage and only their metadata in the database. Uploads are presigned, checked on arrival and audited on download; guardians are notified of shareable documents only once the bytes exist. Supplied documents (requirements, submissions, waivers) cover admissions, pupils and staff.",
    paths: ["/documents", "/public/documents", "/local-storage", "/billing/storage", "/operator/storage", "/operator/schools/:id/storage"],
    flows: [
      {
        title: "The Vault",
        steps: [
          { who: "Staff", text: "Create a document record, upload the bytes (presigned PUT, or through the API), confirm — the server checks what arrived.", routes: ["POST /documents", "POST /documents/:id/upload-bytes", "POST /documents/:id/confirm", "DELETE /documents/:id"] },
          { who: "Owner / guardian / staff", text: "List and download — every download is audited.", routes: ["GET /documents", "GET /documents/:id", "GET /documents/:id/download", "GET /documents/:id/file"] },
          { who: "Local development", text: "The storage stub's signed upload/download endpoints (production uses S3).", routes: ["GET /local-storage/*", "PUT /local-storage/*"] },
        ],
      },
      {
        title: "Required documents",
        steps: [
          { who: "Administrator", text: "Define what the school requires (or seed the defaults).", routes: ["GET /documents/requirements", "POST /documents/requirements", "PUT /documents/requirements/:id", "POST /documents/requirements/seed-defaults"] },
          { who: "Family / staff", text: "See the checklist, upload a document (presign → confirm).", routes: ["GET /documents/checklist", "POST /documents/submissions/upload-url", "POST /documents/submissions/:id/confirm", "GET /documents/submissions/:id/file"] },
          { who: "Reviewer", text: "Accept or reject a submission, or waive a requirement.", routes: ["POST /documents/submissions/:id/decide", "POST /documents/submissions/waive"] },
        ],
      },
      {
        title: "Storage and retention",
        steps: [
          { who: "Leadership / platform", text: "Storage used by kind; the platform ranking per pupil and against price; one school's breakdown with its retention rules.", routes: ["GET /billing/storage", "GET /operator/storage", "GET /operator/schools/:id/storage"] },
          { who: "System", text: "Nightly sweeps: declined-applicant documents (90 days), approval attachments (6 years), unsuccessful applicants' CVs (6 months), unfinished uploads (24 hours).", routes: ["POST /documents/retention/run", "POST /documents/attachments/retention/run", "POST /documents/cvs/retention/run", "POST /documents/uploads/abandoned/run"] },
        ],
      },
    ],
    rules: ["Uploads: PDF, JPEG or PNG up to 10 MB, checked on arrival. Documents older than a year move to cheaper archive storage automatically."],
  },
  {
    key: "certificates",
    title: "Certificates & ID cards",
    group: "Pupils & records",
    modules: ["certificate"],
    roles: [
      { role: "Office", does: "Issues and reprints certificates and ID cards; verifies a serial." },
      { role: "Scan-desk staff", does: "Scan ID cards at the gate, library, hostel or exam hall." },
    ],
    summary:
      "Certificates with a unique serial that can be checked; ID cards with a scannable QR resolved only within the scanner's own school. A gate check-in marks the pupil present — or late, after the resumption time + grace — in today's register, and never overwrites a teacher's mark.",
    paths: ["/certificates", "/members"],
    rules: [
      "The scan desk works OFFLINE: GET /members/scan/directory gives it the school's ACTIVE members (roster fields only, audited) so it can still say who a card belongs to; a scan recorded offline carries `occurredAt` (bounded: not in the future, not older than seven days) and marks the register for the day it HAPPENED. An identical scan arriving twice is answered, not written again.",
    ],
    flows: [
      {
        title: "Issue and verify",
        steps: [
          { who: "Office", text: "Issue a certificate or ID card to one person or a whole class; a plain reprint reuses the registered certificate and its serial.", routes: ["POST /certificates/issue", "POST /certificates/issue-class", "GET /certificates/history/:subjectId"] },
          { who: "Office", text: "Check a certificate by its serial (another school's serial is \"not found\" in the same words).", routes: ["GET /certificates/verify/:serial"] },
        ],
      },
      {
        title: "Scan ID cards",
        steps: [
          { who: "Scan desk", text: "Identify a card (roster fields only, never medical data), then record a check-in, check-out, library or exam scan; a pupil check-in fills today's register as present or late.", routes: ["GET /members/scan/:code", "POST /members/scan/:code"] },
          { who: "Scan desk", text: "Today's movements and one member's history.", routes: ["GET /members/scan/today", "GET /members/scan/history/:memberId"] },
        ],
      },
    ],
  },
  {
    key: "discipline",
    title: "Discipline room",
    group: "Pupils & records",
    modules: ["discipline"],
    roles: [
      { role: "Pupil / staff", does: "File a complaint about a classmate or a teacher who teaches them." },
      { role: "Discipline officer", does: "Assigns, investigates, adds entries and evidence, resolves." },
    ],
    summary:
      "Complaints reviewed by people, never decided automatically. The accused does not read or dismiss their own case; evidence files are checked on arrival; outcomes are notified to families.",
    paths: ["/discipline"],
    flows: [
      {
        title: "A complaint, start to finish",
        steps: [
          { who: "Pupil / staff", text: "Find who to name (searched within what the filer may see), file the complaint, follow its progress.", routes: ["GET /discipline/file-targets", "POST /discipline/complaints", "GET /discipline/complaints", "GET /discipline/complaints/:id"] },
          { who: "Discipline officer", text: "Assign investigators, record entries, attach evidence (presign → confirm; PDF/JPEG/PNG, 10 MB, checked).", routes: ["POST /discipline/complaints/:id/assign", "DELETE /discipline/complaints/:id/assign/:assigneeId", "POST /discipline/complaints/:id/entries", "POST /discipline/complaints/:id/evidence/presign", "POST /discipline/complaints/:id/evidence/confirm", "GET /discipline/complaints/:id/evidence/:evidenceId"] },
          { who: "Discipline officer", text: "Resolve with an outcome — upheld or dismissed — and the family is told.", routes: ["POST /discipline/complaints/:id/resolve"] },
        ],
      },
    ],
  },
  {
    key: "alumni",
    title: "Alumni",
    group: "Pupils & records",
    modules: ["alumni"],
    roles: [{ role: "Alumni manager", does: "Keeps the register of former pupils and broadcasts to them." }],
    summary: "The register of former pupils, oldest cohorts kept reachable, and a broadcast that reports how many it could not reach (records with no linked account).",
    paths: ["/alumni"],
    flows: [
      {
        title: "Keep in touch",
        steps: [
          { who: "Alumni manager", text: "Add and update alumni; broadcast a message — the result says how many could not be reached.", routes: ["GET /alumni", "POST /alumni", "PUT /alumni/:id", "POST /alumni/broadcast"] },
        ],
      },
    ],
  },
  {
    key: "hostel",
    title: "Boarding & hostels",
    group: "Pupils & records",
    modules: ["hostel"],
    roles: [
      { role: "Warden", does: "Runs their own hostel: rooms, allocations, the roll-call, exeats, incidents." },
      { role: "Head warden", does: "Every hostel; raises boarding fee runs (approved by a reviewer)." },
      { role: "Guardian", does: "Is told when an exeat is approved and if a boarder is overdue." },
    ],
    summary: "Hostels and rooms with capacity enforced under a row lock, allocations and transfers, the hostel roll-call, exeats with departure and return, incidents, and boarding fee runs under maker-checker.",
    paths: ["/hostels"],
    flows: [
      {
        title: "Run a hostel",
        steps: [
          { who: "Head warden", text: "Create hostels and rooms; rename; delete only when empty or without history.", routes: ["GET /hostels", "POST /hostels", "PUT /hostels/:id", "DELETE /hostels/:id", "POST /hostels/:id/rooms", "PUT /hostels/rooms/:roomId", "DELETE /hostels/rooms/:roomId", "GET /hostels/summary"] },
          { who: "Warden", text: "Allocate a boarder (capacity checked), transfer, vacate.", routes: ["GET /hostels/allocations", "POST /hostels/allocations", "POST /hostels/allocations/transfer", "POST /hostels/allocations/:id/vacate"] },
          { who: "Warden", text: "Take the hostel roll-call; log and update incidents.", routes: ["GET /hostels/:hostelId/attendance", "POST /hostels/:hostelId/attendance", "GET /hostels/incidents", "POST /hostels/incidents", "PUT /hostels/incidents/:id"] },
        ],
      },
      {
        title: "Exeats",
        steps: [
          { who: "Warden", text: "Raise an exeat, decide it (the guardian is told on approval), record departure and return.", routes: ["GET /hostels/exeats", "POST /hostels/exeats", "POST /hostels/exeats/:id/decide", "POST /hostels/exeats/:id/depart", "POST /hostels/exeats/:id/return"] },
          { who: "System / warden", text: "Alert the families of boarders who are overdue back (this school only when pressed).", routes: ["POST /hostels/exeats/overdue/run"] },
        ],
      },
      {
        title: "Boarding fees",
        steps: [
          { who: "Head warden → reviewer", text: "Raise a boarding fee run; it becomes an approval for a different reviewer, and posts on approval.", routes: ["POST /hostels/fees/schedule"] },
        ],
      },
    ],
  },
  {
    key: "transport",
    title: "Transport & fleet",
    group: "Pupils & records",
    modules: ["transport"],
    roles: [
      { role: "Head driver / transport manager", does: "Vehicles, routes and stops, assignments, trips, maintenance, transport fee runs." },
      { role: "Driver", does: "Sees their own vehicle; records boardings; shares location." },
      { role: "Guardian", does: "Is told the moment their child boards." },
    ],
    summary: "Vehicles, routes and ordered stops, pupil assignments, the boarding register (keyed on the school's own day), live location, maintenance logs and transport fee runs under maker-checker.",
    paths: ["/transport"],
    flows: [
      {
        title: "Set up and run routes",
        steps: [
          { who: "Transport manager", text: "Vehicles; routes and their stops (add, reorder, retire a route).", routes: ["GET /transport/vehicles", "POST /transport/vehicles", "PUT /transport/vehicles/:id", "DELETE /transport/vehicles/:id", "GET /transport/routes", "POST /transport/routes", "PUT /transport/routes/:id", "POST /transport/routes/:id/stops", "POST /transport/routes/:id/stops/reorder", "POST /transport/routes/:id/retire", "GET /transport/summary"] },
          { who: "Transport manager", text: "Assign a pupil to a route, change their route, cancel.", routes: ["GET /transport/assignments", "POST /transport/assignments", "POST /transport/assignments/:id/change-route", "POST /transport/assignments/:id/cancel"] },
          { who: "Driver", text: "Record trips and boardings (the guardian is told at pickup); share the vehicle's location.", routes: ["GET /transport/trips", "POST /transport/trips", "PUT /transport/trips/:id", "GET /transport/boardings", "POST /transport/boardings", "GET /transport/locations", "POST /transport/locations"] },
          { who: "Transport manager", text: "Maintenance log; transport fee runs (approval for a different reviewer).", routes: ["GET /transport/maintenance", "POST /transport/maintenance", "POST /transport/fees/schedule"] },
        ],
      },
    ],
    rules: ["Vehicle locations are kept for 7 days."],
  },
  {
    key: "library",
    title: "Library",
    group: "Pupils & records",
    modules: ["library"],
    roles: [
      { role: "Librarian", does: "Catalogue, issue and return, fines, reports." },
      { role: "Pupil / staff", does: "Search the catalogue, borrow and renew, see their loans and fines." },
    ],
    summary: "Catalogue, loans with an atomic copy claim, renewals, returns and fines billed on an issued invoice at the school's own daily rate (zero until the school sets one).",
    paths: ["/library"],
    flows: [
      {
        title: "Lend and return",
        steps: [
          { who: "Librarian", text: "Maintain the catalogue (delete only a title with no lending history); export it.", routes: ["GET /library/books", "POST /library/books", "PUT /library/books/:id", "DELETE /library/books/:id", "GET /library/books/export.csv"] },
          { who: "Borrower / librarian", text: "Issue a loan (a copy is claimed atomically), renew, return.", routes: ["GET /library/borrowers", "POST /library/loans/issue", "GET /library/loans", "POST /library/loans/:id/renew", "POST /library/loans/:id/return"] },
          { who: "Librarian", text: "Fines: recorded on an issued invoice, paid with a receipt; the library report.", routes: ["POST /library/loans/:id/pay-fine", "GET /library/loans/:id/fine/receipt", "GET /library/report"] },
        ],
      },
    ],
  },
];
