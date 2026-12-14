// =============================================================================
// FeeOpsService — adjustments (maker-checker), late fees, sweeps, exports
// =============================================================================
// The operational finish on fee collection:
//   ADJUSTMENTS — a discount/waiver is a formal, approvable record, not an
//   invisible line-item edit: requested by fee.manage, approved by a DIFFERENT
//   fee.approve holder (separation of duties, same rule as payment approval);
//   approval posts a NEGATIVE line item and reduces the total (never below
//   what is already paid). History is permanent (rls/82).
//   LATE FEES — per-school config on the registry (lateFeeFlatMinor /
//   lateFeeGraceDays, privileged write like the other fee columns). The daily
//   sweep adds the fee ONCE per overdue invoice (idempotent via the marker
//   line item), raises the total, and notifies guardians.
//   REMINDER SWEEP — the staff-triggered reminder now also runs WEEKLY per
//   school (overdue-only, so the automated path never nags before due date).
//   Both sweeps are cross-tenant drivers over the PRIVILEGED school list with
//   all writes through the ordinary tenant path (RLS intact) — dunning's
//   pattern exactly.
//   RECEIPT PDF — GET /payments/:id/receipt.pdf renders a numbered receipt
//   on demand (pdfkit, payslip-PDF precedent), relationship-scoped + audited.
//   JOURNAL EXPORT — GET /fees/export/journal.csv: every POSTED payment in a
//   date range as formula-guarded CSV for the school's accountant.
// =============================================================================

import { billFacts, pupilLine } from "./bill-facts";
import { familyNoticeFor } from "./bill-facts";
import { MoneyControlService } from "./money-control.service";
import { inFinanceReadScope } from "@sms/types";
import { hasSecondApprover, noSecondApproverMessage } from "../common/approvers";
import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, Optional, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { csvCell } from "../common/csv";
import {
  FEES_PERMISSIONS,
  PLATFORM_HOME_CURRENCY,
  effectiveLibraryFinePerDayMinor,
  effectivePaymentApprovalThresholdMinor,
  type InvoiceAdjustmentDto,
  type LateFeeConfigDto,
  type LateFeeConfigInput, FEE_SOURCES, formatMoneyPdf } from "@sms/types";

/**
 * The library's home-currency default, quoted here so the settings screen can
 * show what is in force. The enforcing copy lives in LibraryService; this file
 * must not become a second opinion about it, so both go through
 * `effectiveLibraryFinePerDayMinor` and only the number is shared.
 */
const LIBRARY_FINE_HOME_DEFAULT_MINOR = 5000;
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { NotificationService } from "../notifications/notification.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { FeesService } from "./fees.service";
import { currencyDecimals, formatMoney, resolveRegion, schoolDateString, schoolToday, toMajor } from "@sms/types";
import { BrandingService } from "../branding/branding.service";
import { dateWindow } from "../common/status-filter";
import { createPdfDocument } from "../common/pdf-document";
import { invoiceStatusForNet, netPaidMinor } from "./net-paid";
import { nextCreditNoteNumber } from "./invoice-number";
import { issueReceiptInTx } from "./receipt";
import { formatVerificationCode } from "../common/verification-code";
import { publicWebUrl } from "../common/public-url";
import { drawQrCode } from "../certificate/qr";
import { Prisma } from "@sms/db";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
export const FEE_OPS_QUEUE = "fee-ops";
export const LATE_FEE_JOB = "fee-late-fee-sweep";
export const REMINDER_JOB = "fee-reminder-sweep";
export const LATE_FEE_SCHEDULER_ID = "fee-late-fee-daily";
export const REMINDER_SCHEDULER_ID = "fee-reminder-weekly";
/** "Due in a few days" (stage 8e): daily, once per bill. */
export const DUE_SOON_JOB = "fee-due-soon-sweep";
export const DUE_SOON_SCHEDULER_ID = "fee-due-soon-daily";
export const DEFAULT_DUE_SOON_CRON = "40 6 * * *";
/** 05:20 daily (late fees) / 06:00 Mondays (reminders). Env-overridable. */
export const DEFAULT_LATE_FEE_CRON = "20 5 * * *";
export const DEFAULT_REMINDER_CRON = "0 6 * * 1";
/** Marker prefix that makes the late-fee line item idempotent per invoice. */
const LATE_FEE_MARKER = "Late payment fee";
/**
 * The marker as a LITERAL pattern, spelled exactly as the predicate of
 * `invoice_line_item_late_fee_idx` (migration 20270626000000). Postgres uses a
 * partial index only when it can PROVE the query implies the predicate, and a
 * bound parameter proves nothing — sent as `LIKE $1`, the sweep's backlog count
 * hashed every line item the school ever billed (445 ms at ten years; 15 ms with
 * the index). Change
 * the marker and the migration together; `late-fee-sweep-reaches-every-invoice`
 * reads the migration and fails if they part.
 */
export const LATE_FEE_LINE_PATTERN = `${LATE_FEE_MARKER}%`;
if (!/^[A-Za-z ]+%$/.test(LATE_FEE_LINE_PATTERN)) throw new Error("LATE_FEE_MARKER must stay plain text: it is inlined into SQL");
/** How many invoices one school's late-fee run will touch. A cap, not a
 *  target: it exists so one enormous school cannot monopolise the nightly job,
 *  and the run says so when it truncates rather than reporting a quiet night. */
const LATE_FEE_SWEEP_LIMIT = 500;

type AdjustmentRow = {
  id: string;
  invoiceId: string;
  kind: string;
  amountMinor: number;
  reason: string;
  status: string;
  requestedById: string;
  approvedById: string | null;
  creditNoteNumber: string | null;
  approvedAt: Date | null;
  createdAt: Date;
};

@Injectable()
export class FeeOpsService {
  private readonly logger = new Logger("FeeOps");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly notifications: NotificationService,
    private readonly privileged: PrivilegedDatabaseService,
    private readonly fees: FeesService,
    // LAST and @Optional: a receipt is proof of payment, and a branding lookup
    // must never be the reason one cannot be issued. Absent, the receipt simply
    // prints without a logo — the same posture the report card takes.
    @Optional() private readonly branding?: BrandingService,
    // The payment-approval threshold is a MONEY CONTROL (finding F9): raising
    // it needs a second fee approver. Absent, a threshold change fails closed.
    @Optional() private readonly moneyControl?: MoneyControlService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private toAdjustmentDto(a: AdjustmentRow): InvoiceAdjustmentDto {
    return {
      id: a.id,
      invoiceId: a.invoiceId,
      kind: a.kind as InvoiceAdjustmentDto["kind"],
      amountMinor: a.amountMinor,
      reason: a.reason,
      status: a.status as InvoiceAdjustmentDto["status"],
      requestedById: a.requestedById,
      approvedById: a.approvedById,
      creditNoteNumber: a.creditNoteNumber,
      approvedAt: a.approvedAt,
      createdAt: a.createdAt,
    };
  }

  /** What the invoice has been paid — its allocations (the one definition). */
  private async paidMinor(tx: TenantTx, invoiceId: string): Promise<number> {
    return netPaidMinor(tx, invoiceId);
  }

  // ---------------------------------------------------------------------------
  // Adjustments (discount / waiver) — maker-checker
  // ---------------------------------------------------------------------------

