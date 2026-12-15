---
paths:
  - "apps/api/src/reportcards/**"
  - "apps/api/src/gradebook/**"
  - "apps/api/src/cbt/**"
  - "apps/api/src/timetable/**"
  - "apps/api/src/analytics/**"
  - "apps/web/components/cbt/**"
  - "apps/web/app/**/analytics/**"
  - "apps/web/app/**/timetable/**"
  - "packages/types/src/grading.ts"
---

# Report cards, grades, CBT, timetable and analytics

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## The report card is a GRIDDED FORM, not a flowing document
Laid out from a real Continuous Assessment Report: every section is a bordered
box under a titled bar, A4 portrait at 28pt margins. Order is
letterhead → personal data | attendance + terminal duration → rating key →
skills → grade key → academic performance → remarks + attestation. **The RATING
KEY precedes the ratings and the GRADE KEY precedes the marks** — both used to
sit below the thing they explain. The annual block is not a section: it is the
ANNUAL SUMMARY half of the marks table, carrying the session's OTHER terms
(the current term's figures are already under MARKS OBTAINED).
// GOTCHA: a table cell wants `lineBreak: false` so a mark that no longer fits
ellipsizes rather than reflowing the row; a cell holding a SENTENCE wants the
opposite and silently truncates to its first line. `cellText` takes `wrap`.
// GOTCHA: the reference's letterhead says "Continuous Assessment Report"
because that is what THAT school calls it. The card says **"Report Card"** —
copying a layout must not rename everyone else's document.
// **RENDER IT AND LOOK.** Two defects were invisible in the text extraction and
obvious in a PNG (`pdftoppm -r 110 -png`): a label row over an empty attendance
box, and "all 1 terms". Text assertions do not see layout.
// Prior-term column widths are DERIVED from what is left, so a three-term
school's "Second Term" fits and a four-quarter school's ellipsize visibly.
// **Component marks print AS THEY COUNT** (`effectiveComponents`), because the
total is a sum of CLAMPED components and printing the raw ones gave a row that
did not add up. All THREE printers use it — card, term scoresheet, session
report. It preserves null, so "not marked" stays distinct from "scored zero".

## Analytics: every card obeys the period the page states
`/analytics` is headed "figures for {term} ... so these agree with the
term-scoped report card". The period was built for ATTENDANCE and never
extended — the grade aggregate counted every PUBLISHED grade ever and the fee
CTE had NO date filter, so the term picker moved one card of three. Measured on
the demo school: attendance 25,200 / 57,600 / 63,000 / 0 across its four terms
while avg grade read 68 and fees 12,885,000 for all of them. Grades now filter
on the ASSESSMENT's term exactly as the report card does and FAIL OPEN on an
untagged one (so a school mid-migration sees historic work in every term — the
stated cost, and the same answer the report card gives); fees window on
`COALESCE("issuedAt","createdAt")`, the day the school billed. // GOTCHA: a
BACKTICK inside a `Prisma.sql` template terminates the literal — a SQL comment
naming a column in backticks is a syntax error pointing at the wrong line.

## Timetable generate: "already scheduled" is not "could not be scheduled"
`generate` respects existing entries and seeds its busy-sets from them, so a
re-run over a FINISHED grid reported every lesson as UNPLACED with "the class
already has a lesson in every slot" — what an OVER-ALLOCATED school sees.
Quotas are now discounted by what is already on the grid and reported as
`alreadyPlaced` (only when NOT replacing — `replace` deletes those rows first).
// GOTCHA, and the route that makes it routine: **generate is synchronous and
scales with the school.** A 60-class secondary (2,400 lessons) takes ~110 s;
nginx's `location /` had NO `proxy_read_timeout`, so the 60 s default returned a
raw **504** while the server finished and wrote all 2,400 lessons — and the
operator, told it failed, pressed again. Raised to 300 s (now 201 in 84.5 s).
**In the cloud an ALB and CloudFront have their own idle timeouts; raising nginx
alone is not enough there.**

## CBT grades and the publish order — an operational rule
**Record CBT grades BEFORE publishing the term, never after.** Writing a mark
onto a PUBLISHED `subject_result` reverts it to DRAFT by design (the change must
go back through the two-person chain), so `POST /cbt/exams/:id/record-grades`
run after a publish takes that subject off every family's card until it is
re-approved. Not silent — the response carries `revertedFromPublished` and both
`CbtStaffPanel` and `LmsGradebook` say "now back in draft and off report cards
until re-approved" — but the ORDER is the thing an operator needs.
// The CBT score is scaled to the SCHOOL's exam component, not the platform's
(`record-grades` reports `examMax`), and it REPLACES a hand-entered exam mark.
// GOTCHA for anyone driving it: the start response keys the sitting
`sittingId`, not `id`; a candidate's view serialises `answerIndex: null`; and
publishing an exam is SINGLE-stage `CBT_EXAM_PUBLISH` (one workflow.review
holder who is not the requester), not the head→principal gradesheet chain.

## Report-card ATTESTATION + public verification QR — BUILT
(`apps/api/src/reportcards/report-card-attestation.*`, `public-attestation.controller.ts`,
`report_card_attestation`, migration `20270115000000`, rls/112, web
`/verify/card/[slug]/[code]`.) **This platform captures no signature** — no
image, no certificate, nothing in `SchoolBranding` but a logo and three brand
numbers. A printed card has a ruled line signed by hand, and the VAULT copy a
guardian downloads carried it permanently blank: the digital card was the one
nobody had signed. A stored signature IMAGE was rejected deliberately — it is a
forgeable credential, a signature stamp in an unlocked drawer, and proves
nothing an attestation does not.
The card now carries a named approver (from `report_card_remark.headId`, with
`headRemarkAt` added so the date is when the head SIGNED and not whenever the
row last changed), the date, a 12-character code and a QR. Printed ONLY when
somebody has signed: no head remark, no block — a block asserting an approval
that did not happen is the failure this exists to prevent.
// GOTCHA: **the public route takes NO cross-tenant read.** The URL carries the
school's SLUG, so the school is resolved from the RLS-exempt registry first and
the lookup then runs under that school's GUC — an unauthenticated verifier is
confined by exactly the policy a member of staff is. A privileged client on an
internet-facing route would have given a public endpoint more reach than the app
role has (Golden Rule #4). ONE 404 for unknown school, unknown code and
right-code-wrong-school alike.
// GOTCHA: `contentHash` is what decides a new ISSUE, and it must be stable
under things that are not the document — it sorts subjects, because query order
is not part of a card, or every reprint would tell every holder theirs was
superseded. It DOES move on a changed grade at an unchanged total, because a
scale change re-letters a mark and that is a different document to anyone
reading the letter. Live: reprint unchanged -> Issue 1; one mark moved -> Issue 2.
// The verification page shows the MARKS on purpose: catching a doctored card
needs a comparison a human can make, a digest cannot be recomputed by eye, and
the reader already holds the card. Rate-limited, audited to `SYSTEM_ACTOR_ID`
(the caller is unauthenticated by design; inventing an identity would make the
trail say something untrue), and exported in the NDPR bundle as
`cardAttestations` — a named person's approval of a named child's marks is held
about that child.

## Grade reports — term-weighted + session-weighted (consistency pass, BUILT)
Both weightings share the pure grading policy in `@sms/types/grading`
(GRADE_COMPONENTS exam60/mid20/assn10/note10 = 100; `computeTermSubjectGrade`,
`averageOf`). `TermResultService` computes per-term `subjectResult` and the
cumulative `getStudentSessionReport` (each subject's per-term totals + session
average + overall session average). Downloadables: per-term scoresheet
(`.../:termId/pdf`) AND the new whole-session cumulative report
(`GET /term-results/report/:studentId/:sessionId/session-pdf`,
`generateSessionReportPdf`; web `SessionReportButton` on the ReportCard).
Accuracy fixes: **report-card ATTENDANCE and GRADES are now term-scoped** — the
attendance summary filters to the term's `session.date` window and grades filter
to `assessment.termId` (new nullable column, migration `20261004000000`; a new
assessment is stamped with the CURRENT term at creation; existing/untagged rows
read all-time — fail-open). UNIFIED: the OFFICIAL report card (`reportcards/`, persisted to the Document
Vault + guardian-notified) now renders the TERM-WEIGHTED subject grades from the
SAME `TermResultService.getStudentSessionReport` the scoresheet/broadsheet use
(no divergence) — subject table (exam/mid/assn/note/total/grade), term average +
overall grade + CLASS POSITION (competition rank of the student's term average
among classmates, PUBLISHED-only, no other pupil's marks shown), term-scoped
attendance, remarks, cumulative session average, branding. The gradebook
scoresheet (one term) + session PDF (cumulative) remain as lightweight
downloads off the same data. The old raw-LMS-submission report card is GONE. Workflow reactors are
type-isolated, so GRADE_PUBLISH and ATTENDANCE_AMENDMENT never interfere.
