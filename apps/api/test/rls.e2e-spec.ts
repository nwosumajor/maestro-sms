// =============================================================================
// RLS cross-tenant isolation — foundation + LMS + integrity (the priority suite)
// =============================================================================
// Proves, at the DATABASE layer, that tenant isolation holds regardless of app
// code. Connects as the least-privilege APP role (RLS in force) for the
// assertions, and as a privileged ADMIN role only to seed across FK constraints.
//
//   TEST_DATABASE_URL  -> app role (e.g. major_user)  — RLS enforced
//   TEST_ADMIN_URL     -> superuser (e.g. sms_admin)  — setup/teardown only
//
// Both must be set, or the suite skips (it must run in CI, never false-pass).
// =============================================================================

import { withAllocation } from "./support/posted-payment";
import { Pool, type PoolClient } from "pg";
import { randomUUID } from "node:crypto";

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("RLS cross-tenant isolation", () => {
  let appPool: Pool;
  let adminPool: Pool;

  // ids for this run (unique so cleanup only touches our rows)
  const A = randomUUID();
  const B = randomUUID();
  const userA = randomUUID();
  const assessmentA = randomUUID();
  const classA = randomUUID();
  const submissionA = randomUUID();
  const gradeA = randomUUID();
  const workflowReqA = randomUUID();
  const workflowAttachmentA = randomUUID();
  const pendingUploadA = randomUUID();
  const profileA = randomUUID();
  const contactA = randomUUID();
  const medicalA = randomUUID();
  const attSessionA = randomUUID();
  const attRecordA = randomUUID();
  const notifA = randomUUID();
  const notifPrefA = randomUUID();
  const notifDeliveryA = randomUUID();
  const feeItemA = randomUUID();
  const invoiceA = randomUUID();
  const lineItemA = randomUUID();
  const paymentA = randomUUID();
  const paymentDisputeA = randomUUID();
  const gatewayEventA = randomUUID();
  const virtualAccountA = randomUUID();
  const installmentA = randomUUID();
  const creditEntryA = randomUUID();
  const adjustmentA = randomUUID();
  // Fee schedules (rls/116, finance stage 2).
  const feeCategoryA = randomUUID();
  const feeScheduleA = randomUUID();
  const feeScheduleItemA = randomUUID();
  const feeRuleA = randomUUID();
  const feeRunA = randomUUID();
  const docSequenceA = randomUUID();
  // Standing discounts (rls/117, finance stage 3).
  const studentDiscountA = randomUUID();
  // Payment attempts (rls/118, finance stage 4).
  const paymentAttemptA = randomUUID();
  // Payment allocations (rls/119, finance stage 5).
  const allocationA = randomUUID();
  // Receipts (rls/120, finance stage 6a).
  const receiptA = randomUUID();
  const statementIssueA = randomUUID();
  const offlineSubmissionA = randomUUID();
  // Proof of payment (rls/122, finance stage 6c).
  const paymentEvidenceA = randomUUID();
  const refundRequestA = randomUUID();
  const settlementImportA = randomUUID();
  const settlementA = randomUUID();
  const settlementLineA = randomUUID();
  const reconCaseA = randomUUID();
  const feeQueryA = randomUUID();
  const feeQueryMessageA = randomUUID();
  const settlementAccountA = randomUUID();
  const nameTokenA = randomUUID();
  const documentA = randomUUID();
  const periodA = randomUUID();
  const roomA = randomUUID();
  const ttEntryA = randomUUID();
  const lessonCoverA = randomUUID();
  const meetingSlotA = randomUUID();
  const meetingBookingA = randomUUID();
  const examSittingA = randomUUID();
  const examScheduleA = randomUUID();
  const platformFeedbackA = randomUUID();
  const cbtSubjectA = randomUUID();
  const ttSubjectA = randomUUID();
  const platformFeedbackMessageA = randomUUID();
  const examSeatA = randomUUID();
  const examInvigilatorA = randomUUID();
  const examAttendanceA = randomUUID();
  const attendanceRollupA = randomUUID();
  const platformDelegationA = randomUUID();
  const breachIncidentA = randomUUID();
  const mmIntentA = randomUUID();
const schoolArchiveA = randomUUID();
  const scanEventA = randomUUID();
  const teacherUnavailA = randomUUID();
  const grantA = randomUUID();
  const erasureA = randomUUID();
  const eventA = randomUUID();
  const threadA = randomUUID();
  const gameA = randomUUID();
  const gamePlayerA = randomUUID();
  const guessA = randomUUID();
  const gameResultA = randomUUID();
  const competitionA = randomUUID();
  const standingA = randomUUID();
  const gameSettingsA = randomUUID();
  // Live Quiz (Kahoot-style): quiz + question + session + participant + answer.
  const liveQuizA = randomUUID();
  const liveQuizQuestionA = randomUUID();
  const liveQuizSessionA = randomUUID();
  const liveQuizParticipantA = randomUUID();
  const liveQuizAnswerA = randomUUID();
  // Hangman: game + player.
  const hangmanGameA = randomUUID();
  const hangmanPlayerA = randomUUID();
  // Typing Race: race + racer.
  const typingRaceA = randomUUID();
  const typingRacerA = randomUUID();
  // Checkers: one game.
  const checkersGameA = randomUUID();
  // Chess: one game.
  const chessGameA = randomUUID();
  // Referral program: school A's shareable code + one conversion it earned.
  const referralCodeA = randomUUID();
  const referralConversionA = randomUUID();
  // Message credits: one ledger entry in A.
  const messageCreditA = randomUUID();
  // Legal clickwrap: one acceptance in A.
  const legalAcceptanceA = randomUUID();
  // Growth: agent (global) → commission attributed to A. Group registry:
  // school_group (global) → member row for A. BOTH ledgers are DENY-ALL to the
  // app role (rls/72, rls/74) — proven by the deny-all test, not the deny case.
  const agentX = randomUUID();
  const agentCommissionA = randomUUID();
  const schoolGroupX = randomUUID();
  const schoolGroupMemberA = randomUUID();
  // CBT: bank → question → exam → sitting in A.
  const cbtBankA = randomUUID();
  const cbtQuestionA = randomUUID();
  const cbtExamA = randomUUID();
  const cbtSittingA = randomUUID();
  const cbtTheoryAnswerA = randomUUID();
  // Ultimate: ONLY the tenant-scoped governance/bridge tables are isolation-tested.
  // The arena tables (ultimate_competition / ultimate_participant) are
  // CROSS-TENANT by design (RLS-exempt — see 21_ultimate_rls.sql) and carry no PII.
  const ultimateCompA = randomUUID(); // cross-tenant arena row (not in the deny set)
  const ultimateParticipantA = randomUUID();
  const ultimateEnrollA = randomUUID();
  const ultimateConsentA = randomUUID();
  const ultimateLinkA = randomUUID();
  const lmsContentA = randomUUID();
  const meetingInviteeA = randomUUID();
  const meetingRequestA = randomUUID();
const meetingCohostA = randomUUID();
  const syllabusA = randomUUID();
  const syllabusItemA = randomUUID();
  const quizAttemptA = randomUUID();
  const forumPostA = randomUUID();
  const lmsProgressA = randomUUID();
  const lmsSubmissionA = randomUUID();
  const lmsModuleA = randomUUID();
  const lmsContentRevisionA = randomUUID();
  const liveSessionA = randomUUID();
  const liveAttendanceA = randomUUID();
  const lmsAwardA = randomUUID();
  const xapiStatementA = randomUUID();
  const payComponentA = randomUUID();
  const staffAttendanceA = randomUUID();
  const staffAttendanceEventA = randomUUID();
  const attendanceKioskA = randomUUID();
  const dutyAssignmentA = randomUUID();
  const employmentChangeA = randomUUID();
  const staffExitA = randomUUID();
  const attendanceDeviceA = randomUUID();
  const biometricEnrollA = randomUUID();
  const staffLoanA = randomUUID();
  const loanRepaymentA = randomUUID();
  const subPaymentA = randomUUID();
  // HR + the remaining tenant tables — seeded so the coverage meta-test
  // ("every RLS-enabled table has a deny case") holds for the whole schema.
  const employeeA = randomUUID();
  const enrollmentA = randomUUID();
  const parentChildA = randomUUID();
  const userRoleA = randomUUID();
  const roleX = randomUUID(); // a global role row to satisfy user_role.roleId FK
  const integrityConsentA = randomUUID();
  const retentionRunA = randomUUID();
  const messageA = randomUUID();
  const schoolSubA = randomUUID();
  const exemptionA = randomUUID();
  const draftA = randomUUID();
  const telemetryA = randomUUID();
  const threadParticipantA = randomUUID();
  const admissionA = randomUUID();
  const schoolBrandingA = randomUUID();
  const subjectA = randomUUID();
  const classSubjectA = randomUUID();
  const importBatchA = randomUUID();
  const parentImportBatchA = randomUUID();
  const promotionBatchA = randomUUID();
  const sessionA = randomUUID();
  const termA = randomUUID();
  const subjectResultA = randomUUID();
  const reportCardRemarkA = randomUUID();
  const reportCardAttestationA = randomUUID();
const studentTraitRatingA = randomUUID();
const settlementReleaseA = randomUUID();
const heldReceiptA = randomUUID();
const documentRequirementA = randomUUID();
const documentSubmissionA = randomUUID();
  const subjectSelectionA = randomUUID();
  const scholarshipApplicationA = randomUUID();
  const announcementA = randomUUID();
  // Hostel
  const hostelA = randomUUID();
  const hostelRoomA = randomUUID();
  const hostelAllocationA = randomUUID();
  const hostelAttendanceA = randomUUID();
  const hostelExeatA = randomUUID();
  const hostelIncidentA = randomUUID();
  // Transport
  const vehicleA = randomUUID();
  const transportRouteA = randomUUID();
  const routeStopA = randomUUID();
  const transportAssignmentA = randomUUID();
  const transportTripA = randomUUID();
  const transportBoardingA = randomUUID();
  const vehicleMaintenanceA = randomUUID();
  const vehicleLocationA = randomUUID();
  const schoolHolidayA = randomUUID();
  // Library
  const libraryBookA = randomUUID();
  const bookLoanA = randomUUID();
  // Task
  const taskA = randomUUID();
  const taskAssignmentA = randomUUID();
  const taskCommentA = randomUUID();
  // Poll
  const pollA = randomUUID();
  const pollOptionA = randomUUID();
  const pollVoteA = randomUUID();
  // Discussion
  const discussionGroupA = randomUUID();
  const discussionPostA = randomUUID();
  const discussionCommentA = randomUUID();
  // Discipline
  const disciplineComplaintA = randomUUID();
  const disciplineAssigneeA = randomUUID();
  const disciplineEvidenceA = randomUUID();
  const disciplineEntryA = randomUUID();
  // Certificate
  const issuedCertificateA = randomUUID();
  // Alumni + Form
  const alumnusA = randomUUID();
  const formA = randomUUID();
  const formResponseA = randomUUID();
  // HR recruitment
  const jobReqA = randomUUID();
  const applicantA = randomUUID();
  // HR appraisals / disciplinary
  const appraisalA = randomUUID();
  const disciplinaryCaseA = randomUUID();
  const disciplinaryEntryA = randomUUID();
  // HR staff lifecycle
  const staffChecklistA = randomUUID();
  const staffChecklistItemA = randomUUID();
  const staffDocumentA = randomUUID();
  const trainingRecordA = randomUUID();
  // HR leave / salary / payroll
  const leaveTypeA = randomUUID();
  const leaveBalanceA = randomUUID();
  const leaveReqA = randomUUID();
  const salaryChangeA = randomUUID();
  const payrollRunA = randomUUID();
  const payslipA = randomUUID();

  beforeAll(async () => {
    appPool = new Pool({ connectionString: APP_URL });
    adminPool = new Pool({ connectionString: ADMIN_URL });
    // NOTE: `updatedAt` is Prisma @updatedAt (app-side, no DB default), so raw
    // inserts must supply it.
    const a = adminPool;
    await a.query(
      `INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'A',$2,now()),($3,'B',$4,now())`,
      [A, `slug-${A}`, B, `slug-${B}`],
    );
    await a.query(
      `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'U','x',now())`,
      [userA, A, `u_${userA}@t`],
    );
    // The name-search token the TRIGGER wrote for userA ("U" -> "u"), given a
    // known id so the deny case below can name it.
    await a.query(`UPDATE user_name_token SET id = $1 WHERE "userId" = $2 AND token = 'u'`, [nameTokenA, userA]);
    await a.query(
      `INSERT INTO assessment (id,"schoolId",title,"createdById","updatedAt") VALUES ($1,$2,'T',$3,now())`,
      [assessmentA, A, userA],
    );
    await a.query(`INSERT INTO class (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'C',now())`, [classA, A]);
    await a.query(
      `INSERT INTO submission (id,"schoolId","assessmentId","studentId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [submissionA, A, assessmentA, userA],
    );
    await a.query(
      `INSERT INTO grade (id,"schoolId","submissionId",score,"maxScore","gradedById","updatedAt") VALUES ($1,$2,$3,80,100,$4,now())`,
      [gradeA, A, submissionA, userA],
    );
    await a.query(
      `INSERT INTO workflow_request (id,"schoolId",type,title,payload,"initiatorId","updatedAt") VALUES ($1,$2,'LEAVE','T','{}'::jsonb,$3,now())`,
      [workflowReqA, A, userA],
    );
    // An initiator's file on that request (bytes in storage; the row is the record).
    await a.query(
      `INSERT INTO workflow_attachment (id,"schoolId","requestId","uploadedById","fileKey","fileName","contentType","sizeBytes",sha256) VALUES ($1,$2,$3,$4,'workflow/rls/k','note.pdf','application/pdf',10,'abc')`,
      [workflowAttachmentA, A, workflowReqA, userA],
    );
    // An upload link issued and not yet confirmed.
    await a.query(
      `INSERT INTO pending_upload (id,"schoolId","fileKey",purpose,"createdById") VALUES ($1,$2,'workflow/rls/pending','WORKFLOW_ATTACHMENT',$3)`,
      [pendingUploadA, A, userA],
    );
    // SIS: profile -> emergency contact + medical record (all school A)
    await a.query(
      `INSERT INTO student_profile (id,"schoolId","studentId","updatedAt") VALUES ($1,$2,$3,now())`,
      [profileA, A, userA],
    );
    await a.query(
      `INSERT INTO emergency_contact (id,"schoolId","profileId",name,relationship,phone,"updatedAt") VALUES ($1,$2,$3,'Mum','Mother','555',now())`,
      [contactA, A, profileA],
    );
    await a.query(
      `INSERT INTO medical_record (id,"schoolId","profileId","updatedAt") VALUES ($1,$2,$3,now())`,
      [medicalA, A, profileA],
    );
    // Attendance: session (class A) -> record (student userA)
    await a.query(
      `INSERT INTO attendance_session (id,"schoolId","classId",date,"takenById","updatedAt") VALUES ($1,$2,$3,current_date,$4,now())`,
      [attSessionA, A, classA, userA],
    );
    // `date` is the PARTITION KEY, and it is taken FROM THE SESSION rather than
    // written independently — the invariant the partitioning rests on. A fixture
    // that set its own date could put a record in a partition its register does
    // not belong to, which the database cannot produce.
    await a.query(
      `INSERT INTO attendance_record (id,"schoolId","sessionId","studentId",status,date,"updatedAt")
       SELECT $1,$2,$3,$4,'PRESENT',s.date,now() FROM attendance_session s WHERE s.id = $3`,
      [attRecordA, A, attSessionA, userA],
    );
    // Notifications: notification (recipient userA) -> a delivery
    await a.query(
      `INSERT INTO notification (id,"schoolId","recipientId",type,title,body,"updatedAt") VALUES ($1,$2,$3,'GENERIC','T','B',now())`,
      [notifA, A, userA],
    );
    await a.query(
      `INSERT INTO notification_preference (id,"schoolId","userId","emailEnabled","mutedTypes","updatedAt") VALUES ($1,$2,$3,false,'{}',now())`,
      [notifPrefA, A, userA],
    );
    await a.query(
      `INSERT INTO notification_delivery (id,"schoolId","notificationId",channel,"updatedAt") VALUES ($1,$2,$3,'EMAIL',now())`,
      [notifDeliveryA, A, notifA],
    );
    // Fees: fee_item, invoice (student userA) -> line item + payment
    await a.query(
      `INSERT INTO fee_item (id,"schoolId",name,"amountMinor","updatedAt") VALUES ($1,$2,'Tuition',50000,now())`,
      [feeItemA, A],
    );
    await a.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,"totalMinor","dueDate","createdById","updatedAt")
       VALUES ($1,$2,$3,$4,50000,current_date,$5,now())`,
      [invoiceA, A, userA, `INV-${invoiceA}`, userA],
    );
    await a.query(
      `INSERT INTO invoice_line_item (id,"schoolId","invoiceId",description,"amountMinor") VALUES ($1,$2,$3,'Tuition',50000)`,
      [lineItemA, A, invoiceA],
    );
    await a.query(
      withAllocation(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById") VALUES ($1,$2,$3,50000,'CASH',$4)`),
      [paymentA, A, invoiceA, userA],
    );
    // The payment's allocation was written in the same statement; give it a
    // known id so the cross-tenant case below can name it.
    await a.query(`UPDATE payment_allocation SET id = $1 WHERE "paymentId" = $2`, [allocationA, paymentA]);
    // The receipt issued for it (written directly here; the app issues it in
    // the posting transaction).
    await a.query(
      `INSERT INTO receipt (id,"schoolId","paymentId",number,"issuedById","verificationCode") VALUES ($1,$2,$3,$4,$5,$6)`,
      [receiptA, A, paymentA, `RCT-RLS-${receiptA.slice(0, 6)}`, userA, receiptA.replace(/-/g, "").slice(0, 12).toUpperCase()],
    );
    // A statement of account as issued (its QR verifies it).
    await a.query(
      `INSERT INTO statement_issue (id,"schoolId","studentId",code,"periodFrom","periodTo",summary,"contentHash","issuedById") VALUES ($1,$2,$3,$4,'2026-01-01','2026-12-31','[]',$6,$5)`,
      [statementIssueA, A, userA, statementIssueA.replace(/-/g, "").slice(0, 12).toUpperCase(), userA, `h-${statementIssueA}`],
    );
    // An action a device saved offline and resent (the replay guard's record).
    await a.query(
      `INSERT INTO offline_submission (id,"schoolId","userId",key,route,status) VALUES ($1,$2,$3,$4,'POST /members/scan/:code','DONE')`,
      [offlineSubmissionA, A, userA, `k-${offlineSubmissionA}`],
    );
    await a.query(
      `INSERT INTO payment_evidence (id,"schoolId","paymentId","fileKey","fileName","contentType","sizeBytes",sha256,"uploadedById") VALUES ($1,$2,$3,$4,'slip.png','image/png',10,'x',$5)`,
      [paymentEvidenceA, A, paymentA, `payments/${A}/${paymentA}/rls_slip.png`, userA],
    );
    // A refund request against that payment (stage 7a).
    await a.query(
      `INSERT INTO refund_request (id,"schoolId",number,"paymentId","invoiceId","studentId","amountMinor",currency,reason,"destinationType","idempotencyKey","requestedById","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,1000,'NGN','rls','MANUAL',$7,$6,now())`,
      [refundRequestA, A, `RFD-RLS-${refundRequestA.slice(0, 6)}`, paymentA, invoiceA, userA, "rls-" + refundRequestA],
    );
    // A settlement the provider reported, and the charge it covered (stage 7c).
    await a.query(
      `INSERT INTO settlement_import (id,"schoolId",provider,source,"importHash","rowCount","settlementsCreated","importedById") VALUES ($1,$2,'PAYSTACK','CSV',$3,1,1,$4)`,
      [settlementImportA, A, "rls-" + settlementImportA, userA],
    );
    await a.query(
      `INSERT INTO settlement (id,"schoolId","importId",provider,"providerSettlementId","settledOn",currency,"grossMinor","feeMinor","netMinor",source)
       VALUES ($1,$2,$3,'PAYSTACK',$4,'2026-10-15','NGN',50000,750,49250,'CSV')`,
      [settlementA, A, settlementImportA, "rls-" + settlementA],
    );
    await a.query(
      `INSERT INTO settlement_transaction (id,"schoolId","settlementId","providerReference",currency,"amountMinor","feeMinor","netMinor","matchStatus","matchedPaymentId")
       VALUES ($1,$2,$3,'PAY-ref-rls','NGN',50000,750,49250,'MATCHED',$4)`,
      [settlementLineA, A, settlementA, paymentA],
    );
    // A reconciliation case about that line (stage 7d).
    await a.query(
      `INSERT INTO reconciliation_case (id,"schoolId",number,type,"settlementTransactionId",currency,"actualMinor","differenceMinor",reason,"updatedAt")
       VALUES ($1,$2,$3,'AMOUNT_MISMATCH',$4,'NGN',50000,750,'rls case',now())`,
      [reconCaseA, A, `RC-RLS-${reconCaseA.slice(0, 6)}`, settlementLineA],
    );
    // A family's question about that bill, and its first message (stage 8c).
    await a.query(
      `INSERT INTO fee_query (id,"schoolId",number,category,"studentId","invoiceId","raisedById","lastMessageAt","updatedAt")
       VALUES ($1,$2,$3,'WRONG_AMOUNT',$4,$5,$4,now(),now())`,
      [feeQueryA, A, `FQ-RLS-${feeQueryA.slice(0, 6)}`, userA, invoiceA],
    );
    await a.query(
      `INSERT INTO fee_query_message (id,"schoolId","queryId","authorId","fromFamily",body) VALUES ($1,$2,$3,$4,true,'rls question')`,
      [feeQueryMessageA, A, feeQueryA, userA],
    );
    // A settlement account school A has had (the subaccount history).
    await a.query(
      `INSERT INTO school_settlement_account (id,"schoolId",status,"bankCode","accountLast4","subaccountCode","appliedAt","updatedAt")
       VALUES ($1,$2,'APPLIED','058','6789',$3,now(),now())`,
      [settlementAccountA, A, "ACCT_RLS_" + settlementAccountA.slice(0, 6)],
    );
    // Gateway chargeback/dispute against that payment.
    await a.query(
      `INSERT INTO payment_dispute (id,"schoolId","gatewayDisputeId","transactionReference","paymentId","invoiceId","amountMinor","updatedAt")
       VALUES ($1,$2,$3,'PAY-ref-rls',$4,$5,50000,now())`,
      [paymentDisputeA, A, "disp-" + paymentDisputeA, paymentA, invoiceA],
    );
    // Verified-webhook event log row resolved to school A.
    await a.query(
      `INSERT INTO gateway_event (id,"schoolId",gateway,"eventType",reference,payload)
       VALUES ($1,$2,'PAYSTACK','charge.success','PAY-ref-rls','{"event":"charge.success"}'::jsonb)`,
      [gatewayEventA, A],
    );
    // Dedicated virtual account for student userA.
    await a.query(
      `INSERT INTO student_virtual_account (id,"schoolId","studentId","customerCode","accountNumber","bankName","updatedAt")
       VALUES ($1,$2,$3,$4,'9900112233','Wema Bank',now())`,
      [virtualAccountA, A, userA, "CUS-rls-" + virtualAccountA],
    );
    // Installment tranche + credit-ledger entry.
    await a.query(
      `INSERT INTO invoice_installment (id,"schoolId","invoiceId",seq,"dueDate","amountMinor") VALUES ($1,$2,$3,1,now(),50000)`,
      [installmentA, A, invoiceA],
    );
    await a.query(
      `INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",reason) VALUES ($1,$2,$3,10000,'PREPAYMENT')`,
      [creditEntryA, A, userA],
    );
    await a.query(
      `INSERT INTO invoice_adjustment (id,"schoolId","invoiceId",kind,"amountMinor",reason,"requestedById","updatedAt")
       VALUES ($1,$2,$3,'DISCOUNT',5000,'rls case',$4,now())`,
      [adjustmentA, A, invoiceA, userA],
    );
    // Document vault: a report card for student userA
    await a.query(
      `INSERT INTO document (id,"schoolId","studentId",type,title,"storageKey","contentType","uploadedById","updatedAt")
       VALUES ($1,$2,$3,'REPORT_CARD','Report',$4,'application/pdf',$5,now())`,
      [documentA, A, userA, `schools/${A}/documents/${documentA}/report`, userA],
    );
    // Timetable: period + room + entry (class classA, teacher userA)
    await a.query(
      `INSERT INTO period (id,"schoolId",name,sequence,"startTime","endTime","updatedAt") VALUES ($1,$2,'P1',1,'08:00','08:45',now())`,
      [periodA, A],
    );
    await a.query(
      `INSERT INTO room (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'Room 1',now())`,
      [roomA, A],
    );
    await a.query(
      `INSERT INTO subject (id,"schoolId",name,code,"updatedAt") VALUES ($1,$2,'RLS Timetable Subject','RLSTT',now())`,
      [ttSubjectA, A],
    );
    await a.query(
      `INSERT INTO timetable_entry (id,"schoolId","classId","dayOfWeek","periodId",subject,"subjectId","teacherId","roomId","updatedAt")
       VALUES ($1,$2,$3,'MONDAY',$4,'RLS Timetable Subject',$7,$5,$6,now())`,
      [ttEntryA, A, classA, periodA, userA, roomA, ttSubjectA],
    );
    // Lesson cover on that entry (some Monday), reliever userA.
    await a.query(
      `INSERT INTO lesson_cover (id,"schoolId","timetableEntryId",date,"coveringTeacherId","assignedById","updatedAt")
       VALUES ($1,$2,$3,'2026-08-10',$4,$4,now())`,
      [lessonCoverA, A, ttEntryA, userA],
    );
    // Parent-teacher meeting slot + booking (teacher userA, student userA).
    await a.query(
      `INSERT INTO meeting_slot (id,"schoolId","teacherId","startsAt","endsAt","updatedAt")
       VALUES ($1,$2,$3,now() + interval '1 day',now() + interval '1 day' + interval '30 min',now())`,
      [meetingSlotA, A, userA],
    );
    // Hand-picked invitees of a SELECTED meeting.
    await a.query(
      `INSERT INTO meeting_invitee (id,"schoolId","slotId","parentId") VALUES ($1,$2,$3,$4)`,
      [meetingInviteeA, A, meetingSlotA, userA],
    );
    await a.query(
      `INSERT INTO meeting_cohost (id,"schoolId","slotId","teacherId") VALUES ($1,$2,$3,$4)`,
      [meetingCohostA, A, meetingSlotA, userA],
    );
    // A parent's request for a meeting — names a child, a parent and a teacher,
    // so the whole row is family contact about a minor.
    await a.query(
      `INSERT INTO meeting_request (id,"schoolId","parentId","studentId","teacherId",topic,status,"updatedAt")
       VALUES ($1,$2,$3,$3,$3,'PROGRESS','PENDING_TEACHER',now())`,
      [meetingRequestA, A, userA],
    );
    await a.query(
      `INSERT INTO meeting_booking (id,"schoolId","slotId","parentId","studentId","updatedAt")
       VALUES ($1,$2,$3,$4,$4,now())`,
      [meetingBookingA, A, meetingSlotA, userA],
    );
    // Exam logistics: schedule + sitting + one seat + one invigilator.
    await a.query(
      `INSERT INTO exam_schedule (id,"schoolId",title,"createdById","updatedAt") VALUES ($1,$2,'RLS Schedule',$3,now())`,
      [examScheduleA, A, userA],
    );
    // Platform feedback: a complaint from school A's user, plus a thread message.
    await a.query(
      `INSERT INTO platform_feedback (id,"schoolId","userId",kind,subject,body,"updatedAt") VALUES ($1,$2,$3,'COMPLAINT','RLS','hi',now())`,
      [platformFeedbackA, A, userA],
    );
    await a.query(
      `INSERT INTO platform_feedback_message (id,"schoolId","feedbackId","authorId","authorSide",body) VALUES ($1,$2,$3,$4,'SENDER','msg')`,
      [platformFeedbackMessageA, A, platformFeedbackA, userA],
    );
    await a.query(
      `INSERT INTO exam_sitting (id,"schoolId",title,date,"startsAt","endsAt",hall,"scheduleId","createdById","updatedAt")
       VALUES ($1,$2,'RLS Exam',now(),'09:00','11:00','Hall A',$3,$4,now())`,
      [examSittingA, A, examScheduleA, userA],
    );
    await a.query(
      `INSERT INTO exam_seat (id,"schoolId","sittingId","studentId","seatNo") VALUES ($1,$2,$3,$4,1)`,
      [examSeatA, A, examSittingA, userA],
    );
    await a.query(
      `INSERT INTO exam_invigilator (id,"schoolId","sittingId","staffId") VALUES ($1,$2,$3,$4)`,
      [examInvigilatorA, A, examSittingA, userA],
    );
    // Exam attendance: the APPEND-ONLY per-sitting register (who actually sat the
    // exam). Distinct from the daily class register — see rls/97.
    await a.query(
      `INSERT INTO exam_attendance (id,"schoolId","sittingId","studentId",status,"markedById") VALUES ($1,$2,$3,$4,'PRESENT',$4)`,
      [examAttendanceA, A, examSittingA, userA],
    );
    // Scan event (append-only movement log).
    await a.query(
      `INSERT INTO scan_event (id,"schoolId","memberId","scannedById",purpose,"createdAt") VALUES ($1,$2,$3,$3,'CHECK_IN',now())`,
      [scanEventA, A, userA],
    );
    // CSP generator input: one unavailable slot for teacher userA.
    await a.query(
      `INSERT INTO teacher_unavailability (id,"schoolId","teacherId","dayOfWeek","periodId") VALUES ($1,$2,$3,'FRIDAY',$4)`,
      [teacherUnavailA, A, userA, periodA],
    );
    // Security: a privilege grant for userA
    await a.query(
      `INSERT INTO privilege_grant (id,"schoolId","userId",permission,reason,status,"requestedById","updatedAt")
       VALUES ($1,$2,$3,'fee.manage','test','PENDING',$3,now())`,
      [grantA, A, userA],
    );
    await a.query(
      `INSERT INTO erasure_request (id,"schoolId","studentId","requestedById",reason,"updatedAt") VALUES ($1,$2,$3,$3,'x',now())`,
      [erasureA, A, userA],
    );
    await a.query(
      `INSERT INTO school_event (id,"schoolId",title,"startsAt","createdById","updatedAt") VALUES ($1,$2,'E',now(),$3,now())`,
      [eventA, A, userA],
    );
    await a.query(
      `INSERT INTO message_thread (id,"schoolId",subject,"createdById","updatedAt") VALUES ($1,$2,'S',$3,now())`,
      [threadA, A, userA],
    );
    // Dead & Wounded game (step 3): a game + a player + a guess + a result in A.
    await a.query(
      `INSERT INTO game (id,"schoolId","difficultyLength","createdById","updatedAt") VALUES ($1,$2,4,$3,now())`,
      [gameA, A, userA],
    );
    await a.query(
      `INSERT INTO game_player (id,"schoolId","gameId","userId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [gamePlayerA, A, gameA, userA],
    );
    await a.query(
      `INSERT INTO guess (id,"schoolId","gameId","guesserId","targetId",value,dead,wounded) VALUES ($1,$2,$3,$4,$4,'1234',1,2)`,
      [guessA, A, gameA, gamePlayerA],
    );
    await a.query(
      `INSERT INTO game_result (id,"schoolId","gameId","userId",rank,"guessCount",outcome,"updatedAt") VALUES ($1,$2,$3,$4,1,3,'WON',now())`,
      [gameResultA, A, gameA, userA],
    );
    // League/Knockout (step 4): a competition + a standing in A.
    await a.query(
      `INSERT INTO competition (id,"schoolId",type,name,"difficultyLength","startAt","endAt","createdById","updatedAt") VALUES ($1,$2,'LEAGUE','L',4,now(),now(),$3,now())`,
      [competitionA, A, userA],
    );
    await a.query(
      `INSERT INTO standing (id,"schoolId","competitionId","userId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [standingA, A, competitionA, userA],
    );
    // Per-school game settings (step 7).
    await a.query(
      `INSERT INTO game_settings (id,"schoolId","updatedAt") VALUES ($1,$2,now())`,
      [gameSettingsA, A],
    );
    // Live Quiz: a quiz + question + session + participant + answer in A.
    await a.query(
      `INSERT INTO live_quiz (id,"schoolId",title,theme,difficulty,"createdById","updatedAt") VALUES ($1,$2,'Geo','GEOGRAPHY','MEDIUM',$3,now())`,
      [liveQuizA, A, userA],
    );
    await a.query(
      `INSERT INTO live_quiz_question (id,"schoolId","quizId","orderIndex",prompt,choices,"answerIndex") VALUES ($1,$2,$3,0,'Q?',$4::jsonb,0)`,
      [liveQuizQuestionA, A, liveQuizA, '["A","B"]'],
    );
    await a.query(
      `INSERT INTO live_quiz_session (id,"schoolId","quizId","hostId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [liveQuizSessionA, A, liveQuizA, userA],
    );
    await a.query(
      `INSERT INTO live_quiz_participant (id,"schoolId","sessionId","userId") VALUES ($1,$2,$3,$4)`,
      [liveQuizParticipantA, A, liveQuizSessionA, userA],
    );
    await a.query(
      `INSERT INTO live_quiz_answer (id,"schoolId","sessionId","participantId","questionIndex","choiceIndex",correct,"elapsedMs",points) VALUES ($1,$2,$3,$4,0,0,true,500,700)`,
      [liveQuizAnswerA, A, liveQuizSessionA, liveQuizParticipantA],
    );
    // Hangman: a round + a player in A.
    await a.query(
      `INSERT INTO hangman_game (id,"schoolId","classId","hostId",difficulty,word,"updatedAt") VALUES ($1,$2,$3,$4,'MEDIUM','VOLCANO',now())`,
      [hangmanGameA, A, classA, userA],
    );
    await a.query(
      `INSERT INTO hangman_player (id,"schoolId","gameId","userId",guessed,"updatedAt") VALUES ($1,$2,$3,$4,$5::jsonb,now())`,
      [hangmanPlayerA, A, hangmanGameA, userA, "[]"],
    );
    // Typing Race: a race + a racer in A.
    await a.query(
      `INSERT INTO typing_race (id,"schoolId","classId","hostId",difficulty,passage,"updatedAt") VALUES ($1,$2,$3,$4,'EASY','type this',now())`,
      [typingRaceA, A, classA, userA],
    );
    await a.query(
      `INSERT INTO typing_racer (id,"schoolId","raceId","userId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [typingRacerA, A, typingRaceA, userA],
    );
    // Checkers: one game in A (board is a JSON array; empty is fine for isolation).
    await a.query(
      `INSERT INTO checkers_game (id,"schoolId","createdById","blackUserId",board,"updatedAt") VALUES ($1,$2,$3,$3,$4::jsonb,now())`,
      [checkersGameA, A, userA, "[]"],
    );
    // Chess: one game in A (board/castling JSON; content irrelevant to isolation).
    await a.query(
      `INSERT INTO chess_game (id,"schoolId","createdById","whiteUserId",board,castling,"updatedAt") VALUES ($1,$2,$3,$3,$4::jsonb,$5::jsonb,now())`,
      [chessGameA, A, userA, "[]", "{}"],
    );
    // Referral: school A's code + one conversion (referredSchoolId is any uuid —
    // isolation is what's under test, not the billing flow).
    await a.query(
      `INSERT INTO school_referral_code (id,"schoolId",code,"createdById","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [referralCodeA, A, `RLS-${referralCodeA.slice(0, 8)}`, userA],
    );
    await a.query(
      `INSERT INTO school_referral_conversion (id,"schoolId","referredSchoolId","referredSchoolName","rewardMonths","newPeriodEnd") VALUES ($1,$2,$3,'Referred School',3,now())`,
      [referralConversionA, A, randomUUID()],
    );
    // Message credits: one purchase entry in A.
    await a.query(
      `INSERT INTO message_credit_entry (id,"schoolId","deltaCredits",reason) VALUES ($1,$2,100,'PURCHASE')`,
      [messageCreditA, A],
    );
    // Legal clickwrap: one acceptance row in A.
    await a.query(
      `INSERT INTO legal_acceptance (id,"schoolId","userId","docVersion",context) VALUES ($1,$2,$3,'1.0','IN_APP')`,
      [legalAcceptanceA, A, userA],
    );
    // Growth agent ledger + group registry (platform-only; app role DENY-ALL).
    await a.query(
      `INSERT INTO agent (id,name,email,code,"commissionBp","updatedAt") VALUES ($1,'RLS Agent','agent@rls.test',$2,500,now())`,
      [agentX, `RLS-${agentX.slice(0, 8)}`],
    );
    await a.query(
      `INSERT INTO agent_commission (id,"agentId","schoolId","paymentRef","amountMinor") VALUES ($1,$2,$3,'rls-ref',100000)`,
      [agentCommissionA, agentX, A],
    );
    await a.query(`INSERT INTO school_group (id,name,"updatedAt") VALUES ($1,'RLS Group',now())`, [schoolGroupX]);
    await a.query(
      `INSERT INTO school_group_member (id,"groupId","schoolId") VALUES ($1,$2,$3)`,
      [schoolGroupMemberA, schoolGroupX, A],
    );
    // CBT: bank → question → exam → sitting chain in A.
    await a.query(
`INSERT INTO subject (id,"schoolId",name,code,"updatedAt") VALUES ($1,$2,'RLS CBT Subject','RLSCBT',now())`,
      [cbtSubjectA, A],
    );
    await a.query(
            `INSERT INTO cbt_question_bank (id,"schoolId",name,"subjectId","createdById","updatedAt") VALUES ($1,$2,'RLS Bank',$4,$3,now())`,
      [cbtBankA, A, userA, cbtSubjectA],
    );
    await a.query(
      `INSERT INTO cbt_question (id,"schoolId","bankId",prompt,choices,"answerIndex") VALUES ($1,$2,$3,'2+2?',$4::jsonb,1)`,
      [cbtQuestionA, A, cbtBankA, '["3","4"]'],
    );
    await a.query(
      `INSERT INTO cbt_exam (id,"schoolId","bankId",title,"questionCount","durationMinutes","startAt","endAt","createdById","updatedAt")
       VALUES ($1,$2,$3,'RLS Exam',1,30,now(),now() + interval '1 day',$4,now())`,
      [cbtExamA, A, cbtBankA, userA],
    );
    await a.query(
      `INSERT INTO cbt_sitting (id,"schoolId","examId","studentId","questionIds") VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [cbtSittingA, A, cbtExamA, userA, JSON.stringify([cbtQuestionA])],
    );
    await a.query(
      `INSERT INTO cbt_theory_answer (id,"schoolId","examId","sittingId","questionId","studentId",text,"updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,'an essay',now())`,
      [cbtTheoryAnswerA, A, cbtExamA, cbtSittingA, cbtQuestionA, userA],
    );
    // Ultimate (step 8): an arena competition (cross-tenant) + the tenant-scoped
    // enrollment/consent/entry-link governance rows for school A.
    await a.query(
      `INSERT INTO ultimate_competition (id,name,"difficultyLength","startAt","endAt","createdById","updatedAt") VALUES ($1,'U',4,now(),now(),$2,now())`,
      [ultimateCompA, userA],
    );
    await a.query(
      `INSERT INTO ultimate_enrollment (id,"schoolId","competitionId","enrolledById") VALUES ($1,$2,$3,$4)`,
      [ultimateEnrollA, A, ultimateCompA, userA],
    );
    await a.query(
      `INSERT INTO ultimate_consent (id,"schoolId","studentId","grantedById","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [ultimateConsentA, A, userA, userA],
    );
    await a.query(
      `INSERT INTO ultimate_participant (id,"competitionId","schoolId",handle,"updatedAt") VALUES ($1,$2,$3,'acer',now())`,
      [ultimateParticipantA, ultimateCompA, A],
    );
    await a.query(
      `INSERT INTO ultimate_entry_link (id,"schoolId","competitionId","userId","participantId",handle) VALUES ($1,$2,$3,$4,$5,'acer')`,
      [ultimateLinkA, A, ultimateCompA, userA, ultimateParticipantA],
    );
    // LMS learning content + quiz attempt + forum post (tenant-scoped).
    await a.query(
      `INSERT INTO lms_content (id,"schoolId","classId",type,title,body,"authorId","updatedAt") VALUES ($1,$2,$3,'LESSON','L','{}'::jsonb,$4,now())`,
      [lmsContentA, A, classA, userA],
    );
    await a.query(
      `INSERT INTO quiz_attempt (id,"schoolId","contentId","studentId",answers,score,total) VALUES ($1,$2,$3,$4,'{}'::jsonb,1,1)`,
      [quizAttemptA, A, lmsContentA, userA],
    );
    await a.query(
      `INSERT INTO forum_post (id,"schoolId","contentId","authorId",body) VALUES ($1,$2,$3,$4,'hi')`,
      [forumPostA, A, lmsContentA, userA],
    );
    await a.query(
      `INSERT INTO lms_progress (id,"schoolId","contentId","studentId",status,"updatedAt") VALUES ($1,$2,$3,$4,'COMPLETED',now())`,
      [lmsProgressA, A, lmsContentA, userA],
    );
    await a.query(
      `INSERT INTO lms_submission (id,"schoolId","contentId","studentId",text,status,"updatedAt") VALUES ($1,$2,$3,$4,'my work','SUBMITTED',now())`,
      [lmsSubmissionA, A, lmsContentA, userA],
    );
    await a.query(
      `INSERT INTO lms_module (id,"schoolId","classId",title,"updatedAt") VALUES ($1,$2,$3,'Module 1',now())`,
      [lmsModuleA, A, classA],
    );
    await a.query(
      `INSERT INTO lms_content_revision (id,"schoolId","contentId",version,type,title,"authorId") VALUES ($1,$2,$3,1,'LESSON','v1',$4)`,
      [lmsContentRevisionA, A, lmsContentA, userA],
    );
    await a.query(
      `INSERT INTO lms_live_session (id,"schoolId","classId",title,provider,"joinUrl","startsAt","hostId","updatedAt") VALUES ($1,$2,$3,'Live','JITSI','https://meet.jit.si/x',now(),$4,now())`,
      [liveSessionA, A, classA, userA],
    );
    await a.query(
      `INSERT INTO lms_live_attendance (id,"schoolId","sessionId","studentId") VALUES ($1,$2,$3,$4)`,
      [liveAttendanceA, A, liveSessionA, userA],
    );
    await a.query(
      `INSERT INTO lms_award (id,"schoolId","classId","studentId",badge,"awardedById") VALUES ($1,$2,$3,$4,'QUIZ_MASTER',$5)`,
      [lmsAwardA, A, classA, userA, userA],
    );
    await a.query(
      `INSERT INTO xapi_statement (id,"schoolId","actorId",verb,"objectId","objectName","classId") VALUES ($1,$2,$3,'completed','content:x','Intro',$4)`,
      [xapiStatementA, A, userA, classA],
    );
    // Platform billing: an append-only subscription payment for school A.
    await a.query(
      `INSERT INTO platform_subscription_payment
         (id,"schoolId",plan,"billingCycle",seats,"amountMinor",reference,status,"initiatedById","updatedAt")
       VALUES ($1,$2,'STANDARD','TERM',1,1000,$3,'PENDING',$4,now())`,
      [subPaymentA, A, `SUBR-${subPaymentA}`, userA],
    );
    // HR: an employment record for staff userA.
    await a.query(
      `INSERT INTO employee (id,"schoolId","userId","jobTitle","startDate","updatedAt") VALUES ($1,$2,$3,'Teacher',current_date,now())`,
      [employeeA, A, userA],
    );
    // LMS relationship/junction rows (class membership + guardianship). The
    // class TEACHER is `class.supervisorId` — a column on a table already
    // covered here, not a join row of its own.
    await a.query(`UPDATE "class" SET "supervisorId" = $2 WHERE id = $1`, [classA, userA]);
    // Subjects: a catalog subject + a class subject/teacher offering.
    await a.query(
      `INSERT INTO subject (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'Mathematics',now())`,
      [subjectA, A],
    );
    await a.query(
      `INSERT INTO class_subject_teacher (id,"schoolId","classId","subjectId","teacherId") VALUES ($1,$2,$3,$4,$5)`,
      [classSubjectA, A, classA, subjectA, userA],
    );
    // Bulk SIS import batch (maker-checker; uploaded by userA).
    await a.query(
      `INSERT INTO student_import_batch (id,"schoolId","uploadedById",rows,"updatedAt") VALUES ($1,$2,$3,'[]'::jsonb,now())`,
      [importBatchA, A, userA],
    );
    // Bulk PARENT import batch (maker-checker; uploaded by userA).
    await a.query(
      `INSERT INTO parent_import_batch (id,"schoolId","uploadedById",rows,"updatedAt") VALUES ($1,$2,$3,'[]'::jsonb,now())`,
      [parentImportBatchA, A, userA],
    );
    // Promotion batch (maker-checker; source classA, no target = graduation).
    await a.query(
      `INSERT INTO promotion_batch (id,"schoolId","sourceClassId","studentIds","initiatedById","updatedAt") VALUES ($1,$2,$3,'[]'::jsonb,$4,now())`,
      [promotionBatchA, A, classA, userA],
    );
    // Academic calendar: a session + a term.
    await a.query(
      `INSERT INTO academic_session (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'2025/2026',now())`,
      [sessionA, A],
    );
    await a.query(
      `INSERT INTO term (id,"schoolId","sessionId",name,sequence,"updatedAt") VALUES ($1,$2,$3,'First Term',1,now())`,
      [termA, A, sessionA],
    );
    // Fee schedule tree (rls/116) — FKs to session/term, so seeded after them.
    await a.query(`INSERT INTO fee_category (id,"schoolId",code,name,"updatedAt") VALUES ($1,$2,'TUITION','Tuition',now())`, [feeCategoryA, A]);
    await a.query(
      `INSERT INTO fee_schedule (id,"schoolId",name,"sessionId","termId",currency,"dueDate","lineageId","createdById","updatedAt")
       VALUES ($1,$2,'Term fees',$3,$4,'NGN','2026-01-15',$1,$5,now())`,
      [feeScheduleA, A, sessionA, termA, userA],
    );
    await a.query(
      `INSERT INTO fee_schedule_item (id,"schoolId","scheduleId","categoryId",name,"amountMinor") VALUES ($1,$2,$3,$4,'Tuition',5000000)`,
      [feeScheduleItemA, A, feeScheduleA, feeCategoryA],
    );
    await a.query(
      `INSERT INTO fee_eligibility_rule (id,"schoolId","scheduleId","scheduleItemId",kind) VALUES ($1,$2,$3,$4,'BOARDING')`,
      [feeRuleA, A, feeScheduleA, feeScheduleItemA],
    );
    await a.query(
      `INSERT INTO fee_generation_run (id,"schoolId","scheduleId","startedById") VALUES ($1,$2,$3,$4)`,
      [feeRunA, A, feeScheduleA, userA],
    );
    await a.query(
      `INSERT INTO document_sequence (id,"schoolId",kind,year,"updatedAt") VALUES ($1,$2,'INVOICE',2026,now())`,
      [docSequenceA, A],
    );
    await a.query(
      `INSERT INTO student_discount (id,"schoolId","studentId","discountType","percentBp",currency,"sessionId",reason,"requestedById","updatedAt")
       VALUES ($1,$2,$3,'PERCENT',1000,'NGN',$4,'rls case',$3,now())`,
      [studentDiscountA, A, userA, sessionA],
    );
    await a.query(
      `INSERT INTO payment_attempt (id,"schoolId",reference,"invoiceId","payerId",provider,currency,"invoiceAmountMinor","chargedMinor","updatedAt")
       VALUES ($1,$2,$3,$4,$5,'PAYSTACK','NGN',1000,1000,now())`,
      [paymentAttemptA, A, "RLS-ATT-" + paymentAttemptA, invoiceA, userA],
    );
    // Subject syllabus (the term scheme of work) + one week under it. Placed
    // AFTER term: it FKs to term as well as to class, subject and user.
    await a.query(
      `INSERT INTO subject_syllabus (id,"schoolId","classId","subjectId","termId","ownerId","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,now())`,
      [syllabusA, A, classA, subjectA, termA, userA],
    );
    await a.query(
      `INSERT INTO subject_syllabus_item (id,"schoolId","syllabusId",week,topic,"updatedAt") VALUES ($1,$2,$3,1,'Week 1','now'::timestamp)`,
      [syllabusItemA, A, syllabusA],
    );
    // Per-term attendance rollup (derived totals for an ENDED term).
    await a.query(
      `INSERT INTO attendance_term_rollup (id,"schoolId","termId","classId","studentId",present,absent,late,excused,total)
       VALUES ($1,$2,$3,$4,$5,10,1,0,0,11)`,
      [attendanceRollupA, A, termA, classA, userA],
    );
    // Owner-granted, time-bound platform duty. Tenant-scoped to its org exactly
    // like every other table, which is the point of storing it this way.
    await a.query(
      `INSERT INTO platform_delegation (id,"schoolId","userId",permission,reason,"grantedById","expiresAt","updatedAt")
       VALUES ($1,$2,$3,'platform.onboarding.review','cover',$3,now() + interval '7 days',now())`,
      [platformDelegationA, A, userA],
    );
    // GDPR breach register: the 72-hour clock is per-school, like everything else.
    await a.query(
      `INSERT INTO data_breach_incident (id,"schoolId",title,description,"discoveredAt","reportedById","updatedAt")
       VALUES ($1,$2,'Test incident','desc',now(),$3,now())`,
      [breachIncidentA, A, userA],
    );
    // Mobile-money intent: what WE asked a payer for. Tenant-scoped like every
    // other financial record.
    await a.query(
      `INSERT INTO mobile_money_intent (id,"schoolId",reference,provider,"invoiceId","amountMinor",currency,msisdn,"updatedAt")
       VALUES ($1,$2,$3,'MPESA',$4,50000,'KES','254712345678',now())`,
      [mmIntentA, A, "MM-RLS-" + mmIntentA.slice(0, 8), invoiceA],
    );
    // A year archive for school A — the long-term retrieval artifact.
    await a.query(
      `INSERT INTO school_archive (id,"schoolId",label,"storageKey",checksum,"sizeBytes",sections,"createdById")
       VALUES ($1,$2,'2025/2026',$3,'deadbeef',1024,'{}'::jsonb,$4)`,
      [schoolArchiveA, A, "schools/" + A + "/archives/rls-" + schoolArchiveA.slice(0, 8) + ".json", userA],
    );
    // Term-weighted subject result (student userA, subjectA, termA/sessionA).
    await a.query(
      `INSERT INTO subject_result (id,"schoolId","sessionId","termId","classId","subjectId","studentId",exam,total,grade,status,"updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,80,48,'D','DRAFT',now())`,
      [subjectResultA, A, sessionA, termA, classA, subjectA, userA],
    );
    // Report-card remark (student userA, termA).
    await a.query(
      `INSERT INTO report_card_remark (id,"schoolId","studentId","termId","classTeacherRemark","updatedAt")
       VALUES ($1,$2,$3,$4,'Good progress.',now())`,
      [reportCardRemarkA, A, userA, termA],
    );
    // Report-card attestation (student userA, termA) — rls/112. What the card
    // carries instead of a signature, so it is a named person's approval of a
    // named child's marks: cross-tenant reach here would let another school read
    // both.
    await a.query(
      `INSERT INTO report_card_attestation (id,"schoolId","studentId","termId",code,
         "approvedById","approvedByName","approvedByRole","approvedAt",subjects,"contentHash","updatedAt")
       VALUES ($1,$2,$3,$4,'ABCD1234EFGH',$5,'Mrs Head','Principal',now(),'[]'::jsonb,'deadbeef',now())`,
      [reportCardAttestationA, A, userA, termA, userA],
    );
    // Behavioural trait rating (student userA, termA) — rls/107.
    await a.query(
      `INSERT INTO student_trait_rating (id,"schoolId","studentId","termId","traitKey",score,"updatedAt")
       VALUES ($1,$2,$3,$4,'obedience',4,now())`,
      [studentTraitRatingA, A, userA, termA],
    );
    // The platform recording that it paid school A the fee money it held — rls/108.
    await a.query(
      `INSERT INTO platform_settlement_release
         (id,"schoolId","amountMinor",currency,"paymentCount",reference,"releasedById","updatedAt")
       VALUES ($1,$2,50000,'NGN',2,'BANK-REF-1',$3,now())`,
      [settlementReleaseA, A, userA],
    );
    // School money the platform holds that is not a bill payment — rls/131.
    await a.query(
      `INSERT INTO platform_held_receipt (id,"schoolId",source,reference,currency,"amountMinor","studentId")
       VALUES ($1,$2,'PREPAYMENT',$3,'NGN',25000,$4)`,
      [heldReceiptA, A, "PRE-RLS-" + heldReceiptA.slice(0, 8), userA],
    );
    // What school A asks an applicant's family for, and one birth certificate
    // that arrived against it — rls/109, rls/110. The submission's subject is an
    // ADMISSION_APPLICATION, i.e. somebody who is not yet a pupil: the whole
    // reason these rows are not in the Vault.
    await a.query(
      `INSERT INTO document_requirement
         (id,"schoolId","appliesTo",key,label,mandatory,"createdById","updatedAt")
       VALUES ($1,$2,'STUDENT_ADMISSION','birth_certificate','Birth certificate',true,$3,now())`,
      [documentRequirementA, A, userA],
    );
    await a.query(
      `INSERT INTO document_submission
         (id,"schoolId","subjectKind","subjectId","requirementId","storageKey","contentType",status,"updatedAt")
       VALUES ($1,$2,'ADMISSION_APPLICATION',$3,$4,$5,'application/pdf','UPLOADED',now())`,
      [documentSubmissionA, A, randomUUID(), documentRequirementA, `schools/${A}/submissions/${documentSubmissionA}.pdf`],
    );
    // Per-term subject selection (student userA picking subjectA).
    await a.query(
      `INSERT INTO subject_selection (id,"schoolId","sessionId","termId","classId","studentId","subjectIds","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,now())`,
      [subjectSelectionA, A, sessionA, termA, classA, userA, JSON.stringify([subjectA])],
    );
    // School announcement (created by userA).
    await a.query(
      `INSERT INTO announcement (id,"schoolId",title,body,"createdById","updatedAt") VALUES ($1,$2,'Hi','Body',$3,now())`,
      [announcementA, A, userA],
    );
    // Scholarship application (student userA in school A; programId is a scalar
    // uuid to the global program — no DB FK — so it purges any time before school).
    await a.query(
      `INSERT INTO scholarship_application (id,"schoolId","programId","studentId","applicantId","applicantRole",status,"updatedAt")
       VALUES ($1,$2,$3,$4,$5,'parent','SUBMITTED',now())`,
      [scholarshipApplicationA, A, randomUUID(), userA, userA],
    );
    // Hostel + room + allocation (student userA in school A).
    await a.query(
      `INSERT INTO hostel (id,"schoolId",name,type,"updatedAt") VALUES ($1,$2,'Hostel A','MIXED',now())`,
      [hostelA, A],
    );
    await a.query(
      `INSERT INTO hostel_room (id,"schoolId","hostelId","roomNumber",capacity,"rentMinor","updatedAt") VALUES ($1,$2,$3,'R1',2,50000,now())`,
      [hostelRoomA, A, hostelA],
    );
    await a.query(
      `INSERT INTO hostel_allocation (id,"schoolId","roomId","studentId") VALUES ($1,$2,$3,$4)`,
      [hostelAllocationA, A, hostelRoomA, userA],
    );
    // Transport: vehicle + route + stop + assignment (student userA).
    await a.query(
      `INSERT INTO vehicle (id,"schoolId",name,capacity,"updatedAt") VALUES ($1,$2,'Bus 1',40,now())`,
      [vehicleA, A],
    );
    await a.query(
      `INSERT INTO transport_route (id,"schoolId",name,"vehicleId","fareMode","flatFareMinor","updatedAt") VALUES ($1,$2,'Route 1',$3,'FLAT',30000,now())`,
      [transportRouteA, A, vehicleA],
    );
    await a.query(
      `INSERT INTO route_stop (id,"schoolId","routeId",name,sequence,"fareMinor","updatedAt") VALUES ($1,$2,$3,'Stop 1',1,30000,now())`,
      [routeStopA, A, transportRouteA],
    );
    await a.query(
      `INSERT INTO transport_assignment (id,"schoolId","routeId","stopId","passengerId","passengerType","updatedAt") VALUES ($1,$2,$3,$4,$5,'STUDENT',now())`,
      [transportAssignmentA, A, transportRouteA, routeStopA, userA],
    );
    // Hostel expansion: roll-call attendance, exeat, incident (school A).
    await a.query(
      `INSERT INTO hostel_attendance (id,"schoolId","hostelId","studentId",date,"takenById","updatedAt") VALUES ($1,$2,$3,$4,now(),$5,now())`,
      [hostelAttendanceA, A, hostelA, userA, userA],
    );
    await a.query(
      `INSERT INTO hostel_exeat (id,"schoolId","hostelId","studentId",reason,"departAt","expectedReturnAt","requestedById","updatedAt")
       VALUES ($1,$2,$3,$4,'Weekend',now(),now() + interval '2 days',$5,now())`,
      [hostelExeatA, A, hostelA, userA, userA],
    );
    await a.query(
      `INSERT INTO hostel_incident (id,"schoolId","hostelId",title,"reportedById","updatedAt") VALUES ($1,$2,$3,'Broken bed',$4,now())`,
      [hostelIncidentA, A, hostelA, userA],
    );
    // Transport expansion: trip, boarding, maintenance, location (school A).
    await a.query(
      `INSERT INTO transport_trip (id,"schoolId","routeId","departTime","updatedAt") VALUES ($1,$2,$3,'07:30',now())`,
      [transportTripA, A, transportRouteA],
    );
    await a.query(
      `INSERT INTO transport_boarding (id,"schoolId","routeId","passengerId",date,"recordedById") VALUES ($1,$2,$3,$4,now(),$5)`,
      [transportBoardingA, A, transportRouteA, userA, userA],
    );
    await a.query(
      `INSERT INTO vehicle_maintenance (id,"schoolId","vehicleId",type,date,"recordedById") VALUES ($1,$2,$3,'SERVICE',now(),$4)`,
      [vehicleMaintenanceA, A, vehicleA, userA],
    );
    await a.query(
      `INSERT INTO vehicle_location (id,"schoolId","vehicleId",lat,lng) VALUES ($1,$2,$3,6.5,3.4)`,
      [vehicleLocationA, A, vehicleA],
    );
    // Academic: a non-teaching day for school A.
    await a.query(
      `INSERT INTO school_holiday (id,"schoolId",name,"startDate","endDate","createdById","updatedAt") VALUES ($1,$2,'Mid-term break',now(),now(),$3,now())`,
      [schoolHolidayA, A, userA],
    );
    // Library: book + loan (borrower userA).
    await a.query(
      `INSERT INTO library_book (id,"schoolId",title,barcode,"totalCopies","availableCopies","updatedAt") VALUES ($1,$2,'Book A','BC-A',3,2,now())`,
      [libraryBookA, A],
    );
    await a.query(
      `INSERT INTO book_loan (id,"schoolId","bookId","borrowerId","dueAt","updatedAt") VALUES ($1,$2,$3,$4,now() + interval '14 days',now())`,
      [bookLoanA, A, libraryBookA, userA],
    );
    // Task: task + assignment + comment (creator + assignee userA).
    await a.query(
      `INSERT INTO task (id,"schoolId",title,"createdById","updatedAt") VALUES ($1,$2,'Task A',$3,now())`,
      [taskA, A, userA],
    );
    await a.query(
      `INSERT INTO task_assignment (id,"schoolId","taskId","assigneeId","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [taskAssignmentA, A, taskA, userA],
    );
    await a.query(
      `INSERT INTO task_comment (id,"schoolId","taskId","authorId",body) VALUES ($1,$2,$3,$4,'Hi')`,
      [taskCommentA, A, taskA, userA],
    );
    // Poll: poll + option + vote (voter userA).
    await a.query(
      `INSERT INTO poll (id,"schoolId",question,"createdById","updatedAt") VALUES ($1,$2,'Q?',$3,now())`,
      [pollA, A, userA],
    );
    await a.query(
      `INSERT INTO poll_option (id,"schoolId","pollId",label) VALUES ($1,$2,$3,'Yes')`,
      [pollOptionA, A, pollA],
    );
    await a.query(
      `INSERT INTO poll_vote (id,"schoolId","pollId","optionId","voterId") VALUES ($1,$2,$3,$4,$5)`,
      [pollVoteA, A, pollA, pollOptionA, userA],
    );
    // Discussion: group + post + comment (author userA).
    await a.query(
      `INSERT INTO discussion_group (id,"schoolId",name,"createdById","updatedAt") VALUES ($1,$2,'G',$3,now())`,
      [discussionGroupA, A, userA],
    );
    await a.query(
      `INSERT INTO discussion_post (id,"schoolId","groupId","authorId",body,"updatedAt") VALUES ($1,$2,$3,$4,'P',now())`,
      [discussionPostA, A, discussionGroupA, userA],
    );
    await a.query(
      `INSERT INTO discussion_comment (id,"schoolId","postId","authorId",body) VALUES ($1,$2,$3,$4,'C')`,
      [discussionCommentA, A, discussionPostA, userA],
    );
    // Discipline: complaint + assignee + evidence + entry (complainant/against userA).
    await a.query(
      `INSERT INTO discipline_complaint (id,"schoolId",subject,"complainantId","againstId","updatedAt") VALUES ($1,$2,'S',$3,$4,now())`,
      [disciplineComplaintA, A, userA, userA],
    );
    await a.query(
      `INSERT INTO discipline_assignee (id,"schoolId","complaintId","assigneeId") VALUES ($1,$2,$3,$4)`,
      [disciplineAssigneeA, A, disciplineComplaintA, userA],
    );
    await a.query(
      `INSERT INTO discipline_evidence (id,"schoolId","complaintId","uploadedById","fileKey","fileName") VALUES ($1,$2,$3,$4,'k','f.png')`,
      [disciplineEvidenceA, A, disciplineComplaintA, userA],
    );
    await a.query(
      `INSERT INTO discipline_entry (id,"schoolId","complaintId","authorId",body) VALUES ($1,$2,$3,$4,'note')`,
      [disciplineEntryA, A, disciplineComplaintA, userA],
    );
    // Certificate: issued ID card (subject + issuer userA).
    await a.query(
      `INSERT INTO issued_certificate (id,"schoolId",type,"subjectId","issuedById",serial) VALUES ($1,$2,'ID_CARD',$3,$4,'ID-X')`,
      [issuedCertificateA, A, userA, userA],
    );
    // Alumni + Form (creator + respondent userA).
    await a.query(
      `INSERT INTO alumnus (id,"schoolId",name,"createdById","updatedAt") VALUES ($1,$2,'Old Boy',$3,now())`,
      [alumnusA, A, userA],
    );
    await a.query(
      `INSERT INTO form (id,"schoolId",title,"createdById","updatedAt") VALUES ($1,$2,'Survey',$3,now())`,
      [formA, A, userA],
    );
    await a.query(
      `INSERT INTO form_response (id,"schoolId","formId","respondentId") VALUES ($1,$2,$3,$4)`,
      [formResponseA, A, formA, userA],
    );
    await a.query(
      `INSERT INTO enrollment (id,"schoolId","classId","studentId") VALUES ($1,$2,$3,$4)`,
      [enrollmentA, A, classA, userA],
    );
    await a.query(
      `INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`,
      [parentChildA, A, userA, userA],
    );
    // RBAC assignment: a global role row + a tenant-scoped user_role link.
    await a.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [roleX, `role-${roleX}`]);
    await a.query(
      `INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`,
      [userRoleA, A, userA, roleX],
    );
    // Integrity: consent + a retention-run record + a student exemption + draft/telemetry.
    await a.query(
      `INSERT INTO integrity_consent (id,"schoolId","studentId","grantedById") VALUES ($1,$2,$3,$3)`,
      [integrityConsentA, A, userA],
    );
    await a.query(
      `INSERT INTO integrity_retention_run (id,"schoolId","retentionDays",cutoff,"signalsDeleted","draftsDeleted","telemetryDeleted",trigger,"startedAt")
       VALUES ($1,$2,30,now(),0,0,0,'MANUAL',now())`,
      [retentionRunA, A],
    );
    await a.query(
      `INSERT INTO student_integrity_exemption (id,"schoolId","studentId",reason,"grantedById") VALUES ($1,$2,$3,'accommodation',$3)`,
      [exemptionA, A, userA],
    );
    await a.query(
      `INSERT INTO submission_draft (id,"schoolId","submissionId",sequence,"contentHash") VALUES ($1,$2,$3,1,'h')`,
      [draftA, A, submissionA],
    );
    await a.query(
      `INSERT INTO submission_telemetry (id,"schoolId","submissionId",kind,payload) VALUES ($1,$2,$3,'PASTE','{}'::jsonb)`,
      [telemetryA, A, submissionA],
    );
    // Messaging: a message + a participant on threadA.
    await a.query(
      `INSERT INTO message (id,"schoolId","threadId","senderId",body) VALUES ($1,$2,$3,$4,'hi')`,
      [messageA, A, threadA, userA],
    );
    await a.query(
      `INSERT INTO thread_participant (id,"schoolId","threadId","userId") VALUES ($1,$2,$3,$4)`,
      [threadParticipantA, A, threadA, userA],
    );
    // Platform subscription (one row per school) + a public admissions application.
    await a.query(
      `INSERT INTO school_subscription (id,"schoolId","updatedAt") VALUES ($1,$2,now())`,
      [schoolSubA, A],
    );
    await a.query(
      `INSERT INTO admission_application (id,"schoolId","applicantName","applicantEmail","childName","updatedAt") VALUES ($1,$2,'Parent','p@t','Kid',now())`,
      [admissionA, A],
    );
    // HR leave / salary / payroll (employeeA seeded above is the salary target).
    await a.query(
      `INSERT INTO leave_type (id,"schoolId",name,"daysPerYear","updatedAt") VALUES ($1,$2,'Annual',20,now())`,
      [leaveTypeA, A],
    );
    await a.query(
      `INSERT INTO leave_balance (id,"schoolId","userId","leaveTypeId",year,"updatedAt") VALUES ($1,$2,$3,$4,2026,now())`,
      [leaveBalanceA, A, userA, leaveTypeA],
    );
    await a.query(
      `INSERT INTO leave_request (id,"schoolId","userId","leaveTypeId","startDate","endDate",days,"updatedAt") VALUES ($1,$2,$3,$4,current_date,current_date,1,now())`,
      [leaveReqA, A, userA, leaveTypeA],
    );
    await a.query(
      `INSERT INTO salary_change_request (id,"schoolId","employeeId","requestedById","updatedAt") VALUES ($1,$2,$3,$4,now())`,
      [salaryChangeA, A, employeeA, userA],
    );
    await a.query(
      `INSERT INTO payroll_run (id,"schoolId","periodYear","periodMonth","runById","updatedAt") VALUES ($1,$2,2026,1,$3,now())`,
      [payrollRunA, A, userA],
    );
    await a.query(
      `INSERT INTO payslip (id,"schoolId","payrollRunId","userId") VALUES ($1,$2,$3,$4)`,
      [payslipA, A, payrollRunA, userA],
    );
    await a.query(
      `INSERT INTO pay_component (id,"schoolId","userId",kind,name,"amountMinor","createdById","updatedAt") VALUES ($1,$2,$3,'ALLOWANCE','Housing',1000,$3,now())`,
      [payComponentA, A, userA],
    );
    await a.query(
      `INSERT INTO staff_loan (id,"schoolId","userId",purpose,"principalEnc","monthlyEnc","balanceEnc","requestedById","updatedAt") VALUES ($1,$2,$3,'test','x','x','x',$3,now())`,
      [staffLoanA, A, userA],
    );
    await a.query(
      `INSERT INTO loan_repayment (id,"schoolId","loanId","payrollRunId","userId","amountEnc") VALUES ($1,$2,$3,$4,$5,'x')`,
      [loanRepaymentA, A, staffLoanA, payrollRunA, userA],
    );
    await a.query(
      `INSERT INTO staff_attendance (id,"schoolId","userId",date,status,source,"markedById","updatedAt") VALUES ($1,$2,$3,'2026-07-01','PRESENT','ADMIN',$3,now())`,
      [staffAttendanceA, A, userA],
    );
    await a.query(
      `INSERT INTO staff_attendance_event (id,"schoolId","userId",date,kind,at,source) VALUES ($1,$2,$3,'2026-07-01','IN',now(),'BIOMETRIC')`,
      [staffAttendanceEventA, A, userA],
    );
    await a.query(
      `INSERT INTO attendance_kiosk (id,"schoolId","secretEnc","updatedById","updatedAt") VALUES ($1,$2,'x',$3,now())`,
      [attendanceKioskA, A, userA],
    );
    await a.query(
      `INSERT INTO duty_assignment (id,"schoolId","userId",date,title,"startTime","endTime","assignedById","updatedAt") VALUES ($1,$2,$3,'2026-07-05','Night watch','22:00','06:00',$3,now())`,
      [dutyAssignmentA, A, userA],
    );
    await a.query(
      `INSERT INTO employment_change_request (id,"schoolId","userId",type,"requestedById","updatedAt") VALUES ($1,$2,$3,'CONFIRMATION',$3,now())`,
      [employmentChangeA, A, userA],
    );
    await a.query(
      `INSERT INTO staff_exit (id,"schoolId","userId",type,"lastWorkingDay","settlementEnc","initiatedById","updatedAt") VALUES ($1,$2,$3,'RESIGNATION','2026-08-31','x',$3,now())`,
      [staffExitA, A, userA],
    );
    await a.query(
      `INSERT INTO attendance_device (id,"schoolId",name,"deviceId","secretEnc","createdById","updatedAt") VALUES ($1,$2,'Gate','dev1','x',$3,now())`,
      [attendanceDeviceA, A, userA],
    );
    await a.query(
      `INSERT INTO biometric_enrollment (id,"schoolId","deviceUserId","userId","createdById","updatedAt") VALUES ($1,$2,'42',$3,$3,now())`,
      [biometricEnrollA, A, userA],
    );
    // HR staff lifecycle: a checklist (+ item), a document, a training record.
    await a.query(
      `INSERT INTO staff_checklist (id,"schoolId","userId",type,"createdById","updatedAt") VALUES ($1,$2,$3,'ONBOARDING',$3,now())`,
      [staffChecklistA, A, userA],
    );
    await a.query(
      `INSERT INTO staff_checklist_item (id,"schoolId","checklistId",label) VALUES ($1,$2,$3,'Sign contract')`,
      [staffChecklistItemA, A, staffChecklistA],
    );
    await a.query(
      `INSERT INTO staff_document (id,"schoolId","userId",kind,name,"createdById","updatedAt") VALUES ($1,$2,$3,'CONTRACT','Contract',$3,now())`,
      [staffDocumentA, A, userA],
    );
    await a.query(
      `INSERT INTO training_record (id,"schoolId","userId",title,"createdById","updatedAt") VALUES ($1,$2,$3,'First Aid',$3,now())`,
      [trainingRecordA, A, userA],
    );
    // HR appraisal + disciplinary case (+ entry).
    await a.query(
      `INSERT INTO appraisal (id,"schoolId","userId","reviewerId",period,"createdById","updatedAt") VALUES ($1,$2,$3,$3,'2026-H1',$3,now())`,
      [appraisalA, A, userA],
    );
    await a.query(
      `INSERT INTO disciplinary_case (id,"schoolId","userId",title,"openedById","updatedAt") VALUES ($1,$2,$3,'Lateness',$3,now())`,
      [disciplinaryCaseA, A, userA],
    );
    await a.query(
      `INSERT INTO disciplinary_entry (id,"schoolId","caseId",note,"authorId") VALUES ($1,$2,$3,'Initial note',$4)`,
      [disciplinaryEntryA, A, disciplinaryCaseA, userA],
    );
    // HR recruitment: a requisition + an applicant.
    await a.query(
      `INSERT INTO job_requisition (id,"schoolId",title,"createdById","updatedAt") VALUES ($1,$2,'Teacher',$3,now())`,
      [jobReqA, A, userA],
    );
    await a.query(
      `INSERT INTO applicant (id,"schoolId","requisitionId",name,email,"createdById","updatedAt") VALUES ($1,$2,$3,'Jane','jane@x',$4,now())`,
      [applicantA, A, jobReqA, userA],
    );
    await a.query(
      `INSERT INTO school_branding (id,"schoolId","updatedAt") VALUES ($1,$2,now())`,
      [schoolBrandingA, A],
    );
  });

  afterAll(async () => {
    const a = adminPool;
    for (const t of [
      "audit_log",
      "school_branding",
      // Hostel — child rows before room before hostel (FK order).
      "hostel_attendance",
      "hostel_exeat",
      "hostel_incident",
      "hostel_allocation",
      "hostel_room",
      "hostel",
      // Transport — child rows before assignment/stop/route/vehicle.
      "transport_boarding",
      "transport_trip",
      "vehicle_maintenance",
      "vehicle_location",
      "transport_assignment",
      "school_holiday",
      "route_stop",
      "transport_route",
      "vehicle",
      // Library — loan before book.
      "book_loan",
      "library_book",
      // Task — comment + assignment before task.
      "task_comment",
      "task_assignment",
      "task",
      // Poll — vote + option before poll.
      "poll_vote",
      "poll_option",
      "poll",
      // Discussion — comment + post before group.
      "discussion_comment",
      "discussion_post",
      "discussion_group",
      // Discipline — children before complaint.
      "discipline_entry",
      "discipline_evidence",
      "discipline_assignee",
      "discipline_complaint",
      // Certificate — append-only log (cleaned via admin pool).
      "issued_certificate",
      // Alumni + Form — response before form.
      "alumnus",
      "form_response",
      "form",
      // HR recruitment — applicant before requisition.
      "applicant",
      "job_requisition",
      // HR appraisals / disciplinary — entry before case.
      "disciplinary_entry",
      "disciplinary_case",
      "appraisal",
      // HR staff lifecycle — items before checklist.
      "staff_checklist_item",
      "staff_checklist",
      "staff_document",
      "training_record",
      // HR leave / salary / payroll — children first (payslip before payroll_run).
      "payslip",
      "loan_repayment",
      "staff_loan",
      "pay_component",
      "staff_attendance_event",
      "staff_attendance",
      "attendance_kiosk",
      "attendance_device",
      "biometric_enrollment",
      "duty_assignment",
      "employment_change_request",
      "staff_exit",
      "payroll_run",
      "salary_change_request",
      "leave_request",
      "leave_balance",
      "leave_type",
      // Newly-covered tenant tables — child rows; safe to purge first (none are
      // parents of the tables listed below).
      "employee",
      // SIS import batch + announcement: FK to school only (scalar author) — leaves.
      "student_import_batch",
      "parent_import_batch",
      "announcement",
      // promotion_batch references class (source/target) AND term -> purge before
      // both; term references academic_session -> term before session.
      "promotion_batch",
      "report_card_remark",
      // FKs to term -> purge before term.
      "report_card_attestation",
      // document_submission FKs to document_requirement -> child first.
      "document_submission",
      "document_requirement",
      // FKs to term -> purge before term.
      "student_trait_rating",
      // A held receipt FKs to the release that paid it -> child first.
      "platform_held_receipt",
      "platform_settlement_release",
      // Syllabus before term: subject_syllabus FKs to term, so deleting term
      // first leaves the plan behind and the next run collides on it.
      "subject_syllabus_item",
      "subject_syllabus",
      // Fee schedules FK to session/term (and each other) -> children first.
      "document_sequence",
      "student_discount",
      "fee_eligibility_rule",
      "fee_schedule_item",
      "fee_generation_run",
      "fee_schedule",
      "fee_category",
      "term",
      "academic_session",
      // class_subject_teacher references class + subject + user -> purge first;
      // subject is its parent (and FK-free of class), so it follows.
      "class_subject_teacher",
      "enrollment",
      "parent_child",
      "user_role",
      "integrity_consent",
      "integrity_retention_run",
      "student_integrity_exemption",
      "submission_draft",
      "submission_telemetry",
      "school_subscription",
      "admission_application",
      // Platform billing payment references school/user — delete before them.
      "platform_subscription_payment",
      // LMS content children (forum/quiz/progress) before lms_content; lms_content before class/user.
      "forum_post",
      "quiz_attempt",
      "lms_progress",
      "lms_submission",
      "lms_module",
      "lms_content_revision",
      "lms_live_attendance",
      "lms_live_session",
      "lms_award",
      "xapi_statement",
      "lms_content",
      // game children before game (FK), game before competition (game.competitionId
      // FK), standing before competition, competition before user/school.
      "guess",
      "game_result",
      "game_player",
      "game",
      "standing",
      "competition",
      "game_settings",
      // Live Quiz: children (answer/participant) → session → question → quiz.
      "live_quiz_answer",
      "live_quiz_participant",
      "live_quiz_session",
      "live_quiz_question",
      "live_quiz",
      // Hangman: player → game.
      "hangman_player",
      "hangman_game",
      // Typing Race: racer → race.
      "typing_racer",
      "typing_race",
      "checkers_game",
      "chess_game",
      "school_referral_conversion",
      "school_referral_code",
      "message_credit_entry",
      "cbt_theory_answer",
      "cbt_sitting",
      "cbt_exam",
      "cbt_question",
      "cbt_question_bank",
      "legal_acceptance",
      // Ultimate: bridge/governance + participant are schoolId-scoped; the arena
      // `ultimate_competition` has NO schoolId (cross-tenant) → deleted by id below.
      "ultimate_entry_link",
      "ultimate_enrollment",
      "ultimate_consent",
      "ultimate_participant",
      "message",
      "thread_participant",
      "message_thread",
      "school_event",
      "erasure_request",
      "privilege_grant",
      "teacher_unavailability",
      "scan_event",
      "attendance_term_rollup",
      "platform_delegation",
      "data_breach_incident",
      "mobile_money_intent",
      "school_archive",
      "exam_attendance",
      "exam_invigilator",
      "exam_seat",
      "exam_sitting",
      "exam_schedule",
      "platform_feedback_message",
      "platform_feedback",
      "meeting_request",
      "meeting_invitee",
      "meeting_cohost",
      "meeting_booking",
      "meeting_slot",
      "lesson_cover",
      "timetable_entry",
      "subject",
      "period",
      "room",
      "document",
      "workflow_audit_log",
      "grade",
      // subject_result / subject_selection: only real FK is schoolId -> school
      // (session/term/class/subject/student are scalar uuids), so they purge
      // any time before school.
      "subject_result",
      "subject_selection",
      "scholarship_application",
      // attachment.requestId -> workflow_request, so the file goes first.
      "workflow_attachment",
      "pending_upload",
      "workflow_request",
      "submission",
      "assessment",
      // attendance_session.classId -> class, so attendance must be purged first.
      "attendance_record",
      "attendance_session",
      "class",
      "gateway_event",
      "student_virtual_account",
      "student_credit_entry",
      "invoice_installment",
      "invoice_adjustment",
      // An attempt FKs to its invoice, its payer and the payment it became.
      "payment_attempt",
      "payment_dispute",
      "school_settlement_account",
      "fee_query_message", "fee_query", "reconciliation_case", "settlement_transaction", "settlement", "settlement_import",
      "refund_request", "payment_evidence", "receipt", "statement_issue", "offline_submission", "payment_allocation", "payment",
      "invoice_line_item",
      "invoice",
      "fee_item",
      "notification_preference",
      "notification_delivery",
      "notification",
      "emergency_contact",
      "medical_record",
      "student_profile",
    ]) {
      await a.query(`DELETE FROM ${t} WHERE "schoolId" = ANY($1)`, [[A, B]]);
    }
    // Cross-tenant arena competition has no schoolId — delete by id.
    await a.query(`DELETE FROM ultimate_competition WHERE id = $1`, [ultimateCompA]);
    // Platform-only ledgers: child rows (schoolId-scoped) before the GLOBAL
    // agent / school_group parents (no schoolId — delete by id).
    await a.query(`DELETE FROM agent_commission WHERE id = $1`, [agentCommissionA]);
    await a.query(`DELETE FROM agent WHERE id = $1`, [agentX]);
    await a.query(`DELETE FROM school_group_member WHERE id = $1`, [schoolGroupMemberA]);
    await a.query(`DELETE FROM school_group WHERE id = $1`, [schoolGroupX]);
    await a.query(`DELETE FROM "user" WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await a.query(`DELETE FROM school WHERE id = ANY($1)`, [[A, B]]);
    // Global (RLS-exempt) role row created for the user_role case — delete by id.
    await a.query(`DELETE FROM role WHERE id = $1`, [roleX]);
    await appPool.end();
    await adminPool.end();
  });

  async function asApp<T>(school: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await appPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.current_school_id', $1, true)", [school]);
      return await fn(c);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  }

  const cases: Array<[string, string]> = [
    ["user", userA],
    ["class", classA],
    ["assessment", assessmentA],
    ["submission", submissionA],
    ["grade", gradeA],
    ["subject_result", subjectResultA],
    ["subject_selection", subjectSelectionA],
    ["scholarship_application", scholarshipApplicationA],
    ["workflow_request", workflowReqA],
    ["workflow_attachment", workflowAttachmentA],
    ["pending_upload", pendingUploadA],
    ["student_profile", profileA],
    ["emergency_contact", contactA],
    ["medical_record", medicalA],
    ["attendance_session", attSessionA],
    ["attendance_record", attRecordA],
    ["notification", notifA],
    ["notification_preference", notifPrefA],
    ["notification_delivery", notifDeliveryA],
    ["fee_item", feeItemA],
    ["invoice", invoiceA],
    ["invoice_line_item", lineItemA],
    ["payment", paymentA],
    ["payment_dispute", paymentDisputeA],
    ["gateway_event", gatewayEventA],
    ["student_virtual_account", virtualAccountA],
    ["invoice_installment", installmentA],
    ["student_credit_entry", creditEntryA],
    ["invoice_adjustment", adjustmentA],
    ["fee_category", feeCategoryA],
    ["fee_schedule", feeScheduleA],
    ["fee_schedule_item", feeScheduleItemA],
    ["fee_eligibility_rule", feeRuleA],
    ["fee_generation_run", feeRunA],
    ["document_sequence", docSequenceA],
    ["student_discount", studentDiscountA],
    ["payment_attempt", paymentAttemptA],
    ["payment_allocation", allocationA],
    ["receipt", receiptA],
    ["statement_issue", statementIssueA],
    ["offline_submission", offlineSubmissionA],
    ["payment_evidence", paymentEvidenceA],
    ["refund_request", refundRequestA],
    ["settlement_import", settlementImportA],
    ["settlement", settlementA],
    ["settlement_transaction", settlementLineA],
    ["reconciliation_case", reconCaseA],
    ["fee_query", feeQueryA],
    ["fee_query_message", feeQueryMessageA],
    ["school_settlement_account", settlementAccountA],
    ["user_name_token", nameTokenA],
    ["document", documentA],
    ["period", periodA],
    ["room", roomA],
    ["timetable_entry", ttEntryA],
    ["lesson_cover", lessonCoverA],
    ["meeting_slot", meetingSlotA],
    ["meeting_invitee", meetingInviteeA],
    ["meeting_cohost", meetingCohostA],
    ["meeting_request", meetingRequestA],
    ["meeting_booking", meetingBookingA],
    ["exam_schedule", examScheduleA],
    ["platform_feedback", platformFeedbackA],
    ["platform_feedback_message", platformFeedbackMessageA],
    ["exam_sitting", examSittingA],
    ["attendance_term_rollup", attendanceRollupA],
    ["platform_delegation", platformDelegationA],
    ["data_breach_incident", breachIncidentA],
    ["mobile_money_intent", mmIntentA],
    ["school_archive", schoolArchiveA],
    ["exam_attendance", examAttendanceA],
    ["exam_seat", examSeatA],
    ["exam_invigilator", examInvigilatorA],
    ["scan_event", scanEventA],
    ["teacher_unavailability", teacherUnavailA],
    ["privilege_grant", grantA],
    ["erasure_request", erasureA],
    ["school_event", eventA],
    ["message_thread", threadA],
    ["game", gameA],
    ["game_player", gamePlayerA],
    ["guess", guessA],
    ["game_result", gameResultA],
    ["competition", competitionA],
    ["standing", standingA],
    ["game_settings", gameSettingsA],
    ["live_quiz", liveQuizA],
    ["live_quiz_question", liveQuizQuestionA],
    ["live_quiz_session", liveQuizSessionA],
    ["live_quiz_participant", liveQuizParticipantA],
    ["live_quiz_answer", liveQuizAnswerA],
    ["hangman_game", hangmanGameA],
    ["hangman_player", hangmanPlayerA],
    ["typing_race", typingRaceA],
    ["typing_racer", typingRacerA],
    ["checkers_game", checkersGameA],
    ["chess_game", chessGameA],
    ["school_referral_code", referralCodeA],
    ["school_referral_conversion", referralConversionA],
    ["message_credit_entry", messageCreditA],
    ["legal_acceptance", legalAcceptanceA],
    ["cbt_question_bank", cbtBankA],
    ["cbt_question", cbtQuestionA],
    ["cbt_exam", cbtExamA],
    ["cbt_sitting", cbtSittingA],
    ["cbt_theory_answer", cbtTheoryAnswerA],
    ["subject_syllabus", syllabusA],
    ["subject_syllabus_item", syllabusItemA],
    ["lms_content", lmsContentA],
    ["quiz_attempt", quizAttemptA],
    ["forum_post", forumPostA],
    ["lms_progress", lmsProgressA],
    ["lms_submission", lmsSubmissionA],
    ["lms_module", lmsModuleA],
    ["lms_content_revision", lmsContentRevisionA],
    ["lms_live_session", liveSessionA],
    ["lms_live_attendance", liveAttendanceA],
    ["lms_award", lmsAwardA],
    ["xapi_statement", xapiStatementA],
    ["platform_subscription_payment", subPaymentA],
    ["employee", employeeA],
    ["enrollment", enrollmentA],
    ["parent_child", parentChildA],
    ["user_role", userRoleA],
    ["integrity_consent", integrityConsentA],
    ["integrity_retention_run", retentionRunA],
    ["student_integrity_exemption", exemptionA],
    ["submission_draft", draftA],
    ["submission_telemetry", telemetryA],
    ["message", messageA],
    ["thread_participant", threadParticipantA],
    ["school_subscription", schoolSubA],
    ["admission_application", admissionA],
    ["ultimate_consent", ultimateConsentA],
    ["ultimate_enrollment", ultimateEnrollA],
    ["ultimate_entry_link", ultimateLinkA],
    ["leave_type", leaveTypeA],
    ["leave_balance", leaveBalanceA],
    ["leave_request", leaveReqA],
    ["salary_change_request", salaryChangeA],
    ["payroll_run", payrollRunA],
    ["payslip", payslipA],
    ["pay_component", payComponentA],
    ["staff_loan", staffLoanA],
    ["loan_repayment", loanRepaymentA],
    ["staff_attendance", staffAttendanceA],
    ["staff_attendance_event", staffAttendanceEventA],
    ["attendance_kiosk", attendanceKioskA],
    ["duty_assignment", dutyAssignmentA],
    ["employment_change_request", employmentChangeA],
    ["staff_exit", staffExitA],
    ["attendance_device", attendanceDeviceA],
    ["biometric_enrollment", biometricEnrollA],
    ["staff_checklist", staffChecklistA],
    ["staff_checklist_item", staffChecklistItemA],
    ["staff_document", staffDocumentA],
    ["training_record", trainingRecordA],
    ["appraisal", appraisalA],
    ["disciplinary_case", disciplinaryCaseA],
    ["disciplinary_entry", disciplinaryEntryA],
    ["job_requisition", jobReqA],
    ["applicant", applicantA],
    ["school_branding", schoolBrandingA],
    ["hostel", hostelA],
    ["hostel_room", hostelRoomA],
    ["hostel_allocation", hostelAllocationA],
    ["hostel_attendance", hostelAttendanceA],
    ["hostel_exeat", hostelExeatA],
    ["hostel_incident", hostelIncidentA],
    ["vehicle", vehicleA],
    ["transport_route", transportRouteA],
    ["route_stop", routeStopA],
    ["transport_assignment", transportAssignmentA],
    ["transport_trip", transportTripA],
    ["transport_boarding", transportBoardingA],
    ["vehicle_maintenance", vehicleMaintenanceA],
    ["vehicle_location", vehicleLocationA],
    ["school_holiday", schoolHolidayA],
    ["library_book", libraryBookA],
    ["book_loan", bookLoanA],
    ["task", taskA],
    ["task_assignment", taskAssignmentA],
    ["task_comment", taskCommentA],
    ["poll", pollA],
    ["poll_option", pollOptionA],
    ["poll_vote", pollVoteA],
    ["discussion_group", discussionGroupA],
    ["discussion_post", discussionPostA],
    ["discussion_comment", discussionCommentA],
    ["discipline_complaint", disciplineComplaintA],
    ["discipline_assignee", disciplineAssigneeA],
    ["discipline_evidence", disciplineEvidenceA],
    ["discipline_entry", disciplineEntryA],
    ["issued_certificate", issuedCertificateA],
    ["alumnus", alumnusA],
    ["form", formA],
    ["form_response", formResponseA],
    ["subject", subjectA],
    ["class_subject_teacher", classSubjectA],
    ["student_import_batch", importBatchA],
    ["parent_import_batch", parentImportBatchA],
    ["promotion_batch", promotionBatchA],
    ["academic_session", sessionA],
    ["term", termA],
    ["report_card_remark", reportCardRemarkA],
    ["report_card_attestation", reportCardAttestationA],
    ["student_trait_rating", studentTraitRatingA],
    ["platform_settlement_release", settlementReleaseA],
    ["platform_held_receipt", heldReceiptA],
    ["document_requirement", documentRequirementA],
    ["document_submission", documentSubmissionA],
    ["announcement", announcementA],
  ];

  // Platform-only money/governance ledgers (rls/72 agent_commission, rls/74
  // school_group_member): the app role holds NO grant and NO policy at all, so
  // even a school's OWN tenant context is refused — stronger than cross-tenant
  // deny. Only the privileged operator client may touch them.
  it.each([["agent_commission"], ["school_group_member"], ["platform_finance_month"], ["platform_finance_month_state"], ["platform_cost_config"]])(
    "the app role cannot read the platform-only %s ledger at all (deny-all)",
    async (table) => {
      await asApp(A, async (c) => {
        await expect(c.query(`SELECT 1 FROM "${table}"`)).rejects.toThrow(/permission denied/);
      });
      await asApp(B, async (c) => {
        await expect(c.query(`SELECT 1 FROM "${table}"`)).rejects.toThrow(/permission denied/);
      });
    },
  );

  it.each(cases)("school B cannot SELECT school A's %s; school A can", async (table, id) => {
    // Quote the table name — `user` is a SQL reserved word.
    await asApp(B, async (c) => {
      const r = await c.query(`SELECT 1 FROM "${table}" WHERE id = $1`, [id]);
      expect(r.rowCount).toBe(0); // invisible -> app returns 404, never "forbidden"
    });
    await asApp(A, async (c) => {
      const r = await c.query(`SELECT 1 FROM "${table}" WHERE id = $1`, [id]);
      expect(r.rowCount).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Coverage gate: prove the suite ITSELF stays exhaustive. Any table that is
  // tenant-scoped (has a `schoolId` column) AND has row-level security enabled
  // MUST be proven isolated — either by a SELECT-deny case above or an
  // append-only INSERT/UPDATE test. A NEW tenant table fails this test until it
  // gets a deny case, so the "every RLS policy gets a cross-tenant test" rule
  // (CLAUDE.md) can no longer be silently skipped.
  // ---------------------------------------------------------------------------
  it("every RLS-enabled tenant table has a cross-tenant deny case (coverage gate)", async () => {
    const covered = new Set<string>([
      ...cases.map(([t]) => t),
      "audit_log", // append-only test below
      "integrity_signal", // append-only test below
      "workflow_audit_log", // append-only test below
      "agent_commission", // deny-all test above (app role has NO access)
      "school_group_member", // deny-all test above (app role has NO access)
      "platform_finance_month", // deny-all test above — what a school costs to serve is not the school's to read
    ]);
    // Documented RLS-EXEMPT: cross-tenant BY DESIGN (carries no PII). It has a
    // schoolId for grouping but intentionally no RLS (see 21_ultimate_rls.sql),
    // so it won't appear in the query below — listed here for the record.
    const exempt = new Set<string>(["ultimate_participant"]);
    // relkind: 'r' ordinary table, 'p' PARTITIONED parent (audit_log). Include 'p'
    // so a table doesn't silently escape this gate merely by being partitioned.
    // Exclude individual partitions (relispartition): each one carries its own RLS
    // (defence in depth) but is covered by its PARENT's case here — and their names
    // roll monthly, so they can never be enumerated in `covered`.
    const { rows } = await adminPool.query<{ relname: string }>(`
      SELECT c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity = true
        AND c.relispartition = false
        AND EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = 'public' AND col.table_name = c.relname
            AND col.column_name = 'schoolId')
      ORDER BY 1`);
    const uncovered = rows
      .map((r) => r.relname)
      .filter((t) => !covered.has(t) && !exempt.has(t));
    expect(uncovered).toEqual([]);
  });

  /**
   * Golden Rule #1 enforced at the SCHEMA level — the companion to the RLS coverage
   * gate above.
   *
   * Every tenant table carries a schoolId, but for a long time only 105 of 176 had a
   * FOREIGN KEY to `school`, so nothing at the DB level stopped a row outliving the
   * school it names. Those orphans were never a security leak (no live tenant can
   * match a schoolId that no longer exists, so RLS hides them from everyone) but
   * they were permanent, uncountable debris that tenant-scoped code can never see to
   * clean up — 115 in the live DB and 530 in the test DB, all left by teardowns that
   * deleted a school without clearing its children.
   *
   * Migration 20261111000000_school_fk_integrity closed that, so ORPHANS ARE NOW
   * STRUCTURALLY IMPOSSIBLE rather than merely absent. This gate protects that
   * property: it asserts the constraint EXISTS, is VALIDATED (a NOT VALID constraint
   * would silently tolerate pre-existing orphans), and carries the right ON DELETE.
   *
   * Checking the schema beats re-counting rows: it is one query instead of 176, and
   * it fails when a new tenant table is added WITHOUT an FK — at the point the gap
   * is introduced, rather than once debris has already accumulated.
   *
   * Required ON DELETE is derived from the column, not hard-coded, so it cannot rot:
   *   - schoolId NOT NULL -> RESTRICT ('r'). A school must not be erasable while it
   *     still owns rows; offboarding is an explicit ordered procedure, never one
   *     statement that vaporises a customer's ledger and audit trail.
   *   - schoolId NULLABLE -> SET NULL ('n'). Only gateway_event, whose column is
   *     nullable BY DESIGN because a verified webhook is recorded before its tenant
   *     is resolved.
   */
  /**
   * Golden Rule #2 as a gate: RLS must actually be ENABLED on every tenant table.
   *
   * The coverage meta-test above only inspects tables where relrowsecurity is
   * already true — so a tenant table with RLS switched OFF is invisible to it and
   * passes silently. That is not hypothetical: attendance_term_rollup shipped to
   * the live stack with no RLS at all, because its prisma/rls file was written and
   * tested but never registered in docker-entrypoint.sh. The suite was green
   * throughout, since the test database had the file applied by hand.
   *
   * This closes that: a tenant table that is not RLS-protected fails here by name,
   * whether or not anyone remembered to add it to the cases list.
   */
  it("every tenant table has RLS ENABLED and FORCED (Golden Rule #2)", async () => {
    const { rows } = await adminPool.query<{ relname: string; enabled: boolean; forced: boolean }>(`
      SELECT c.relname, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relispartition = false
        AND EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = 'public' AND col.table_name = c.relname
            AND col.column_name = 'schoolId')
      ORDER BY 1`);

    // ultimate_participant is the ONE documented exemption: the cross-school arena
    // table is deliberately RLS-disabled (cross-tenant by design, carries no PII).
    const exemptFromRls = new Set(["ultimate_participant"]);

    const offenders = rows
      .filter((r) => !exemptFromRls.has(r.relname))
      .map((r) => (!r.enabled ? `${r.relname}: RLS DISABLED` : !r.forced ? `${r.relname}: RLS not FORCED` : null))
      .filter(Boolean);

    // FORCE matters as much as ENABLE: without it the table owner bypasses every
    // policy, and migrations/seeds run as exactly that owner.
    expect(offenders).toEqual([]);
    expect(rows.length).toBeGreaterThan(150);
  });

  /**
   * The COMPLEMENT of the gate above: a table with no `schoolId` at all.
   *
   * That gate asks whether every TENANT table is protected. Nothing asked the
   * other question — which tables are global — and CLAUDE.md's instruction about
   * them is "List them; never leave it implicit", which nothing enforced. A new
   * global table with no policies would arrive silently, and "it has no schoolId"
   * is not by itself a reason it should be readable by every tenant.
   *
   * Note what is NOT on this list: `plan_price`, `platform_fee_config`,
   * `promo_code`, `agent` and `school_group` are global — no schoolId — and
   * nonetheless have RLS ENABLED with restrictive policies (app role SELECT-only
   * or deny-all, writes through the privileged client). Being global is not the
   * same as being unprotected, and the prose that called them "RLS-exempt"
   * undersold what they actually do.
   */
  it("only the documented global tables have no row security at all", async () => {
    const { rows } = await adminPool.query<{ relname: string }>(`
      SELECT c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relispartition = false
        AND c.relrowsecurity = false
      ORDER BY 1`);

    const documented = new Set([
      // Prisma's own bookkeeping; not application data.
      "_prisma_migrations",
      // The platform registry and the global role/permission catalogue. Every
      // tenant legitimately reads these; the app role cannot write them.
      "school",
      "role",
      "permission",
      "role_permission",
      // The ONE deliberate cross-tenant surface: the Ultimate arena. Carries no
      // PII — an opaque participant id, a handle, a school name for grouping —
      // and de-anonymises only through the tenant-scoped entry link.
      "ultimate_competition",
      "ultimate_participant",
    ]);

    const undocumented = rows.map((r) => r.relname).filter((t) => !documented.has(t));
    expect(undocumented).toEqual([]);
    // And the list must not rot in the other direction: a table dropped from the
    // schema should be dropped from here too, or the next reader trusts a name
    // that means nothing.
    const actual = new Set(rows.map((r) => r.relname));
    expect([...documented].filter((t) => !actual.has(t))).toEqual([]);
  });

  it("every tenant table's schoolId is NOT NULL (Golden Rule #1, the other half)", async () => {
    // The FK test below checks the CONSTRAINT and its ON DELETE — and it uses
    // nullability to decide what to expect (`nullable ? "n" : "r"`), so it
    // ACCOMMODATES a nullable schoolId rather than challenging one. Nothing
    // asserted the rule itself: "EVERY tenant-scoped table has a non-null
    // school_id. No exceptions."
    //
    // It matters because of how RLS reads a NULL. Every policy is
    // `USING (schoolId = current_setting('app.current_school_id')::uuid)`, and
    // `NULL = anything` is NULL, which is not TRUE — so a row with no schoolId is
    // invisible to EVERY tenant. Not a leak (that is the safe direction) but a
    // silent orphan: written, acknowledged, and readable by nobody.
    const { rows } = await adminPool.query<{ relname: string }>(`
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN information_schema.columns col
        ON col.table_schema = 'public' AND col.table_name = c.relname
       AND col.column_name = 'schoolId' AND col.is_nullable = 'YES'
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relispartition = false
      ORDER BY 1`);

    // THE ONE documented exception, and it is named here rather than left to be
    // discovered: a verified gateway webhook is RECORDED BEFORE its tenant is
    // resolved from the event's own metadata, so `gateway_event` cannot have a
    // schoolId at insert time. Its schema says so, and its RLS is written for it
    // (INSERT with no GUC, tenant SELECT). An unresolved row is deliberately
    // invisible until resolution fills the column in.
    //
    // A NEW nullable schoolId is not an exception to add here — it is a table
    // whose rows no school will ever be able to read.
    const documented = new Set(["gateway_event"]);
    expect(rows.map((r) => r.relname).filter((t) => !documented.has(t))).toEqual([]);
    // Guard the guard: the exception must still exist, or this is asserting
    // nothing about a table that has been renamed away.
    expect(rows.map((r) => r.relname)).toContain("gateway_event");
  });

  it("every tenant table has a validated FK to school with the right ON DELETE (Golden Rule #1)", async () => {
    const { rows } = await adminPool.query<{
      relname: string;
      nullable: boolean;
      confdeltype: string | null;
      convalidated: boolean | null;
    }>(`
      SELECT c.relname,
             col.is_nullable = 'YES'          AS nullable,
             con.confdeltype::text            AS confdeltype,
             con.convalidated                 AS convalidated
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN information_schema.columns col
        ON col.table_schema = 'public' AND col.table_name = c.relname
       AND col.column_name = 'schoolId'
      LEFT JOIN pg_constraint con
        ON con.conrelid = c.oid AND con.contype = 'f'
       AND con.confrelid = 'school'::regclass
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relispartition = false
      ORDER BY 1`);

    // ultimate_participant is the ONE documented exemption, the same one the RLS
    // coverage gate above carves out: the cross-school arena table is deliberately
    // RLS-disabled and carries no Prisma relation ("keeps the arena standalone"), so
    // a db push-built database has no constraint to find.
    const exempt = new Set(["ultimate_participant"]);

    const offenders = rows
      .filter((r) => !exempt.has(r.relname))
      .map((r) => {
        const want = r.nullable ? "n" : "r";
        if (!r.confdeltype) return `${r.relname}: no FK to school`;
        if (!r.convalidated) return `${r.relname}: FK is NOT VALID`;
        if (r.confdeltype !== want)
          return `${r.relname}: ON DELETE '${r.confdeltype}', expected '${want}'`;
        return null;
      })
      .filter(Boolean);

    // A failure names the table and what is wrong. For a NEW tenant table the fix is
    // to add `school School @relation(fields: [schoolId], references: [id])` to its
    // Prisma model plus the back-relation on School — not to widen this exemption.
    expect(offenders).toEqual([]);
    // Guard the guard: if the table discovery query ever silently matched nothing,
    // the assertion above would pass vacuously.
    expect(rows.length).toBeGreaterThan(150);
  });

  /**
   * LEAST PRIVILEGE, AS A TEST RATHER THAN A PROMISE.
   *
   * Golden Rule #4 and half a dozen module notes state what the app role may not
   * do: an audit entry cannot be edited or removed, telemetry about minors can
   * only be deleted by the retention job's own role, a financial record is never
   * hard-deleted, a commission ledger is unreachable entirely. Every one of those
   * guarantees rested on a GRANT in an `rls/*.sql` file and on nobody later
   * adding a broader one.
   *
   * These were verified by hand against the running database and all held. This
   * pins them, because the failure mode is silent: a table whose privileges drift
   * still passes every functional test — the code simply becomes able to do
   * something the design says it cannot, and nothing says so until someone
   * deletes an audit row.
   *
   * Deliberately a small, explicit table: the point is the DOCUMENTED posture,
   * not whatever the database currently happens to have.
   */
  it("the app role's privileges match the documented posture (least privilege)", async () => {
    // APPEND_ONLY: written once, never changed or removed.
    const APPEND_ONLY = [
      // Where a payment's money went: moved only by a reversal row, never edited (stage 5).
      "payment_allocation",
      // A receipt a family holds must not change under them. No table-wide
      // UPDATE and no DELETE; voiding (6b) is a column-level grant on the four
      // void columns alone — pinned by the write-grant gate below — and the
      // trigger refuses anything but ISSUED -> VOID.
      "receipt",
      // A statement of account as issued: what its QR verifies must not change.
      "statement_issue",
      // Proof of payment (6c): a wrong file is answered by a right one beside it.
      "payment_evidence",
      // A refund request (7a): no table-wide UPDATE and no DELETE. Its PROGRESS
      // is a column-level grant pinned below — the amount, payment, invoice and
      // reason are never among them — and a trigger refuses illegal transitions.
      "refund_request",
      // Settlements (7c): what a provider reported is a record. A line's MATCH
      // is a column-level grant pinned below; its figures are never updated.
      "settlement_import",
      "settlement",
      "settlement_transaction",
      // A reconciliation case (7d): its DISCREPANCY is never updated; ownership
      // and outcome are a column-level grant pinned below, and a trigger refuses
      // any change after it closes.
      "reconciliation_case",
      // A family's question (8c): what it is about is never rewritten (status,
      // owner and close are a column grant, pinned below), and what was said in
      // its thread is never edited.
      "fee_query",
      "fee_query_message",
      "audit_log", // an audit trail that can be edited is not one
      "workflow_audit_log",
      "integrity_signal", // minors' telemetry — deletion belongs to the retention role
      "submission_draft",
      "submission_telemetry",
      "disciplinary_entry", // the history of a staff case is tamper-evident
      "scan_event",
      // A correction to the staff register must not rewrite the scan it
      // contradicts, or the record stops being evidence.
      "staff_attendance_event",
      "student_credit_entry", // ledgers are summed, never amended
      "message_credit_entry",
      "school_referral_conversion",
      "gateway_event",
    ];
    // NO_DELETE: a financial record may be corrected, never made to disappear.
    const NO_DELETE = ["payment", "invoice", "payment_dispute", "platform_subscription_payment"];
    // READ_ONLY: operator-owned; writes go through the privileged client.
    // user_name_token: written only by the SECURITY DEFINER trigger on "user".
    const READ_ONLY = ["plan_price", "user_name_token"];
    // DENY_ALL: the app role holds nothing at all.
    const DENY_ALL = ["agent_commission", "settlement_hold", "platform_finance_month", "platform_finance_month_state", "platform_cost_config"];

    const { rows } = await adminPool.query<{ table_name: string; privs: string }>(`
      SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privs
      FROM information_schema.role_table_grants
      WHERE grantee = 'major_user' AND table_schema = 'public'
      GROUP BY table_name`);
    const privsOf = new Map(rows.map((r) => [r.table_name, r.privs]));

    const offenders: string[] = [];
    const check = (table: string, want: string) => {
      const got = privsOf.get(table);
      // An absent table is reported, not skipped: silently passing on a table
      // that no longer exists is how this kind of test rots.
      if (got === undefined && want !== "") return offenders.push(`${table}: no grants found (renamed or not applied?)`);
      if ((got ?? "") !== want) offenders.push(`${table}: '${got ?? "(none)"}', expected '${want || "(none)"}'`);
    };
    for (const t of APPEND_ONLY) check(t, "INSERT,SELECT");
    for (const t of NO_DELETE) check(t, "INSERT,SELECT,UPDATE");
    for (const t of READ_ONLY) check(t, "SELECT");
    for (const t of DENY_ALL) {
      if (privsOf.has(t)) offenders.push(`${t}: '${privsOf.get(t)}', expected NO grants at all`);
    }

    // A failure names the table and both sides. If a NEW grant is genuinely
    // intended, change the list here in the same commit as the rls/*.sql file —
    // that is the point of the test, not an obstacle to it.
    expect(offenders).toEqual([]);
  });

  it("gateway_event: the app role can INSERT with NO tenant GUC (webhook context), null-school rows are invisible to tenants, and UPDATE is denied", async () => {
    const id = randomUUID();
    // System-context INSERT (no GUC set) — the webhook writes before tenant resolution.
    const raw = await appPool.connect();
    try {
      await raw.query(
        `INSERT INTO gateway_event (id,"schoolId",gateway,"eventType",payload) VALUES ($1,NULL,'STRIPE','test','{}'::jsonb)`,
        [id],
      );
    } finally {
      raw.release();
    }
    // Null-school rows are invisible under ANY tenant context.
    await asApp(A, async (c) => {
      const r = await c.query(`SELECT 1 FROM gateway_event WHERE id = $1`, [id]);
      expect(r.rowCount).toBe(0);
    });
    // Immutable: UPDATE privilege revoked.
    await asApp(A, async (c) => {
      await expect(c.query(`UPDATE gateway_event SET gateway='tamper' WHERE id = $1`, [id])).rejects.toThrow();
    });
    await adminPool.query(`DELETE FROM gateway_event WHERE id = $1`, [id]);
  });

  it("a supplied document cannot be DELETED by the app role, only superseded", async () => {
    // The distinctive posture of rls/110, and the coverage gate above cannot see
    // it. These rows are identity documents about minors and job applicants: a
    // rejected family's file must eventually go, but that is a scheduled
    // retention sweep on the PRIVILEGED client, never something a request path
    // can do. In the ordinary flow nothing deletes — a bad file is REJECTED with
    // a reason and superseded, which keeps the trail of what was supplied and
    // who judged it.
    await asApp(A, async (c) => {
      // Reading and correcting one's own school's rows is allowed...
      const r = await c.query(`SELECT status FROM document_submission WHERE id = $1`, [documentSubmissionA]);
      expect(r.rowCount).toBe(1);
      await c.query(`UPDATE document_submission SET status = 'VERIFIED' WHERE id = $1`, [documentSubmissionA]);
    });
    // ...but removing one is not, even inside the school that owns it.
    await asApp(A, async (c) => {
      await expect(
        c.query(`DELETE FROM document_submission WHERE id = $1`, [documentSubmissionA]),
      ).rejects.toThrow();
    });
    // Put it back as the other cases expect to find it.
    await adminPool.query(`UPDATE document_submission SET status = 'UPLOADED' WHERE id = $1`, [documentSubmissionA]);
  });

  it("audit_log is append-only: INSERT allowed, UPDATE denied", async () => {
    // INSERT under tenant A is allowed for the app role.
    await asApp(A, async (c) => {
      await c.query(
        `INSERT INTO audit_log (id,"schoolId","actorId",action,entity,"entityId")
         VALUES (gen_random_uuid(),$1,$2,'test','x','y')`,
        [A, userA],
      );
    });
    // UPDATE is denied (no policy + privilege revoked).
    await asApp(A, async (c) => {
      await expect(
        c.query(`UPDATE audit_log SET action='tamper' WHERE "schoolId" = $1`, [A]),
      ).rejects.toThrow();
    });
  });

  it("integrity_signal is append-only: INSERT allowed, UPDATE denied", async () => {
    await asApp(A, async (c) => {
      await c.query(
        `INSERT INTO integrity_signal (id,"schoolId","submissionId",type,severity,source,confidence,evidence)
         VALUES (gen_random_uuid(),$1,$2,'PASTE','INFO','CLIENT',0,'{}'::jsonb)`,
        [A, submissionA],
      );
    });
    await asApp(A, async (c) => {
      await expect(
        c.query(`UPDATE integrity_signal SET severity='HIGH' WHERE "schoolId" = $1`, [A]),
      ).rejects.toThrow();
    });
  });

  it("exam_attendance is append-only: INSERT allowed, UPDATE and DELETE denied", async () => {
    // An exam absence has consequences — a resit, a withheld grade, a malpractice
    // enquiry — so a mark must not be quietly rewritable. A correction is a NEW row
    // and the latest one wins, which keeps the fact that it changed, and who changed
    // it, in the record. DELETE is checked too: erasing the row would hide the
    // correction entirely, which UPDATE-only protection would still allow.
    await asApp(A, async (c) => {
      await c.query(
        `INSERT INTO exam_attendance (id,"schoolId","sittingId","studentId",status,"markedById")
         VALUES (gen_random_uuid(),$1,$2,$3,'ABSENT',$3)`,
        [A, examSittingA, userA],
      );
    });
    await asApp(A, async (c) => {
      await expect(
        c.query(`UPDATE exam_attendance SET status='PRESENT' WHERE "schoolId" = $1`, [A]),
      ).rejects.toThrow();
    });
    await asApp(A, async (c) => {
      await expect(c.query(`DELETE FROM exam_attendance WHERE "schoolId" = $1`, [A])).rejects.toThrow();
    });
  });

  it("workflow_audit_log is append-only: INSERT allowed, UPDATE denied", async () => {
    await asApp(A, async (c) => {
      await c.query(
        `INSERT INTO workflow_audit_log (id,"schoolId","requestId","initiatorId","newState")
         VALUES (gen_random_uuid(),$1,$2,$3,'DRAFT')`,
        [A, workflowReqA, userA],
      );
    });
    await asApp(A, async (c) => {
      await expect(
        c.query(`UPDATE workflow_audit_log SET "newState"='APPROVED' WHERE "schoolId" = $1`, [A]),
      ).rejects.toThrow();
    });
  });

  it("INSERT with a foreign schoolId is rejected (WITH CHECK)", async () => {
    await asApp(A, async (c) => {
      await expect(
        c.query(`INSERT INTO class (id,"schoolId",name) VALUES (gen_random_uuid(),$1,'X')`, [B]),
      ).rejects.toThrow(/row-level security/i);
    });
  });

  it("a missing tenant GUC fails closed (sees nothing)", async () => {
    // Without a valid tenant the row must NOT be visible. "Closed" can manifest
    // as either 0 rows (unset GUC -> NULL predicate) or an error (an empty-string
    // GUC -> ''::uuid cast fails). Both are safe; only a visible row is a leak.
    const c = await appPool.connect();
    let visible = false;
    try {
      await c.query("BEGIN");
      const r = await c.query(`SELECT 1 FROM class WHERE id = $1`, [classA]);
      visible = (r.rowCount ?? 0) > 0;
    } catch {
      visible = false; // predicate cast error = closed
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    expect(visible).toBe(false);
  });

  /**
   * Every write the TENANT client attempts must be a write the app role is
   * granted.
   *
   * Least privilege is expressed twice and they can disagree. An RLS file says
   * what `major_user` may do to a table; a service says what it tries to do. The
   * grant wins, and the disagreement does not show up in a unit test — a stubbed
   * `tx` cheerfully deletes anything. It shows up as a 500 the first time a
   * member of staff clicks the button.
   *
   * That is not hypothetical. Deleting a poll was written to cascade through its
   * votes, passed every stubbed test, and returned 500 against a real database:
   * the app role holds SELECT and INSERT on poll_vote and nothing else. The
   * service was corrected to match the grant rather than the grant widened to
   * match the service.
   *
   * Reads are not checked — SELECT is granted wherever the app role has any
   * access at all, and a missing one fails loudly on the first request rather
   * than on an unlucky branch.
   */
  it("no service asks the app role for a write it has not been granted", async () => {
    const { readdirSync, statSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");

    // Prisma model -> table. Read from the schema so a @@map rename cannot make
    // this gate quietly stop covering a table.
    const SCHEMA = join(__dirname, "../../../packages/db/prisma/schema");
    const modelToTable = new Map<string, string>();
    for (const f of readdirSync(SCHEMA).filter((x) => x.endsWith(".prisma"))) {
      const src = readFileSync(join(SCHEMA, f), "utf8");
      for (const m of src.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
        const mapped = /@@map\("([^"]+)"\)/.exec(m[2]);
        const model = m[1];
        modelToTable.set(model[0].toLowerCase() + model.slice(1), mapped ? mapped[1] : model);
      }
    }

    const granted = new Map<string, Set<string>>();
    const { rows: g } = await adminPool.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'major_user' AND table_schema = 'public'`,
    );
    for (const r of g) {
      const s = granted.get(r.table_name) ?? new Set<string>();
      s.add(r.privilege_type);
      granted.set(r.table_name, s);
    }
    expect(granted.size).toBeGreaterThan(100); // the introspection actually found something

    // COLUMN-level UPDATE grants (stage 6b: a receipt may only be VOIDED, so the
    // app role holds UPDATE on its four void columns and nothing else). A table
    // with only these passes an `update` call ONLY if every key the call writes
    // is a granted column — read from the call's own `data: { … }`.
    const columnUpdate = new Map<string, Set<string>>();
    const { rows: cg } = await adminPool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'major_user' AND table_schema = 'public' AND privilege_type = 'UPDATE'`,
    );
    for (const r of cg) {
      if (granted.get(r.table_name)?.has("UPDATE")) continue; // a table grant covers every column anyway
      const s2 = columnUpdate.get(r.table_name) ?? new Set<string>();
      s2.add(r.column_name);
      columnUpdate.set(r.table_name, s2);
    }
    expect(columnUpdate.get("receipt")).toEqual(new Set(["status", "voidedAt", "voidReason", "voidedById"]));
    expect(columnUpdate.get("refund_request")).toEqual(
      new Set([
        "status", "approvalRequestId", "decidedById", "decidedAt", "processedById", "processingStartedAt", "processedAt",
        "payoutMethod", "payoutReference", "providerRefundId", "providerStatus", "attempts", "failedAt", "failureReason",
        "refundPaymentId", "cancelledById", "cancelledAt", "cancelReason", "updatedAt",
      ]),
    );
    expect(columnUpdate.get("settlement_transaction")).toEqual(new Set(["matchStatus", "matchedPaymentId", "expectedMinor", "matchedAt"]));
    expect(columnUpdate.get("fee_query")).toEqual(new Set(["status", "assignedToId", "lastMessageAt", "closedAt", "closedById", "updatedAt"]));
    expect(columnUpdate.get("reconciliation_case")).toEqual(
      new Set(["status", "assignedToId", "assignedAt", "resolution", "resolutionNote", "resolvedById", "resolvedAt", "writeOffRequestId", "updatedAt"]),
    );

    // Files that legitimately hold a PRIVILEGED, RLS-bypassing client and name
    // its transaction `tx` — the retention sweep deletes telemetry the app role
    // deliberately cannot touch. Every other file's `tx` is the tenant client.
    const PRIVILEGED_TX = [
      "integrity/retention/integrity-retention.service.ts",
      // Runs on the privileged retention client: it stamps `bytesRemovedAt` on
      // approval attachments past their 6-year retention, which the app role
      // deliberately has no UPDATE for.
      "documents/attachment-retention.service.ts",
      // Runs on the privileged retention client across every school: it clears
      // an expired applicant's CV and writes the SYSTEM audit row in that
      // school, which no tenant GUC could cover in one pass.
      "documents/cv-retention.service.ts",
    ];

    const SRC = join(__dirname, "../src");
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((e) => {
        const p2 = join(dir, e);
        return statSync(p2).isDirectory() ? walk(p2) : p2.endsWith(".ts") ? [p2] : [];
      });

    const needed: Record<string, string> = {
      delete: "DELETE",
      deleteMany: "DELETE",
      update: "UPDATE",
      updateMany: "UPDATE",
    };
    const offenders: string[] = [];
    for (const file of walk(SRC).filter((f) => !f.includes(".spec."))) {
      const rel = file.slice(SRC.length + 1);
      if (PRIVILEGED_TX.some((p2) => rel.endsWith(p2))) continue;
      const src = readFileSync(file, "utf8").split("\n");
      src.forEach((line, i) => {
        // ONLY `tx.` — `client.`/`db.` are the privileged handles used for the
        // global registry tables the app role is SELECT-only on.
        for (const m of line.matchAll(/\btx\.(\w+)\.(delete|deleteMany|update|updateMany)\b/g)) {
          const table = modelToTable.get(m[1]);
          if (!table) return;
          const privs = granted.get(table);
          if (!privs) return; // no access at all: a deliberate deny-all table
          if (privs.has(needed[m[2]])) continue;
          const cols = needed[m[2]] === "UPDATE" ? columnUpdate.get(table) : undefined;
          if (cols) {
            // The keys of the call's `data: { … }`, from this line on.
            const call = src.slice(i, i + 12).join("\n");
            const data = /data:\s*\{([^}]*)\}/.exec(call);
            const keys = data ? [...data[1].matchAll(/(\w+)\s*:/g)].map((k) => k[1]) : [];
            const outside = keys.filter((k) => !cols.has(k));
            if (keys.length > 0 && outside.length === 0) continue;
            offenders.push(`${table} ${m[2]} writes ${outside.join(", ") || "columns it cannot name"} — only ${[...cols].join(", ")} are granted — ${rel}:${i + 1}`);
            continue;
          }
          offenders.push(`${table} ${m[2]} — ${rel}:${i + 1}`);
        }
      });
    }
    expect(offenders.sort()).toEqual([]);
  });

  /**
   * `upsert` is the exception, and the reason is worth writing down.
   *
   * user_role is granted DELETE, INSERT, SELECT and NOT update, yet AdminService
   * upserts it on the ordinary role-assignment path — and it works. Prisma emits
   * no UPDATE when the `update` clause is empty, so the grant is never exercised.
   * Verified live: assigning a role a user already held returned 201.
   *
   * That makes `update: {}` load-bearing. Putting a field in it turns a working
   * path into a 500 for a table this gate would otherwise never flag, so the
   * emptiness is pinned here rather than left as a coincidence.
   */
  it("an upsert on a table with no UPDATE grant keeps its update clause empty", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { rows } = await adminPool.query<{ privilege_type: string }>(
      `SELECT privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'major_user' AND table_schema = 'public' AND table_name = 'user_role'`,
    );
    const privs = rows.map((r) => r.privilege_type);
    expect(privs).toContain("INSERT");
    // If this ever gains UPDATE the constraint below stops being necessary — but
    // it is a privilege widening, and should be a decision rather than a drift.
    expect(privs).not.toContain("UPDATE");

    const SRC = join(__dirname, "../src");
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((e) => {
        const p2 = join(dir, e);
        return statSync(p2).isDirectory() ? walk(p2) : p2.endsWith(".ts") ? [p2] : [];
      });
    let found = 0;
    for (const file of walk(SRC).filter((f) => !f.includes(".spec."))) {
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/tx\.userRole\.upsert\(\{[\s\S]{0,400}?\}\)/g)) {
        found += 1;
        expect(m[0]).toMatch(/update:\s*\{\s*\}/);
      }
    }
    expect(found).toBeGreaterThan(0); // the scan found the call sites at all
  });

});