  async requestAdjustment(
    p: Principal,
    invoiceId: string,
    input: { kind: "DISCOUNT" | "WAIVER"; amountMinor: number; reason: string },
  ): Promise<InvoiceAdjustmentDto> {
    const dto = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({ where: { id: invoiceId }, select: { status: true, totalMinor: true } });
      if (!inv) throw new NotFoundException("Invoice not found");
      if (inv.status !== "ISSUED" && inv.status !== "PARTIALLY_PAID") {
        throw new BadRequestException("Adjustments apply to issued, unpaid invoices");
      }
      const paid = await this.paidMinor(tx, invoiceId);
      if (input.amountMinor > inv.totalMinor - paid) {
        throw new BadRequestException("Adjustment exceeds the outstanding balance");
      }
      // A two-person rule with one person is not a control, it is a dead end: the
      // request would be created and could never be decided. Refused here, with
      // the fix named, rather than left to sit.
      if (!(await hasSecondApprover(tx, FEES_PERMISSIONS.FEE_APPROVE, p.userId))) {
        throw new BadRequestException(noSecondApproverMessage("A fee discount or waiver", FEES_PERMISSIONS.FEE_APPROVE));
      }
      const row = await tx.invoiceAdjustment.create({
        data: {
          schoolId: p.schoolId,
          invoiceId,
          kind: input.kind,
          amountMinor: input.amountMinor,
          reason: input.reason,
          requestedById: p.userId,
        },
      });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "fee.adjustment.request",
          entity: "invoice_adjustment",
          entityId: row.id,
          schoolId: p.schoolId,
          metadata: { invoiceId, kind: input.kind, amountMinor: input.amountMinor },
        },
        tx,
      );
      return this.toAdjustmentDto(row);
    });
    // A waiver moves money and needs a DIFFERENT fee.approve holder. Nobody was
    // told one was waiting. After the transaction and never fatal.
    await this.notifications.notifyPermissionHolders(
      this.ctx(p),
      FEES_PERMISSIONS.FEE_APPROVE,
      {
        type: "WORKFLOW_UPDATE",
        title: "A fee adjustment is waiting for approval",
        body: "An invoice discount or waiver needs a second approver.",
        data: { adjustmentId: dto.id },
      },
      { exclude: [p.userId] },
    );
    return dto;
  }

  /** Approver must hold fee.approve AND differ from the requester. Approval
   *  posts the negative line item + reduces the total, atomically. */
  async decideAdjustment(p: Principal, adjustmentId: string, approve: boolean): Promise<InvoiceAdjustmentDto> {
    const { dto, notice } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await tx.invoiceAdjustment.findFirst({ where: { id: adjustmentId } });
      if (!row) throw new NotFoundException("Adjustment not found");
      if (row.status !== "PENDING_APPROVAL") throw new BadRequestException("Already decided");
      // SECURITY: separation of duties — the requester can never approve their
      // own discount (same rule as payment maker-checker).
      if (row.requestedById === p.userId) {
        throw new ForbiddenException("A different staff member must decide this adjustment");
      }
      if (!approve) {
        const updated = await tx.invoiceAdjustment.update({
          where: { id: adjustmentId },
          data: { status: "REJECTED", approvedById: p.userId },
        });
        await this.audit.record(
          { actorId: p.userId, action: "fee.adjustment.reject", entity: "invoice_adjustment", entityId: adjustmentId, schoolId: p.schoolId },
          tx,
        );
        // A rejection tells nobody: the family were never told it was coming.
        return { dto: this.toAdjustmentDto(updated), notice: null };
      }
      // CLAIM THE APPROVAL BEFORE POSTING ANYTHING.
      //
      // The `status !== "PENDING_APPROVAL"` check above is a read, and at READ
      // COMMITTED (no isolationLevel is set anywhere) two approvals of the SAME
      // adjustment both pass it before either commits. Both then post a negative
      // line item, while `newTotal` is computed from the SAME stale
      // `inv.totalMinor` — so both write the same header total. Proven by
      // interleaving these statements in two sessions, on a ₦100,000 invoice
      // with one ₦50,000 waiver:
      //
      //     header_says_owed | line_items_say | waiver_lines
      //              5000000 |              0 |            2
      //
      // The invoice's own lines say the family owes nothing; the header — what
      // the balance, the receivables ageing and the journal export read — says
      // ₦50,000. The books disagree with themselves, and nothing recomputes a
      // total from its lines, so it stays that way.
      //
      // Everything below is inside the same transaction, so a later refusal
      // rolls the claim back with it.
      const claimed = await tx.invoiceAdjustment.updateMany({
        where: { id: adjustmentId, status: "PENDING_APPROVAL" },
        data: { status: "APPROVED", approvedById: p.userId },
      });
      if (claimed.count === 0) throw new BadRequestException("Already decided");

      // LOCK THE INVOICE BEFORE READING THE BALANCE THE CAP IS CHECKED AGAINST.
      //
      // The DECREMENT below is already race-safe and its comment says why: two
      // different adjustments on one invoice would otherwise both compute
      // `total - amount` from the same figure and one would be lost. That fixes
      // the lost update. It does NOT fix the CAP, which is still read-then-write:
      // both approvals read the same outstanding balance, each is individually
      // within it, and both post.
      //
      // Measured on a real Postgres — a 10,000,000 invoice with two pending
      // waivers of 8,000,000 each, approved at the same moment: both approved
      // and the invoice finished at **-6,000,000**, 3 runs out of 3. The school
      // had waived 16,000,000 against a 10,000,000 bill and the bill was worth
      // less than nothing.
      //
      // Same lock as `recordPayment`, `approvePayment` and the settlement path:
      // every writer that reads an invoice's money and then writes it takes this
      // lock, so the rule holds however the decisions arrive.
      await tx.$executeRaw`SELECT id FROM "invoice" WHERE id = ${row.invoiceId}::uuid FOR UPDATE`;
      const inv = await tx.invoice.findFirst({
        where: { id: row.invoiceId },
        select: { totalMinor: true, studentId: true, reference: true, currency: true },
      });
      if (!inv) throw new NotFoundException("Invoice not found");
      const paid = await this.paidMinor(tx, row.invoiceId);
      if (row.amountMinor > inv.totalMinor - paid) {
        throw new BadRequestException("Adjustment now exceeds the outstanding balance");
      }
      // DECISION D3 — THE APPROVED ADJUSTMENT IS THE CREDIT NOTE: numbered from
      // the school's own CREDIT_NOTE sequence at the moment a second person
      // approves it. Drawn inside this transaction, so a refusal below returns
      // the number with everything else and the sequence has no gap to explain.
      const creditNoteNumber = await nextCreditNoteNumber(tx, p.schoolId);
      await tx.invoiceAdjustment.update({
        where: { id: adjustmentId },
        data: { creditNoteNumber, approvedAt: new Date() },
      });
      await tx.invoiceLineItem.create({
        data: {
          schoolId: p.schoolId,
          invoiceId: row.invoiceId,
          description: `Credit note ${creditNoteNumber} — ${row.kind === "WAIVER" ? "Waiver" : "Discount"}: ${row.reason}`,
          amountMinor: -row.amountMinor,
          quantity: 1,
          // Its OWN source, never the source it reduces. A waiver is not
          // negative tuition — a department's billed figure should not move
          // because somebody granted a discount against a mixed invoice, and
          // "what did we give away?" is a question a bursar asks directly.
          source: FEE_SOURCES.ADJUSTMENT,
        },
      });
      // DECREMENT, never assign a total computed from an earlier read. The claim
      // above serialises two approvals of THIS adjustment; it does nothing about
      // two DIFFERENT adjustments on the same invoice, which would both compute
      // `inv.totalMinor - amount` from the same starting figure and one would be
      // lost. The database does the arithmetic, so neither can be.
      const afterAdjustment = await tx.invoice.update({
        where: { id: row.invoiceId },
        data: { totalMinor: { decrement: row.amountMinor } },
        select: { totalMinor: true },
      });
      const newTotal = afterAdjustment.totalMinor;
      await tx.invoice.update({
        where: { id: row.invoiceId },
        data: { status: invoiceStatusForNet(paid, newTotal) },
      });
      const updated = await tx.invoiceAdjustment.findFirstOrThrow({ where: { id: adjustmentId } });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "fee.adjustment.approve",
          entity: "invoice_adjustment",
          entityId: adjustmentId,
          schoolId: p.schoolId,
          metadata: { invoiceId: row.invoiceId, amountMinor: row.amountMinor, creditNoteNumber },
        },
        tx,
      );
      // WHO to tell is gathered here; the telling happens after the commit.
      // The claim above is deliberately inside this transaction so a later
      // refusal rolls it back — but a notification commits in a transaction of
      // its own and cannot be rolled back with it, so sending here told a
      // family their bill had been reduced by a waiver that then vanished.
      const guardians = (await tx.parentChild.findMany({
        where: { studentId: inv.studentId },
        select: { parentId: true },
      })) as Array<{ parentId: string }>;
      return {
        dto: this.toAdjustmentDto(updated),
        notice: {
          guardians,
          title: `${row.kind === "WAIVER" ? "Fee waiver" : "Discount"} applied`,
          body: `Invoice ${inv.reference} was reduced by ${formatMoney(row.amountMinor, inv.currency)} (${row.reason}) — credit note ${creditNoteNumber}.`,
          invoiceId: row.invoiceId,
        },
      };
    });
    if (notice) {
      const msg = await familyNoticeFor(this.db, this.ctx(p), { invoiceIds: [notice.invoiceId] }, notice.title, notice.body, formatMoney, { showDue: false });
      for (const g of notice.guardians) {
        try {
          await this.notifications.enqueue(this.ctx(p), {
            recipientId: g.parentId,
            type: "BILLING",
            ...msg,
            data: { invoiceId: notice.invoiceId },
            channels: ["EMAIL"],
          });
        } catch {
          // best-effort per guardian — the decision stands either way
        }
      }
    }
    return dto;
  }

  async listAdjustments(p: Principal, invoiceId: string): Promise<InvoiceAdjustmentDto[]> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({ where: { id: invoiceId }, select: { id: true } });
      if (!inv) throw new NotFoundException("Invoice not found");
      const rows = await tx.invoiceAdjustment.findMany({ where: { invoiceId }, orderBy: { createdAt: "desc" } });
      return rows.map((r: AdjustmentRow) => this.toAdjustmentDto(r));
    });
  }

  // ---------------------------------------------------------------------------
  // Late-fee config (school registry — privileged write, like fee bearer)
  // ---------------------------------------------------------------------------

  async getLateFeeConfig(p: Principal): Promise<LateFeeConfigDto> {
    const pendingThresholdChange = (await this.moneyControl?.pending(p, "THRESHOLD")) ?? null;
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const school = await tx.school.findFirst({
        where: { id: p.schoolId },
        select: {
          lateFeeFlatMinor: true,
          lateFeeGraceDays: true,
          paymentApprovalThresholdMinor: true,
          libraryFinePerDayMinor: true,
          currency: true,
        },
      });
      const currency = school?.currency || PLATFORM_HOME_CURRENCY;
      return {
        lateFeeFlatMinor: school?.lateFeeFlatMinor ?? 0,
        lateFeeGraceDays: school?.lateFeeGraceDays ?? 7,
        pendingThresholdChange,
        paymentApprovalThresholdMinor: school?.paymentApprovalThresholdMinor ?? null,
        libraryFinePerDayMinor: school?.libraryFinePerDayMinor ?? null,
        currency,
        // Resolved HERE, by the same functions the enforcing code uses, so the
        // screen shows what is actually in force rather than a second opinion
        // about it. A page that re-derives a rule is a page that can disagree
        // with the rule.
        effectiveApprovalThresholdMinor: effectivePaymentApprovalThresholdMinor({
          configuredMinor: school?.paymentApprovalThresholdMinor,
          currency,
        }),
        effectiveLibraryFinePerDayMinor: effectiveLibraryFinePerDayMinor({
          configuredMinor: school?.libraryFinePerDayMinor,
          currency,
          homeDefaultMinor: LIBRARY_FINE_HOME_DEFAULT_MINOR,
        }),
      };
    });
  }

  @RunsPrivileged()
  async setLateFeeConfig(p: Principal, input: LateFeeConfigInput): Promise<LateFeeConfigDto> {
    const client = this.privileged.client;
    if (!client) throw new ServiceUnavailableException("Late-fee configuration requires the privileged database configuration");
    // THE APPROVAL THRESHOLD IS NOT A LATE-FEE SETTING (finding F9). It decides
    // which payments need a second signature, and this route is fee.manage —
    // held by the very roles whose payments it governs. A change to it goes to
    // MoneyControlService FIRST (fee approvers only; raising needs a second
    // one), so a refusal there saves nothing. An unchanged value is no change.
    const { paymentApprovalThresholdMinor, ...charges } = input;
    if (paymentApprovalThresholdMinor !== undefined) {
      const current = await client.school.findFirst({ where: { id: p.schoolId }, select: { paymentApprovalThresholdMinor: true } });
      if (paymentApprovalThresholdMinor !== (current?.paymentApprovalThresholdMinor ?? null)) {
        if (!this.moneyControl) throw new ServiceUnavailableException("Changing the approval threshold is not available");
        await this.moneyControl.changeApprovalThreshold(p, paymentApprovalThresholdMinor);
      }
    }
    await client.school.update({
      where: { id: p.schoolId },
      data: {
        lateFeeFlatMinor: charges.lateFeeFlatMinor,
        lateFeeGraceDays: charges.lateFeeGraceDays,
        // Undefined leaves the column alone; null CLEARS it back to the
        // fail-safe. Both are meaningful here, so neither is coalesced away.
        libraryFinePerDayMinor: charges.libraryFinePerDayMinor,
      },
    });
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "fee.late_fee.config",
          entity: "school",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          metadata: { ...charges },
        },
        tx,
      ),
    );
    return this.getLateFeeConfig(p);
  }

  // ---------------------------------------------------------------------------
  // Sweeps (cross-tenant drivers — privileged school list, tenant-scoped writes)
  // ---------------------------------------------------------------------------

  /** Add the configured flat late fee ONCE to each invoice overdue past grace.
   *  Idempotent: the marker line item is the "already applied" flag. */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async lateFeeSweep(): Promise<{ schools: number; feesApplied: number; failed: number; backlog: number; skipped?: boolean }> {
    const client = this.privileged.client;
    // SAY SO. This returned zeros in silence, and the processor then logged
    // "Late-fee sweep done: schools=0 applied=0" — which reads as a quiet night
    // rather than a sweep that never ran. With no privileged URL configured,
    // late fees are never applied on ANY school, for ever, and the nightly log
    // reports success. Every sibling sweep (dunning, reconciliation,
    // mobile-money recovery, retention, audit partitions) warns here; these two
    // were the exception.
    if (!client) {
      this.logger.warn("Late-fee sweep requested but no privileged DB — skipping. No late fee was applied to any school.");
      return { schools: 0, feesApplied: 0, failed: 0, backlog: 0, skipped: true };
    }
    // ONLY SCHOOLS THAT ARE STILL SWITCHED ON.
    //
    // DISABLED is the operator's hard lever and auth documents what it means:
    // it "blocks ALL of its members' logins", deliberately unlike PAST_DUE,
    // which only degrades modules so a school can still reach /billing and pay.
    // Without this filter the sweep went on adding a late fee to that school's
    // parents' invoices every night, in the school's name, while nobody at the
    // school could sign in to see it, stop it, or answer a parent who rang.
    const schools = await client.school.findMany({
      where: { isPlatform: false, status: "ACTIVE", lateFeeFlatMinor: { gt: 0 } },
      // The TIMEZONE comes along because grace is counted in the school's own
      // days — see the cutoff below.
      // `currency` comes along for the same reason `timezone` does: the fee is a
      // figure in the SCHOOL's money, and an invoice carries its own.
      select: {
        id: true,
        lateFeeFlatMinor: true,
        lateFeeGraceDays: true,
        country: true,
        timezone: true,
        currency: true,
      },
    });
    let feesApplied = 0;
    let failed = 0;
    // Overdue invoices this run could not reach because a school hit the cap.
    let backlog = 0;
    for (const school of schools) {
      // GRACE IS COUNTED IN THE SCHOOL'S DAYS, from the school's today. This
      // subtracted the grace from the instant the sweep happened to run, which
      // silently tied the result to the cron HOUR: at 05:20 UTC no catalogued
      // school is affected, but move FEE_LATE_FEE_CRON to 02:00 and a Toronto
      // school's parents are charged a day into a grace period that has not
      // expired. The installment OVERDUE state next door already measures from
      // the school's day — this is the same rule, on the path that takes money.
      // resolveRegion, not the raw column: a null timezone means the platform's
      // home country rather than "unknown", which is how a school that predates
      // the region model behaves everywhere else.
      const today = schoolToday(resolveRegion(school).timezone);
      const cutoff = new Date(today.getTime() - school.lateFeeGraceDays * 86_400_000);
      // Same resolver as the timezone above: a null column means the platform's
      // home currency, which is what an unset school has always billed in.
      const schoolCurrency = resolveRegion(school).currency;
      try {
        // ALREADY-DONE INVOICES ARE EXCLUDED IN THE QUERY, not skipped in Node
        // afterwards. That ordering is the whole bug: the marker check used to
        // run over rows already fetched, so `take` capped the CANDIDATES rather
        // than the WORK. Once a school had 500 marked invoices the sweep spent
        // its entire budget re-reading them, applied nothing, and returned
        // feesApplied: 0 — which reads exactly like "nothing was overdue".
        // Found live: 900 invoices overdue, 500 marked, 400 unmarked, 0 applied.
        // A school stopped charging late fees for ever and nothing said so.
        // ONE predicate, shared by the page and by the backlog count below —
        // a count drawn from a different `where` describes a different set.
        // RAW, with the statuses and the marker as LITERALS. Prisma sends an
        // enum as `CAST($1::text AS "InvoiceStatus")`, and under RLS a partial
        // index is used only when the query PROVES its predicate — a parameter
        // proves nothing. Measured at ten years (405,000 bills, 1.2M lines), as
        // the app role on a generic plan: the page read every bill the school
        // ever raised, 162 ms -> 15 ms (index-only on `invoice_open_cover_idx`);
        // the backlog count hashed every line item, 445 ms -> 15 ms (with
        // `invoice_line_item_late_fee_idx`). ONE fragment, shared by the page and
        // the backlog count, so the count describes the set the page is drawn from.
        const cutoffDay = cutoff.toISOString().slice(0, 10);
        const overdueFrom = Prisma.sql`
          FROM invoice i
         WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID')
           AND i."dueDate" < ${cutoffDay}::date
           AND i.currency = ${schoolCurrency}
           AND NOT EXISTS (SELECT 1 FROM invoice_line_item l WHERE l."invoiceId" = i.id AND l.description LIKE ${Prisma.raw(`'${LATE_FEE_LINE_PATTERN}'`)})`;
        // THE FEE IS A FIGURE IN THE SCHOOL'S OWN CURRENCY, and an invoice
        // carries ITS OWN — a policy of NGN 2,500 once charged a USD invoice
        // USD 2,500.00. An invoice in another currency is SKIPPED, never
        // converted: there is no FX rate in this platform.
        const overdue = await this.db.runAsTenantReadOnly(
          { schoolId: school.id, userId: SYSTEM_ACTOR_ID },
          (tx) =>
            tx.$queryRaw<Array<{ id: string; totalMinor: number; studentId: string; reference: string; createdById: string; currency: string }>>`
              SELECT i.id, i."totalMinor", i."studentId", i.reference, i."createdById", i.currency
              ${overdueFrom}
              -- OLDEST FIRST: unordered, "the first 500" is whatever Postgres
              -- hands back, and a capped sweep could starve the same bills.
              ORDER BY i."dueDate", i.id
              LIMIT ${LATE_FEE_SWEEP_LIMIT}`,
        );
        // NO SILENT CAP — and a WARNING IS NOT A SIGNAL. This logged when it hit
        // the cap and returned a summary that looked clean, so the jobs console
        // showed an ordinary line while the school fell further behind every
        // night. `JobRunsService` reads `backlog` the way it reads `failed`; a
        // count nobody surfaces is a count nobody acts on.
        if (overdue.length === LATE_FEE_SWEEP_LIMIT) {
          const due = await this.db.runAsTenantReadOnly(
            { schoolId: school.id, userId: SYSTEM_ACTOR_ID },
            async (tx) => Number((await tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n ${overdueFrom}`)[0]?.n ?? 0),
          );
          backlog += Math.max(0, due - overdue.length);
          this.logger.warn(
            `late-fee sweep hit its ${LATE_FEE_SWEEP_LIMIT}-invoice cap for school ${school.id}; more remain and will be picked up on the next run`,
          );
        }

        for (const inv of overdue) {
          // ONE TRANSACTION PER INVOICE. A late fee on one invoice is an
          // independent fact, not part of a single decision, so the school's
          // whole run must not roll back because the 400th invoice failed —
          // and 500 invoices of work will not fit in Prisma's 5s interactive
          // transaction cap in any case. Whatever was applied before a failure
          // stays applied, and the marker makes the next run skip it.
          let applied = false;
          try {
            applied = await this.db.runAsTenant(
              { schoolId: school.id, userId: SYSTEM_ACTOR_ID },
              async (tx) => {
                // Re-check inside the writing transaction: the read above is a
                // separate snapshot, so a fee added between the two would
                // otherwise be added twice.
                const marker = await tx.invoiceLineItem.findFirst({
                  where: { invoiceId: inv.id, description: { startsWith: LATE_FEE_MARKER } },
                  select: { id: true },
                });
                if (marker) return false;
                await tx.invoiceLineItem.create({
                  data: {
                    schoolId: school.id,
                    invoiceId: inv.id,
                    description: `${LATE_FEE_MARKER} (overdue past ${school.lateFeeGraceDays} days)`,
                    amountMinor: school.lateFeeFlatMinor,
                    quantity: 1,
                    // Charged by the sweep, not by any one department.
                    source: FEE_SOURCES.LATE_FEE,
                  },
                });
                // INCREMENT, never assign a total computed from an earlier
                // read — the rule `decideAdjustment` states 290 lines above and
                // this sweep did not follow.
                //
                // The comment directly above already establishes that "the read
                // above is a separate snapshot": the MARKER is re-checked inside
                // this transaction for exactly that reason. The arithmetic was
                // not. `inv.totalMinor` comes from a batch read of up to 500
                // invoices taken before the loop, so for the 400th invoice it
                // can be seconds old — and five other paths move an invoice
                // total (an approved discount or waiver, a library fine, hostel
                // rent, a transport fare).
                //
                // The lost write is not merely money: assigning `stale + fee`
                // over an approved DISCOUNT silently REVERSES a maker-checker
                // decision, while the `invoice_adjustment` row still reads
                // APPROVED and the audit trail shows only a late fee. The
                // header then disagrees with the sum of the line items, which
                // is how this was found.
                await tx.invoice.update({
                  where: { id: inv.id },
                  data: { totalMinor: { increment: school.lateFeeFlatMinor } },
                });
                await this.audit.record(
                  {
                    actorId: inv.createdById,
                    action: "fee.late_fee.apply",
                    entity: "invoice",
                    entityId: inv.id,
                    schoolId: school.id,
                    metadata: { lateFeeMinor: school.lateFeeFlatMinor },
                  },
                  tx,
                );
                return true;
              },
            );
          } catch (e) {
            // Money not billed. The catch is per invoice and does not throw, so
            // the run reports success; `failed` is what the jobs console reads.
            failed++;
            this.logger.warn(`late fee failed for invoice ${inv.id}: ${(e as Error).message}`);
            continue;
          }
          if (!applied) continue;
          feesApplied++;

          // TOLD ONLY AFTER IT IS TRUE. This ran inside the transaction, and a
          // notification commits in its OWN transaction — so a rolled-back run
          // still told every guardian their invoice had grown, nightly, while
          // the charge never existed.
          try {
            const guardians = await this.db.runAsTenantReadOnly(
              { schoolId: school.id, userId: SYSTEM_ACTOR_ID },
              (tx) => tx.parentChild.findMany({ where: { studentId: inv.studentId }, select: { parentId: true } }),
            );
            const lateMsg = guardians.length
              ? await familyNoticeFor(
                  this.db, { schoolId: school.id, userId: SYSTEM_ACTOR_ID }, { invoiceIds: [inv.id] },
                  "Late fee added",
                  `Invoice ${inv.reference} was overdue past the grace period; a late fee of ${formatMoney(school.lateFeeFlatMinor, inv.currency)} was added. Settle the balance to avoid further action.`,
                  formatMoney,
                )
              : null;
            for (const g of guardians as Array<{ parentId: string }>) {
              try {
                await this.notifications.enqueue(
                  { schoolId: school.id, userId: g.parentId },
                  {
                    recipientId: g.parentId,
                    type: "BILLING",
                    ...lateMsg!,
                    data: { invoiceId: inv.id },
                    channels: ["EMAIL"],
                  },
                );
              } catch {
                // best-effort per guardian — the fee is applied either way
              }
            }
          } catch (e) {
            this.logger.warn(`late-fee notice failed for invoice ${inv.id}: ${(e as Error).message}`);
          }
        }
      } catch (e) {
        this.logger.warn(`late-fee sweep failed for school ${school.id}: ${(e as Error).message}`);
      }
    }
    return { schools: schools.length, feesApplied, failed, backlog };
  }

  /** Weekly overdue-reminder sweep: the staff-triggered reminder, run for every
   *  school under a SYSTEM principal (overdue-only — never nags early). */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async reminderSweep(): Promise<{
    schools: number;
    reminded: number;
    unreachable: number;
    failed: number;
    /** Overdue invoices left behind each school's cap — read by the jobs
     *  console like `failed`, so a school in arrears past the cap shows a
     *  Behind badge instead of a clean line. */
    backlog: number;
    skipped?: boolean;
  }> {
    const client = this.privileged.client;
    if (!client) {
      this.logger.warn("Overdue-reminder sweep requested but no privileged DB — skipping. No guardian was reminded.");
      // backlog 0 with skipped:true — it did not look, and reporting a backlog
      // it never measured would be an invented number.
      return { schools: 0, reminded: 0, unreachable: 0, failed: 0, backlog: 0, skipped: true };
    }
    // Same rule as the late-fee sweep next door: a switched-off school does not
    // send reminders to its families. This one reaches PEOPLE — an email or an
    // SMS about money, signed by a school that cannot log in to answer.
    const schools = await client.school.findMany({
      where: { isPlatform: false, status: "ACTIVE" },
      select: { id: true },
    });
    let reminded = 0;
    // Families the sweep could not reach because the pupil has no guardian
    // linked — carried up so the jobs console shows it beside the count, rather
    // than a total that reads as "everyone was told".
    let unreachable = 0;
    // A school this run could not do at all. `lastFailed` reads this, and a
    // cross-tenant sweep that catches per school never throws, so without it a
    // run that skipped four schools looks exactly like a clean one.
    let failed = 0;
    // Overdue invoices this run did not reach, because each school's read is
    // capped. `JobRunsService` reads this like `failed`, so the console shows a
    // Behind badge instead of a clean line: a school 3,000 invoices past its cap
    // otherwise reports exactly like one that was fully chased.
    let backlog = 0;
    for (const school of schools) {
      try {
        const system: Principal = { userId: SYSTEM_ACTOR_ID, schoolId: school.id, roles: [], permissions: [] };
        const r = await this.fees.sendFeeReminders(system, { overdueOnly: true });
        reminded += r.reminded;
        unreachable += r.unreachable;
        backlog += r.backlog;
      } catch (e) {
        failed += 1;
        this.logger.warn(`reminder sweep failed for school ${school.id}: ${(e as Error).message}`);
      }
    }
    return { schools: schools.length, reminded, unreachable, failed, backlog };
  }

  /** Daily "due soon" sweep (stage 8e): every ACTIVE school under a SYSTEM
   *  principal, once per bill. Counted like the overdue reminder beside it —
   *  a school this run could not do is `failed`, never a quiet line. */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async dueSoonSweep(): Promise<{ schools: number; reminded: number; unreachable: number; failed: number; backlog: number; skipped?: boolean }> {
    const client = this.privileged.client;
    if (!client) {
      this.logger.warn("Due-soon sweep requested but no privileged DB — skipping. No family was told a bill is due.");
      return { schools: 0, reminded: 0, unreachable: 0, failed: 0, backlog: 0, skipped: true };
    }
    // A switched-off school does not write to its families.
    const schools = await client.school.findMany({ where: { isPlatform: false, status: "ACTIVE" }, select: { id: true } });
    let reminded = 0;
    let unreachable = 0;
    let failed = 0;
    let backlog = 0;
    for (const school of schools) {
      try {
        const system: Principal = { userId: SYSTEM_ACTOR_ID, schoolId: school.id, roles: [], permissions: [] };
        const r = await this.fees.sendDueSoonNotices(system);
        reminded += r.reminded;
        unreachable += r.unreachable;
        backlog += r.backlog;
      } catch (e) {
        failed += 1;
        this.logger.warn(`due-soon sweep failed for school ${school.id}: ${(e as Error).message}`);
      }
    }
    return { schools: schools.length, reminded, unreachable, failed, backlog };
  }

  // ---------------------------------------------------------------------------
  // Receipt PDF (on demand) + journal export
  // ---------------------------------------------------------------------------

  /** Numbered receipt for a POSTED payment — payer/guardian/student/staff
   *  scoped (404-not-403), audited like every financial read that leaves. */
  async receiptPdf(p: Principal, paymentId: string): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const pay = await tx.payment.findFirst({
        where: { id: paymentId, status: "POSTED" },
        include: { invoice: { select: { reference: true, studentId: true, currency: true, totalMinor: true } } },
      });
      if (!pay) throw new NotFoundException("Payment not found");
      const studentId = pay.invoice.studentId;
      // The finance read scope — it left out board and junior_admin, who record
      // payments, and listed super_admin, who holds no standing tenant scope.
      const isStaff = inFinanceReadScope(p.roles);
      const isFamily =
        p.userId === studentId ||
        !!(await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId }, select: { id: true } }));
      if (!isStaff && !isFamily) throw new NotFoundException("Payment not found"); // 404-not-403
      // A lost chargeback's reversal (stage 7b) is a REFUND by kind, but nobody
      // at the school sent it — a document headed "Refund" would say they did.
      if (pay.kind === "REFUND" && (await tx.paymentDispute.count({ where: { reversalPaymentId: pay.id } })) > 0) {
        throw new BadRequestException("This is a chargeback — the payer's bank took the money back. The school issues no document for it; the bank's statement is the record.");
      }
      const student = await tx.user.findFirst({ where: { id: studentId }, select: { name: true } });
      // `timezone` for the same reason the late-fee sweep selects it: the date
      // on a receipt is the SCHOOL's day. resolveRegion, not the raw column —
      // a null means the platform's home, which is how the region model behaves
      // everywhere else.
      const school = await tx.school.findFirst({
        where: { id: p.schoolId },
        select: { name: true, slug: true, country: true, timezone: true },
      });
      // Money RECEIVED has a stored receipt (stage 6a) — its number is the one
      // the record holds, never re-derived. Issued at posting; if a posted
      // payment somehow lacks one, the same function issues it here, to whoever
      // posted the payment (not to the person downloading), rather than
      // refusing a family their receipt over a data gap.
      const issued =
        pay.kind === "PAYMENT"
          ? await issueReceiptInTx(tx, pay, pay.approvedById ?? pay.recordedById)
          : null;
      // A receipt voided WITHOUT a replacement (6b) is still the document the
      // family holds: print it, stamped VOID, rather than a number it never had.
      const voided =
        pay.kind === "PAYMENT" && !issued
          ? await tx.receipt.findFirst({
              where: { paymentId: pay.id, status: "VOID" },
              orderBy: { issuedAt: "desc" },
              select: { id: true, number: true, verificationCode: true, voidedAt: true },
            })
          : null;
      const receipt = issued ?? voided;
      const paid = await this.paidMinor(tx, pay.invoiceId);
      await this.audit.record(
        { actorId: p.userId, action: "fee.receipt.download", entity: "payment", entityId: paymentId, schoolId: p.schoolId },
        tx,
      );
      const billFact = (await billFacts(tx, [pay.invoiceId])).get(pay.invoiceId) ?? null;
      return {
        pay,
        // Whose bill and what for, in the SAME words as every email about it (fees/bill-facts.ts).
        studentName: billFact ? pupilLine(billFact) : (student?.name ?? "Student"),
        purpose: billFact?.purpose ?? null,
        schoolName: school?.name ?? "",
        timezone: resolveRegion(school ?? {}).timezone,
        balanceMinor: pay.invoice.totalMinor - paid,
        receipt,
        voidedAt: voided?.voidedAt ?? null,
        verifyUrl: receipt ? `${publicWebUrl()}/verify/receipt/${school?.slug ?? ""}/${receipt.verificationCode}` : null,
      };
    });

    // Best-effort, and OUTSIDE the transaction: fetching bytes from storage is
    // a network call, and a receipt must not hold a DB transaction open for it.
    const logo = (await this.branding?.getLogoBytes(p.schoolId).catch(() => null)) ?? null;

    // THE NUMBER IS DELIBERATELY LEFT ON UTC. It is an issued IDENTIFIER, not a
    // claim about the calendar: re-deriving it from the school's day would give
    // a reprint a different number from the one the payer already holds, and a
    // receipt number that moves is worse than one whose digits sit a day from
    // the date beside it. The DATE line is what a person reads and reconciles.
    // A refund or applied credit is not money received and has no receipt
    // record; it keeps the reference it has always printed with.
    const receiptNo =
      data.receipt?.number ??
      `RCP-${data.pay.createdAt.toISOString().slice(0, 10).replace(/-/g, "")}-${paymentId.slice(0, 8).toUpperCase()}`;
    // formatMoney, never minor/100: a zero-decimal currency (the CFA franc and
    // ten others in the catalogue) prints at a HUNDREDTH of its value under a
    // naive divide — on the one document every payer keeps.
    // formatMoneyPdf, not formatMoney: pdfkit's built-in fonts are WinAnsi, and
    // the naira sign has no room in it — pdfkit wrote its low byte and every
    // Nigerian document printed the BROKEN BAR "¦" where the currency should
    // be. The CFA franc and every French locale broke the same way on U+202F.
    const money = (minor: number) => formatMoneyPdf(minor, data.pay.invoice.currency);
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = createPdfDocument({ size: "A5", margin: 40 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      if (logo) {
        try {
          doc.image(logo, doc.page.width / 2 - 22, 34, { fit: [44, 44], align: "center" });
          doc.moveDown(3);
        } catch {
          /* an unsupported or corrupt image must not cost the payer a receipt */
        }
      }
      doc.fontSize(16).text(data.schoolName, { align: "center" });
      doc.moveDown(0.3).fontSize(12).text("OFFICIAL RECEIPT", { align: "center" });
      if (data.voidedAt) {
        doc.moveDown(0.3).fontSize(20).fillColor("#b91c1c").text("VOID", { align: "center" });
        doc.fontSize(9).text(
          `Voided by the school on ${schoolDateString(data.timezone, data.voidedAt)}. This receipt no longer stands.`,
          { align: "center" },
        );
        doc.fillColor("black");
      }
      doc.moveDown();
      doc.fontSize(10);
      doc.text(`Receipt no: ${receiptNo}`);
      // THE SCHOOL'S DAY, not the server's. `paidAt` is an INSTANT (the column
      // is DateTime, unlike the `@db.Date` due dates elsewhere in this file), so
      // slicing its UTC form dates a payment taken at 22:00 in Toronto to the
      // NEXT day — on the document a family keeps and a bursar reconciles
      // against the bank. Third defect on this one artifact, after the naive
      // minor/100 and the naira sign pdfkit cannot draw.
      doc.text(`Date: ${schoolDateString(data.timezone, data.pay.paidAt)}`);
      doc.text(`Pupil: ${data.studentName}`);
      if (data.purpose) doc.text(`For: ${data.purpose}`);
      doc.text(`Invoice: ${data.pay.invoice.reference}`);
      doc.moveDown();
      doc.fontSize(12).text(`${data.pay.kind === "REFUND" ? "Refund" : "Amount received"}: ${money(data.pay.amountMinor)}`);
      doc.fontSize(10).text(`Method: ${data.pay.method}${data.pay.reference ? ` · ref ${data.pay.reference}` : ""}`);
      doc.moveDown();
      doc.text(
        data.balanceMinor <= 0 ? "Invoice fully settled." : `Outstanding balance: ${money(data.balanceMinor)}`,
      );
      if (data.receipt && data.verifyUrl) {
        // How a stranger checks it: the school's own page answers for the code,
        // so a doctored amount on a forwarded PDF is caught by comparison.
        doc.moveDown(1.5);
        const qr = 64;
        const y = doc.y;
        drawQrCode(doc, data.verifyUrl, doc.page.width - doc.page.margins.right - qr, y, qr);
        const textWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right - qr - 10;
        doc.fontSize(8).fillColor("#333").text(`Verification code ${formatVerificationCode(data.receipt.verificationCode)}`, doc.page.margins.left, y + 6, { width: textWidth });
        doc.text(`Check this receipt at ${data.verifyUrl.replace(/^https?:\/\//, "")}`, { width: textWidth });
        doc.y = Math.max(doc.y, y + qr);
        doc.x = doc.page.margins.left;
      }
      doc.moveDown(2).fontSize(8).fillColor("#666").text("Computer-generated receipt — valid without signature.", { align: "center" });
      doc.end();
    });
    return { buffer, filename: `${receiptNo}.pdf` };
  }

  /**
   * The INVOICE as a document a family can keep, print and pay against
   * (finance stage 2 — the plan's "parent-readable invoice PDF"; there was a
   * receipt and no bill). Scoped exactly as the invoice page is: the finance
   * read scope, or the pupil and their guardians — and a DRAFT is not a bill,
   * so it is 404 to a family as it is on their list. Audited like a receipt.
   *
   * Everything on it comes from the stored invoice, never recomputed from a
   * schedule: a later version of the schedule must not change what an old bill
   * says.
   */
  async invoicePdf(p: Principal, invoiceId: string): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({
        where: { id: invoiceId },
        include: { lineItems: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
      });
      if (!inv) throw new NotFoundException("Invoice not found");
      const isStaff = inFinanceReadScope(p.roles);
      const isFamily =
        p.userId === inv.studentId ||
        !!(await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId: inv.studentId }, select: { id: true } }));
      if (!isStaff && !(isFamily && inv.status !== "DRAFT")) throw new NotFoundException("Invoice not found"); // 404-not-403
      const [student, school, session, term, paid] = await Promise.all([
        tx.user.findFirst({ where: { id: inv.studentId }, select: { name: true } }),
        tx.school.findFirst({ where: { id: p.schoolId }, select: { name: true, country: true, timezone: true } }),
        inv.academicSessionId ? tx.academicSession.findFirst({ where: { id: inv.academicSessionId }, select: { name: true } }) : null,
        inv.termId ? tx.term.findFirst({ where: { id: inv.termId }, select: { name: true } }) : null,
        this.paidMinor(tx, inv.id),
      ]);
      await this.audit.record(
        { actorId: p.userId, action: "fee.invoice.document", entity: "invoice", entityId: inv.id, schoolId: p.schoolId },
        tx,
      );
      const billFact = (await billFacts(tx, [inv.id])).get(inv.id) ?? null;
      return {
        inv,
        paid,
        // Whose bill and what for, in the SAME words as every email about it (fees/bill-facts.ts).
        studentName: billFact ? pupilLine(billFact) : (student?.name ?? "Student"),
        purpose: billFact?.purpose ?? null,
        schoolName: school?.name ?? "",
        timezone: resolveRegion(school ?? {}).timezone,
        period: term && session ? `${term.name}, ${session.name}` : (session?.name ?? null),
      };
    });

    const logo = (await this.branding?.getLogoBytes(p.schoolId).catch(() => null)) ?? null;
    const { inv } = data;
    // formatMoneyPdf: the naira sign and U+202F do not exist in pdfkit's fonts.
    const money = (minor: number) => formatMoneyPdf(minor, inv.currency);
    const outstanding = inv.totalMinor - data.paid;
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = createPdfDocument({ size: "A4", margin: 48 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      if (logo) {
        try {
          doc.image(logo, doc.page.width / 2 - 26, 40, { fit: [52, 52], align: "center" });
          doc.moveDown(3.5);
        } catch {
          /* a corrupt logo must not cost a family their bill */
        }
      }
      doc.fontSize(17).text(data.schoolName, { align: "center" });
      doc.moveDown(0.3).fontSize(13).text("INVOICE", { align: "center" });
      doc.moveDown();
      doc.fontSize(10);
      doc.text(`Invoice no: ${inv.reference}`);
      // The day it was ISSUED, at the school — an instant, so converted.
      doc.text(`Issued: ${inv.issuedAt ? schoolDateString(data.timezone, inv.issuedAt) : "not yet issued (draft)"}`);
      // `@db.Date` is a DAY stored as UTC midnight — read in UTC, never shifted.
      doc.text(`Due: ${inv.dueDate.toISOString().slice(0, 10)}`);
      doc.text(`Pupil: ${data.studentName}`);
      if (data.purpose) doc.text(`For: ${data.purpose}`);
      else if (data.period) doc.text(`For: ${data.period}`);
      if (inv.status === "CANCELLED") {
        doc.moveDown(0.5).fillColor("#b00020").fontSize(12).text("CANCELLED — this invoice is not payable.");
        if (inv.cancellationReason) doc.fontSize(10).text(`Reason: ${inv.cancellationReason}`);
        doc.fillColor("#000");
      }
      doc.moveDown();

      const left = doc.page.margins.left;
      const width = doc.page.width - left - doc.page.margins.right;
      const col = { desc: left, qty: left + width * 0.58, unit: left + width * 0.66, total: left + width * 0.83 };
      const row = (y: number, cells: [string, string, string, string], bold = false) => {
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(10);
        doc.text(cells[0], col.desc, y, { width: width * 0.56, lineBreak: false, ellipsis: true });
        doc.text(cells[1], col.qty, y, { width: width * 0.07, align: "right", lineBreak: false });
        doc.text(cells[2], col.unit, y, { width: width * 0.16, align: "right", lineBreak: false });
        doc.text(cells[3], col.total, y, { width: width * 0.17, align: "right", lineBreak: false });
      };
      let y = doc.y;
      row(y, ["Description", "Qty", "Unit", "Amount"], true);
      y += 16;
      doc.moveTo(left, y - 3).lineTo(left + width, y - 3).strokeColor("#999").stroke();
      for (const l of inv.lineItems) {
        if (y > doc.page.height - 140) {
          doc.addPage();
          y = doc.page.margins.top;
        }
        row(y, [l.description, String(l.quantity), money(l.amountMinor), money(l.amountMinor * l.quantity)]);
        y += 15;
      }
      doc.moveTo(left, y + 2).lineTo(left + width, y + 2).strokeColor("#999").stroke();
      y += 8;
      row(y, ["Total", "", "", money(inv.totalMinor)], true);
      y += 15;
      row(y, ["Paid", "", "", money(data.paid)]);
      y += 15;
      row(y, [outstanding <= 0 ? "Balance" : "Outstanding", "", "", money(Math.max(outstanding, 0))], true);
      doc.font("Helvetica");
      doc.x = left;
      doc.y = y + 30;
      if (inv.status !== "CANCELLED" && outstanding > 0) {
        doc.fontSize(9).text(
          `Pay online from the Fees page of the school portal, or at the school office quoting invoice ${inv.reference}.`,
          left,
          doc.y,
          { width },
        );
      }
      doc.moveDown(2).fontSize(8).fillColor("#666").text("Computer-generated invoice — valid without signature.", left, doc.y, { width, align: "center" });
      doc.end();
    });
    return { buffer, filename: `${inv.reference}.pdf` };
  }

  /**
   * A CREDIT NOTE as a document (decision D3): the approved adjustment, under
   * the number it was given on approval. Scoped exactly as the invoice it
   * corrects — the finance read scope, or the pupil and their guardians — and
   * only once APPROVED: a request awaiting a second signature is not a
   * document anybody may hold, so it is 404 to everyone, as is a rejection.
   * Audited like the invoice itself.
   */
  async creditNotePdf(p: Principal, adjustmentId: string): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const adj = await tx.invoiceAdjustment.findFirst({ where: { id: adjustmentId } });
      if (!adj || adj.status !== "APPROVED") throw new NotFoundException("Credit note not found");
      const inv = await tx.invoice.findFirst({ where: { id: adj.invoiceId } });
      if (!inv) throw new NotFoundException("Credit note not found");
      const isStaff = inFinanceReadScope(p.roles);
      const isFamily =
        p.userId === inv.studentId ||
        !!(await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId: inv.studentId }, select: { id: true } }));
      if (!isStaff && !isFamily) throw new NotFoundException("Credit note not found"); // 404-not-403
      const [student, school, approver] = await Promise.all([
        tx.user.findFirst({ where: { id: inv.studentId }, select: { name: true } }),
        tx.school.findFirst({ where: { id: p.schoolId }, select: { name: true, country: true, timezone: true } }),
        adj.approvedById ? tx.user.findFirst({ where: { id: adj.approvedById }, select: { name: true } }) : null,
      ]);
      await this.audit.record(
        { actorId: p.userId, action: "fee.creditnote.document", entity: "invoice_adjustment", entityId: adj.id, schoolId: p.schoolId },
        tx,
      );
      const billFact = (await billFacts(tx, [inv.id])).get(inv.id) ?? null;
      return {
        adj,
        inv,
        // Whose bill and what for, in the SAME words as every email about it (fees/bill-facts.ts).
        studentName: billFact ? pupilLine(billFact) : (student?.name ?? "Student"),
        purpose: billFact?.purpose ?? null,
        schoolName: school?.name ?? "",
        approverName: approver?.name ?? null,
        timezone: resolveRegion(school ?? {}).timezone,
      };
    });

    const logo = (await this.branding?.getLogoBytes(p.schoolId).catch(() => null)) ?? null;
    const { adj, inv } = data;
    const money = (minor: number) => formatMoneyPdf(minor, inv.currency);
    // An adjustment approved before credit notes were numbered has no number,
    // and one is NOT invented now — that would claim a sequence nobody issued.
    const number = adj.creditNoteNumber;
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = createPdfDocument({ size: "A4", margin: 48 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      if (logo) {
        try {
          doc.image(logo, doc.page.width / 2 - 26, 40, { fit: [52, 52], align: "center" });
          doc.moveDown(3.5);
        } catch {
          /* a corrupt logo must not cost a family their document */
        }
      }
      doc.fontSize(17).text(data.schoolName, { align: "center" });
      doc.moveDown(0.3).fontSize(13).text("CREDIT NOTE", { align: "center" });
      doc.moveDown();
      doc.fontSize(10);
      doc.text(number ? `Credit note no: ${number}` : "Credit note (approved before credit notes were numbered — unnumbered)");
      // The day it was APPROVED, at the school — the day it took effect.
      const decided = adj.approvedAt ?? adj.updatedAt;
      doc.text(`Date: ${schoolDateString(data.timezone, decided)}`);
      doc.text(`Against invoice: ${inv.reference}`);
      doc.text(`Pupil: ${data.studentName}`);
      if (data.purpose) doc.text(`For: ${data.purpose}`);
      doc.moveDown();
      doc.fontSize(11).text(`${adj.kind === "WAIVER" ? "Waiver" : "Discount"}: ${adj.reason}`);
      doc.moveDown(0.5);
      doc.font("Helvetica-Bold").fontSize(12).text(`Amount credited: ${money(adj.amountMinor)}`);
      doc.font("Helvetica").fontSize(10);
      doc.moveDown();
      doc.text(`This reduces invoice ${inv.reference} by the amount above. The invoice now totals ${money(inv.totalMinor)}.`);
      if (data.approverName) doc.moveDown(0.5).text(`Approved by: ${data.approverName}`);
      doc.moveDown(2).fontSize(8).fillColor("#666").text("Computer-generated credit note — valid without signature.", { align: "center" });
      doc.end();
    });
    return { buffer, filename: `${number ?? `credit-note-${adj.id.slice(0, 8)}`}.pdf` };
  }

  /** Every POSTED payment in [from,to] as formula-guarded CSV (fee.manage). */
  /**
   * How many rows one journal export carries. A finance artifact is complete or
   * it is refused; it is never quietly short.
   */
  private static readonly JOURNAL_ROW_CAP = 10_000;

  async journalCsv(p: Principal, from: string, to: string): Promise<{ csv: string; filename: string }> {
    const window = dateWindow(from, to);
    const rows = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const pays = await tx.payment.findMany({
        // The controller hand-rolled a `^\d{4}-\d{2}-\d{2}$` check and this
        // built the Dates again from the raw strings — one rule, stated twice,
        // for one export. The helper states it once.
        where: { status: "POSTED", paidAt: { gte: window.from, lte: window.to } },
        include: {
          invoice: { select: { reference: true, studentId: true, currency: true } },
          // The STORED receipt number — the one on the PDF the payer holds.
          receipts: { where: { status: "ISSUED" }, select: { number: true }, take: 1 },
        },
        orderBy: { paidAt: "asc" },
        // ONE PAST THE CAP, so an overflow is DETECTED rather than delivered.
        //
        // This read `take: 10_000` and said nothing. The journal is imported
        // into a ledger by an accountant, so a file that is quietly 10,000 rows
        // long when the period holds more is a reconciliation that balances
        // against the wrong figure — and nothing in the CSV, the filename or
        // the download says a row was dropped.
        //
        // The cap is REACHABLE, not theoretical: a 1,000-pupil school on
        // instalments raises a few payments per pupil per term, so a
        // year-to-date export is in this range.
        //
        // The late-fee sweep 230 lines up in THIS FILE already states the rule
        // it needed — "NO SILENT CAP: a truncated sweep that looks complete is
        // how a backlog hides" — and warns when it hits its own limit.
        take: FeeOpsService.JOURNAL_ROW_CAP + 1,
      });
      // REFUSED, not truncated. A short ledger cannot be recovered from by the
      // person reading it, because nothing tells them to look; a refusal naming
      // the count and the fix is actionable in the moment. The count is read
      // only on this path, so the ordinary export pays nothing for it.
      if (pays.length > FeeOpsService.JOURNAL_ROW_CAP) {
        const total = await tx.payment.count({
          where: { status: "POSTED", paidAt: { gte: window.from, lte: window.to } },
        });
        throw new BadRequestException(
          `That period holds ${total.toLocaleString()} posted payments, more than the ${FeeOpsService.JOURNAL_ROW_CAP.toLocaleString()} a single journal export carries. Export it in narrower ranges — a term or a month at a time — so the ledger you import is complete.`,
        );
      }
      const studentIds = [...new Set(pays.map((x: { invoice: { studentId: string } }) => x.invoice.studentId))];
      const students = studentIds.length
        ? await tx.user.findMany({ where: { id: { in: studentIds as string[] } }, select: { id: true, name: true } })
        : [];
      const nameOf = new Map(students.map((s: { id: string; name: string }) => [s.id, s.name]));
      return pays.map(
        (x: {
          id: string;
          paidAt: Date;
          amountMinor: number;
          kind: string;
          method: string;
          reference: string | null;
          invoice: { reference: string; studentId: string; currency: string };
          receipts: Array<{ number: string }>;
        }) => ({
          date: x.paidAt.toISOString().slice(0, 10),
          // It used to be RE-DERIVED here from `paidAt`, while the PDF derived it
          // from `createdAt`: a backdated payment had one number in the ledger
          // and another on the receipt. Both now read the record. A refund or
          // applied credit is not a receipt and leaves the column empty.
          receipt: x.receipts[0]?.number ?? "",
          invoice: x.invoice.reference,
          student: nameOf.get(x.invoice.studentId) ?? x.invoice.studentId,
          method: x.method,
          kind: x.kind,
          currency: x.invoice.currency,
          // Signed major-unit amount: refunds negative — a ready journal column.
          // The journal is read into a ledger: scale by the CURRENCY, not by 100.
          amount: toMajor(x.kind === "REFUND" ? -x.amountMinor : x.amountMinor, x.invoice.currency).toFixed(
            currencyDecimals(x.invoice.currency),
          ),
          gatewayRef: x.reference ?? "",
        }),
      );
    });
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "fee.journal.export",
          entity: "school",
          entityId: p.schoolId,
          schoolId: p.schoolId,
          metadata: { from, to, rows: rows.length },
        },
        tx,
      ),
    );
    const header = ["Date", "Receipt", "Invoice", "Student", "Method", "Kind", "Currency", "Amount", "GatewayRef"];
    const lines = [header.map(csvCell).join(",")];
    for (const r of rows) {
      lines.push(
        [r.date, r.receipt, r.invoice, r.student, r.method, r.kind, r.currency, r.amount, r.gatewayRef]
          .map(csvCell)
          .join(","),
      );
    }
    return { csv: lines.join("\r\n") + "\r\n", filename: `fee-journal-${from}-to-${to}.csv` };
  }
}

