// =============================================================================
// FeesService — fee catalog, invoices, payments, balances
// =============================================================================
// Finance staff (accountant / school_admin / principal) manage the catalog,
// issue invoices, and record payments; board has read oversight. Parents read
// their CHILDREN's invoices, students their OWN — relationship-scoped here on top
// of RLS. Money is INTEGER minor units throughout (no floats). Every financial
// mutation is audit-logged. Producers notify guardians on issue (amount due) and
// on full payment (receipt). Not-visible -> 404 (never 403).
// =============================================================================

import { applyCreditToInvoiceInTx, applyCreditToOpenBillsInTx, pupilsWithCredit } from "./credit-apply";
import { billFacts, billFactsByReference, familyMessage, type BillFacts } from "./bill-facts";
import {
  resolveRegion,
  schoolDateString, FEES_PERMISSIONS, FINANCE_READ_ROLES } from "@sms/types";
import type { NotificationTypeValue, PendingPaymentPageDto } from "@sms/types";
import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
// VALUE import: Prisma.sql/join only resolve as values, not types (CLAUDE.md).
import { Prisma } from "@sms/db";
import {
  effectivePaymentApprovalThresholdMinor,
  PAYMENT_APPROVAL_WINDOW_HOURS,
  PLATFORM_HOME_CURRENCY,
  paymentNeedsApproval,
  type FeeCurrencyReportDto,
  type InvoiceSummaryDto,
  type InvoiceStatusValue,
  type PaymentMethodValue, formatMoney, FEE_SOURCES, FEE_SOURCE_LABELS } from "@sms/types";
import type { FeeSourceReportDto, FeeSource } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { NotificationService } from "../notifications/notification.service";
import { PaystackService } from "../payments/paystack.service";
import { SchoolRegionService } from "../foundation/school-region.service";
import { dateWindow } from "../common/status-filter";
import { allocatePayment, netPaidByInvoice, netPaidByInvoiceSql, netPaidMinor } from "./net-paid";
import { invoiceStatusForNet } from "./net-paid";
import { nextInvoiceNumber } from "./invoice-number";
import { EVER_ENROLLED_STUDENT, ON_ROLL_STUDENT } from "../common/student-scope";
import { AllocationService, pendingCancellationOf } from "./allocation.service";
import { moveInvoiceMoneyToCredit } from "./credit-move";
import { lockInvoices, openInvoicesOf, pendingByInvoice, type OpenInvoiceRow } from "./open-invoices";
import { planAllocation, type CancelInvoiceResultDto, type RecordAcrossResultDto, type StudentOpenInvoicesDto } from "@sms/types";
import { assertReferenceNotUsed, normaliseReference, otherUse, usesOfReferences } from "./duplicate-reference";
import { assertCanSeePupilMoney } from "./pupil-money-scope";

/** Roles that see ALL billing rows in the tenant. */
/** Invoices per page. One issue run for a class is ~30-40 rows, so a page shows a
 *  class's worth at a time. */
const INVOICE_PAGE_SIZE = 50;
/** Ceiling a caller can request per page. */
const INVOICE_PAGE_MAX = 200;

// junior_admin does "fee RECORDING" for the whole school (CLAUDE.md) and holds
// fee.read + fee.manage. Without it here both were dead: /invoices returned zero
// rows, assertCanAccessStudent 404'd every invoice, and /fees/reports answered
// scope:"none" (which bounces the page back to /fees). A tier that may record a
// payment could not open a single invoice to record one against.
//
// SECURITY: this set is a ROW SCOPE, never an authority. Approving a payment or
// a refund needs fee.approve, which junior_admin deliberately does NOT hold — so
// the maker-checker split survives untouched: junior_admin records, and a
// different person with fee.approve releases anything over the threshold.
const BILLING_WIDE_ROLES = new Set<string>(FINANCE_READ_ROLES);

export interface FeeItemInput {
  name: string;
  description?: string | null;
  amountMinor: number;
  currency?: string;
  active?: boolean;
}
export interface InvoiceLineInput {
  description: string;
  amountMinor: number;
  quantity?: number;
  feeItemId?: string | null;
}
export interface CreateInvoiceInput {
  studentId: string;
  dueDate: string; // YYYY-MM-DD
  reference?: string;
  notes?: string | null;
  currency?: string;
  lines: InvoiceLineInput[];
}
export interface PaymentInput {
  amountMinor: number;
  method: PaymentMethodValue;
  kind?: "PAYMENT" | "REFUND";
  reference?: string | null;
  note?: string | null;
  paidAt?: string;
  /** The recorder confirmed this is a different payment from the earlier one
   *  carrying the same reference (stage 6c). */
  confirmDuplicateReference?: boolean;
}

/** One page of the approver queue. Oldest first — a queue is worked from the
 *  front, and a cap then drops the newest arrival rather than the longest wait. */
const PENDING_PAGE_SIZE = 200;

/** What `resolveRegion` reads off a school row. */
const SCHOOL_REGION_SELECT = { currency: true, country: true, timezone: true, locale: true, complianceRegime: true } as const;

/** A bill search matching more pupils than this asks for more of the name. */
/** How many days ahead the "due soon" notice looks (stage 8e). */
export const DUE_SOON_DAYS = 3;
/** One school's due-soon run touches at most this many bills; the rest is
 *  reported as backlog, never silently left. */
const DUE_SOON_SWEEP_LIMIT = 2000;
const INVOICE_SEARCH_PUPIL_CAP = 500;
/** …and one matching more bill numbers than this, more of the number. */
const INVOICE_SEARCH_BILL_CAP = 2_000;
type InvoiceRowForList = { id: string; studentId: string; scheduleId: string | null; status: string; totalMinor: number; currency: string; reference: string; dueDate: Date };

@Injectable()
export class FeesService {
  private readonly logger = new Logger("Fees");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly notifications: NotificationService,
    private readonly paystack: PaystackService,
    private readonly region: SchoolRegionService,
    // Optional so a test that builds the service by hand still can; absent, an
    // invoice holding money is refused cancellation as it was before 5b.
    @Optional() private readonly allocation?: AllocationService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }
  private isBillingWide(p: Principal): boolean {
    return p.roles.some((r) => BILLING_WIDE_ROLES.has(r));
  }

  // --- fee catalog (manage roles) -------------------------------------------
  async listFeeItems(p: Principal) {
    return this.db.runAsTenant(this.ctx(p), (tx) =>
      tx.feeItem.findMany({ orderBy: { name: "asc" } }),
    );
  }

  async createFeeItem(p: Principal, input: FeeItemInput) {
    this.assertNonNegative(input.amountMinor, "amountMinor");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const item = await tx.feeItem.create({
        data: {
          schoolId: p.schoolId,
          name: input.name,
          description: input.description ?? null,
          amountMinor: input.amountMinor,
          currency: input.currency ?? "NGN",
          active: input.active ?? true,
        },
      });
      await this.log(tx, p, "fee.item.create", "fee_item", item.id);
      return item;
    });
  }

  async updateFeeItem(p: Principal, id: string, input: Partial<FeeItemInput>) {
    if (input.amountMinor !== undefined) this.assertNonNegative(input.amountMinor, "amountMinor");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const existing = await tx.feeItem.findFirst({ where: { id }, select: { id: true } });
      if (!existing) throw new NotFoundException("Fee item not found");
      const item = await tx.feeItem.update({
        where: { id },
        data: {
          name: input.name,
          description: input.description ?? undefined,
          amountMinor: input.amountMinor,
          currency: input.currency,
          active: input.active,
        },
      });
      await this.log(tx, p, "fee.item.update", "fee_item", id);
      return item;
    });
  }

  // --- invoices --------------------------------------------------------------
  async createInvoice(p: Principal, input: CreateInvoiceInput) {
    if (!input.lines || input.lines.length === 0) {
      throw new BadRequestException("An invoice needs at least one line item");
    }
    for (const l of input.lines) {
      this.assertNonNegative(l.amountMinor, "amountMinor");
      if ((l.quantity ?? 1) < 1) throw new BadRequestException("quantity must be >= 1");
    }
    const total = input.lines.reduce((n, l) => n + l.amountMinor * (l.quantity ?? 1), 0);

    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const student = await tx.user.findFirst({
        where: { id: input.studentId },
        select: { id: true },
      });
      if (!student) throw new NotFoundException("Student not found");

      // THE SCHOOL'S OWN CURRENCY, not the platform's.
      //
      // This read `input.currency ?? "NGN"`, so a school that had explicitly set
      // its fee currency still had every bill it raised denominated in naira.
      // Measured on a US school with `currency = 'USD'`: the invoice came back
      // NGN. The three OTHER paths that raise a charge — library fines, hostel
      // rent, transport fares — all resolve `school.currency` and say why; this
      // is the one a bursar actually uses to bill tuition, and it was the one
      // left. Sibling asymmetry with the careful halves written first.
      //
      // It is not only a wrong label. `initInvoicePayment` branches on
      // `invoice.currency` to pick the rail, settlement REFUSES a charge whose
      // currency differs from the invoice, and the student CREDIT ledger is
      // denominated in the SCHOOL's currency — so an overpayment credit could
      // never be spent against these invoices. Observed live: credit ledger
      // USD, `balances: []`, invoice NGN.
      const school = await tx.school.findFirst({
        where: { id: p.schoolId },
        select: { currency: true },
      });
      const invoice = await tx.invoice.create({
        data: {
          schoolId: p.schoolId,
          studentId: input.studentId,
          // The school's own sequence (decision D5) unless staff typed one.
          reference: input.reference?.trim() || (await nextInvoiceNumber(tx, p.schoolId)),
          status: "DRAFT",
          // An explicit currency still wins — a school may raise a bill in a
          // currency other than its own, and invoices carry their own per row.
          currency: input.currency ?? school?.currency ?? "NGN",
          totalMinor: total,
          dueDate: new Date(input.dueDate),
          notes: input.notes ?? null,
          createdById: p.userId,
        },
      });
      // One bulk insert for the invoice lines (not one INSERT per line).
      await tx.invoiceLineItem.createMany({
        data: input.lines.map((l) => ({
          schoolId: p.schoolId,
          invoiceId: invoice.id,
          feeItemId: l.feeItemId ?? null,
          description: l.description,
          amountMinor: l.amountMinor,
          quantity: l.quantity ?? 1,
          // The school's own catalogue. Hostel, transport and library raise
          // their charges through their own services and stamp their own.
          source: FEE_SOURCES.TUITION,
        })),
      });
      await this.log(tx, p, "fee.invoice.create", "invoice", invoice.id, {
        studentId: input.studentId,
        totalMinor: total,
      });
      return this.loadInvoice(tx, invoice.id);
    });
  }

  /**
   * Every pupil ON ROLL, by name — who a bill can be raised to.
   *
   * The /fees "raise an invoice" form took its picker from `GET /students`,
   * which needs `class.read`: the accountant and bursar — the people who raise
   * invoices — do not hold it, so the form never rendered for them at all.
   * Gated like the form itself (`fee.manage`), on the one ON-ROLL definition.
   */
  async billablePupils(p: Principal): Promise<Array<{ id: string; name: string }>> {
    return this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
      tx.user.findMany({ where: ON_ROLL_STUDENT, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true } }),
    );
  }

  /** Send payment reminders to guardians of students with OUTSTANDING invoices
   *  (ISSUED / PARTIALLY_PAID). Optionally only overdue ones (dueDate < today).
   *  Reuses the guardian-notify path (in-app + email/SMS via the channel provider).
   *  Staff-triggered (fee.manage). Returns how many reminders were sent. */
  async sendFeeReminders(
    p: Principal,
    opts: { overdueOnly?: boolean } = {},
  ): Promise<{ reminded: number; invoices: number; unreachable: number; backlog: number }> {
    // OVERDUE IS JUDGED ON THE SCHOOL'S CALENDAR DAY. This compared the due
    // day (a `@db.Date`, midnight UTC) with the server's clock, so a Lagos bill
    // due today read as overdue from 01:00 local, and in a zone west of UTC a
    // bill was chased the evening BEFORE it fell due.
    let today = new Date();
    const { rows: targets, backlog } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      today = new Date(`${await this.schoolDayInTx(tx, p.schoolId)}T00:00:00Z`);
      // RAW, with the statuses as LITERALS — see sendDueSoonNotices. Prisma's
      // `CAST($1::text AS "InvoiceStatus")` cannot be matched to the partial
      // `invoice_reminder_rotation_idx`, so the index this sweep's ordering was
      // built for was NEVER used: measured at ten years, the count took 830 ms
      // and the page 311 ms, per school, per run, growing every year — against
      // 3.6 ms as an Index Only Scan.
      const overdueBefore = opts.overdueOnly ? Prisma.sql`AND "dueDate" < ${today}` : Prisma.empty;
      // COUNTED IN THE DATABASE over the same predicate the page is drawn from,
      // so `backlog` is due work queued behind the cap rather than an estimate.
      // An unpaid invoice never closes itself, so arrears only accumulate:
      // measured at five years, 5,001 overdue against a cap of 2,000, and the
      // sweep reported a clean run having left 3,001 families unchased.
      const due = Number(
        (await tx.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM invoice WHERE status IN ('ISSUED', 'PARTIALLY_PAID') ${overdueBefore}`)[0]?.n ?? 0,
      );
      // LEAST RECENTLY CHASED FIRST, and never-chased before either.
      //
      // An unpaid invoice never leaves this predicate — the sweep writes a
      // notification, not the invoice — so ordering by DUE DATE alone took the
      // identical page every week for ever: measured on 2,100 overdue invoices
      // against a cap of 2,000, two full runs each reminded the SAME 2,000 and
      // the 100 newest arrears were never chased once. `lastRemindedAt` is the
      // one thing the sweep changes, so ordering by it rotates; due date breaks
      // the tie, so within one rotation the oldest debt is asked for first.
      // `currency` because the reminder QUOTES the balance in the bill's own.
      const invoices = await tx.$queryRaw<Array<{ id: string; studentId: string; reference: string; totalMinor: number; dueDate: Date; currency: string }>>`
        SELECT id, "studentId", reference, "totalMinor", "dueDate", currency FROM invoice
         WHERE status IN ('ISSUED', 'PARTIALLY_PAID') ${overdueBefore}
         ORDER BY "lastRemindedAt" ASC NULLS FIRST, "dueDate", id
         LIMIT 2000`;
      // NET paid — POSTED payments MINUS POSTED refunds.
      //
      // This summed every POSTED row as a positive, so a refund made the family
      // look like they owed LESS. Measured live: an invoice of NGN 50,000 with
      // NGN 100 paid and NGN 400 refunded — NGN 50,300 genuinely outstanding —
      // reminded the family they owed **NGN 49,500**, short by twice the refund.
      //
      // Too low is the dangerous direction, as the fees service already records:
      // a balance that is too high is an argument at the bursar's desk, one that
      // is too low is money the school never asks for. And this is the message
      // that asks for it.
      //
      // A FIFTH site for this, and the gate could not see it: it refuses a
      // `payment.aggregate`/`groupBy` summing amountMinor, and this was a
      // `findMany` with a hand-rolled reduce.
      const ids = invoices.map((i: { id: string }) => i.id);
      const paidByInvoice = ids.length
        ? await netPaidByInvoice(tx, { invoiceId: { in: ids } })
        : new Map<string, number>();
      return {
        rows: invoices
          .map((inv: { id: string; studentId: string; reference: string; totalMinor: number; dueDate: Date; currency: string }) => ({
            ...inv,
            outstanding: inv.totalMinor - (paidByInvoice.get(inv.id) ?? 0),
          }))
          .filter((inv: { outstanding: number }) => inv.outstanding > 0),
        // What the CAP left, not what the settled-balance filter dropped: a row
        // whose balance turned out to be zero was handled, not deferred.
        backlog: Math.max(0, due - invoices.length),
      };
    });

    // EVERY family in ONE query. This opened a transaction PER INVOICE just to
    // find out who to write to, then another per guardian — so a school with
    // 900 overdue bills spent 2,700 transactions on a weekly reminder, and the
    // sweep runs for every school on the platform.
    const guardiansBy = new Map<string, string[]>();
    if (targets.length) {
      const links = (await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.parentChild.findMany({
          where: { studentId: { in: [...new Set(targets.map((t) => t.studentId))] } },
          select: { studentId: true, parentId: true },
        }),
      )) as Array<{ studentId: string; parentId: string }>;
      for (const l of links) guardiansBy.set(l.studentId, [...(guardiansBy.get(l.studentId) ?? []), l.parentId]);
    }
    // COUNT THE FAMILIES TOLD, NOT THE INVOICES WALKED.
    //
    // `reminded++` fired once per invoice whether or not anybody heard. An
    // invoice for a pupil with NO guardian linked incremented it exactly like
    // one that reached a parent, so the operator console read "30 reminded" for
    // a school that had told nobody anything.
    //
    // Measured on a 5,000-school fleet: every school with billable invoices and
    // no guardian links reported a full count of reminders and produced ZERO
    // FEE_REMINDER notifications. The number a school reads to decide whether
    // its families have been chased was a count of its own loop.
    //
    // `unreachable` is the fourth fact this repo already uses elsewhere — the
    // alumni broadcast reports it for records with no linked account, and for
    // the same reason: it is not `failed` (nothing went wrong) and not `skipped`
    // (the invoice was due); it is work that had nobody to deliver to, and the
    // school can fix it by linking a guardian.
    let reminded = 0;
    let unreachable = 0;
    const remindedIds: string[] = [];
    const facts = await this.factsFor(p, targets.map((t) => t.id));
    for (const inv of targets) {
      const overdue = inv.dueDate < today;
      const guardians = guardiansBy.get(inv.studentId) ?? [];
      if (guardians.length === 0) {
        unreachable++;
        continue;
      }
      // formatMoney, never minor/100: a bare `/100` with no symbol told a
      // Ghanaian parent they owed "5000.00" of nothing, and a CFA-franc parent
      // a HUNDREDTH of what they owe — in a message asking them to pay it.
      const msg = this.familyMessage(
        facts.get(inv.id),
        overdue ? "Overdue fee reminder" : "Fee payment reminder",
        `${this.money(inv.outstanding, inv.currency)} is still to pay on invoice ${inv.reference}${overdue ? `, which was due on ${this.dateOnly(inv.dueDate)}` : ""}.`,
      );
      await this.notifyGuardians(p, inv.studentId, {
        type: "FEE_REMINDER",
        ...msg,
        data: { invoiceId: inv.id, outstandingMinor: inv.outstanding },
      }, [], guardians);
      reminded++;
      remindedIds.push(inv.id);
    }
    // STAMPED AFTER THE FACT, in one statement, and only for invoices a family
    // was actually told about: an `unreachable` invoice has not been chased, so
    // marking it would push a pupil with no guardian linked to the back of the
    // rotation for ever and hide the very gap `unreachable` exists to report.
    if (remindedIds.length) {
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.$executeRaw`UPDATE invoice SET "lastRemindedAt" = now(), "updatedAt" = now() WHERE id = ANY(${remindedIds}::uuid[])`,
      );
    }
    // A FOURTH FACT beside reminded / unreachable / failed: due work left behind
    // the cap. Not `failed` (tried and could not), not `unreachable` (nobody to
    // tell) — invoices due a reminder that did not get one.
    return { reminded, invoices: targets.length, unreachable, backlog };
  }

  /**
   * "Your bill is due in a few days" — ONCE per bill, to the pupil's guardians
   * (finance stage 8e). The bills falling due in the next `DUE_SOON_DAYS` days
   * of the SCHOOL's calendar that are open, owe something and have not had the
   * notice. Oldest due first, capped, counted like the overdue reminder:
   * families told, pupils with nobody to tell, and the backlog behind the cap.
   *
   * Stamped (`dueSoonNotifiedAt`) only for bills a family was told about, so a
   * pupil with no guardian linked is reported, not silently marked done. A bill
   * already paid down to nothing — by money, a waiver or a credit note — owes
   * nothing and is not chased; it stays unstamped and simply ages out.
   */
  async sendDueSoonNotices(p: Principal): Promise<{ reminded: number; invoices: number; unreachable: number; backlog: number }> {
    const { rows: targets, backlog } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const today = await this.schoolDayInTx(tx, p.schoolId);
      const until = new Date(Date.parse(`${today}T00:00:00Z`) + DUE_SOON_DAYS * 86_400_000).toISOString().slice(0, 10);
      // RAW, with the statuses as LITERALS. Prisma sends an enum filter as
      // `CAST($1::text AS "InvoiceStatus")`, which Postgres cannot match to a
      // partial index's `status IN (…)` predicate — so the read SCANNED every
      // bill the school ever raised: 62 + 64 ms a run at ten years, per school,
      // growing every year. As literals it is an Index Only Scan on
      // `invoice_due_soon_idx` (1 ms). Due AFTER today and within the window: a
      // bill due today is the overdue reminder's business from tomorrow.
      const due = Number(
        (await tx.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM invoice
           WHERE status IN ('ISSUED', 'PARTIALLY_PAID') AND "dueSoonNotifiedAt" IS NULL
             AND "dueDate" > ${today}::date AND "dueDate" <= ${until}::date`)[0]?.n ?? 0,
      );
      const invoices = await tx.$queryRaw<Array<{ id: string; studentId: string; reference: string; totalMinor: number; dueDate: Date; currency: string }>>`
        SELECT id, "studentId", reference, "totalMinor", "dueDate", currency FROM invoice
         WHERE status IN ('ISSUED', 'PARTIALLY_PAID') AND "dueSoonNotifiedAt" IS NULL
           AND "dueDate" > ${today}::date AND "dueDate" <= ${until}::date
         ORDER BY "dueDate", id
         LIMIT ${DUE_SOON_SWEEP_LIMIT}`;
      const ids = invoices.map((i) => i.id);
      const paidByInvoice = ids.length ? await netPaidByInvoice(tx, { invoiceId: { in: ids } }) : new Map<string, number>();
      const pending = await pendingByInvoice(tx, ids);
      return {
        rows: invoices
          // Owed = total less what reached it, less what is recorded and awaiting
          // approval — the family's own summary rule, so the notice never asks
          // for money they have already handed over.
          .map((inv) => ({ ...inv, outstanding: inv.totalMinor - (paidByInvoice.get(inv.id) ?? 0) - Math.max(0, pending.get(inv.id) ?? 0) }))
          .filter((inv) => inv.outstanding > 0),
        backlog: Math.max(0, due - invoices.length),
      };
    });
    const guardiansBy = new Map<string, string[]>();
    if (targets.length) {
      const links = await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.parentChild.findMany({ where: { studentId: { in: [...new Set(targets.map((t) => t.studentId))] } }, select: { studentId: true, parentId: true } }),
      );
      for (const l of links) guardiansBy.set(l.studentId, [...(guardiansBy.get(l.studentId) ?? []), l.parentId]);
    }
    let reminded = 0;
    let unreachable = 0;
    const told: string[] = [];
    const facts = await this.factsFor(p, targets.map((t) => t.id));
    for (const inv of targets) {
      const guardians = guardiansBy.get(inv.studentId) ?? [];
      if (guardians.length === 0) {
        unreachable++;
        continue;
      }
      await this.notifyGuardians(p, inv.studentId, {
        type: "INVOICE_DUE_SOON",
        ...this.familyMessage(
          facts.get(inv.id),
          "A school bill is due soon",
          `Invoice ${inv.reference} is due on ${this.dateOnly(inv.dueDate)}, with ${this.money(inv.outstanding, inv.currency)} still to pay.`,
        ),
        data: { invoiceId: inv.id, outstandingMinor: inv.outstanding },
      }, [], guardians);
      reminded++;
      told.push(inv.id);
    }
    if (told.length) {
      // ONE array parameter, not one bind per bill (1,500 binds: 229 ms).
      await this.db.runAsTenant(this.ctx(p), (tx) =>
        tx.$executeRaw`UPDATE invoice SET "dueSoonNotifiedAt" = now(), "updatedAt" = now() WHERE id = ANY(${told}::uuid[])`,
      );
    }
    return { reminded, invoices: targets.length, unreachable, backlog };
  }

  /** What a family is told when a bill is issued — and NOT "₦0.00 is due"
   *  when a waiver covered all of it. */
  private issuedNotice(inv: { reference: string; totalMinor: number; currency: string; dueDate: Date }, creditAppliedMinor = 0, balanceAfterMinor?: number): string {
    if (inv.totalMinor <= 0) return `Invoice ${inv.reference} has nothing to pay — it is fully covered by a discount or waiver.`;
    const issued = `The school has issued invoice ${inv.reference} for ${this.money(inv.totalMinor, inv.currency)}, due on ${this.dateOnly(inv.dueDate)}.`;
    if (creditAppliedMinor <= 0) return issued;
    const left = balanceAfterMinor ?? inv.totalMinor - creditAppliedMinor;
    return (
      `${issued} ${this.money(creditAppliedMinor, inv.currency)} of the credit already on the account has been applied to it, ` +
      (left <= 0 ? "so it is fully paid — there is nothing to pay." : `so ${this.money(left, inv.currency)} is left to pay.`)
    );
  }

  /** DRAFT -> ISSUED, then notify the student's guardians of the amount due. */
  async issueInvoice(p: Principal, id: string) {
    const invoice = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({ where: { id } });
      if (!inv) throw new NotFoundException("Invoice not found");
      if (inv.status !== "DRAFT") {
        throw new BadRequestException(`Cannot issue an invoice that is ${inv.status}`);
      }
      // By the ONE rule, not a literal ISSUED: a bill a standing waiver took to
      // zero (stage 3) owes nothing and is PAID the moment it is issued — an
      // ISSUED zero bill is one the reminder sweep would chase for ever. Net
      // paid is 0 by rule, not by query: a DRAFT cannot take a payment
      // (`only-an-issued-bill-is-payable`).
      const updated = await tx.invoice.update({
        where: { id },
        data: { status: invoiceStatusForNet(0, inv.totalMinor), issuedAt: new Date() },
      });
      await this.log(tx, p, "fee.invoice.issue", "invoice", id);
      // Credit the family already holds pays the bill the moment it exists
      // (fees/credit-apply.ts) — never a bill at full balance, then a reminder.
      const credit = await applyCreditToInvoiceInTx(tx, { schoolId: p.schoolId, actorId: p.userId, audit: this.audit, trigger: "INVOICE_ISSUED" }, id);
      return { ...updated, creditAppliedMinor: credit.appliedMinor, balanceAfterMinor: credit.balanceAfterMinor };
    });

    const facts = await this.factsFor(p, [invoice.id]);
    await this.notifyGuardians(p, invoice.studentId, {
      type: "INVOICE_ISSUED",
      ...this.familyMessage(facts.get(invoice.id), "New invoice", this.issuedNotice(invoice, invoice.creditAppliedMinor, invoice.balanceAfterMinor)),
      data: { invoiceId: invoice.id, reference: invoice.reference },
    });
    const { creditAppliedMinor: _c, balanceAfterMinor: _b, ...plain } = invoice;
    void _c; void _b;
    return plain;
  }

  /**
   * Issue MANY drafts in one action.
   *
   * A fee run is a batch — hostel rent for every boarder, transport fares for a
   * route, a term's tuition — and each one lands as a DRAFT invoice, because a
   * draft is where a bursar assembles a bill. There was no way to finish that:
   * `POST /invoices/:id/issue` is the only issue path and the UI offers it on
   * the single-invoice page, so making a 200-boarder rent run real meant
   * opening 200 invoices. What happens instead is that nobody does it, and the
   * charges stay DRAFT — invisible to families (the list deliberately hides
   * drafts), absent from receivables and the ageing report, and uncollectable
   * online.
   *
   * Explicit ids, never "issue everything": a draft is by definition a bill
   * somebody is still assembling, and a filter-driven sweep would issue the
   * half-finished one sitting next to the batch.
   *
   * PARTIAL SUCCESS IS THE HONEST OUTCOME. An id that is not DRAFT any more —
   * already issued, cancelled, issued by a colleague a second ago — is reported
   * as skipped rather than failing the batch, because the alternative is a
   * bursar pressing the button again and wondering which half took.
   */
  async issueInvoices(p: Principal, ids: string[]): Promise<{ issued: string[]; skipped: Array<{ id: string; reason: string }> }> {
    const issued: Array<{ id: string; studentId: string; reference: string; totalMinor: number; currency: string; dueDate: Date }> = [];
    const creditBy = new Map<string, { applied: number; left: number }>();
    const skipped: Array<{ id: string; reason: string }> = [];
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      for (const id of [...new Set(ids)]) {
        // Claimed, not read-then-written: two bursars pressing this on the same
        // batch would otherwise both "issue" it and both notify the family.
        const claimed = await tx.invoice.updateMany({
          where: { id, status: "DRAFT" },
          data: { status: "ISSUED", issuedAt: new Date() },
        });
        if (claimed.count === 0) {
          const inv = await tx.invoice.findFirst({ where: { id }, select: { status: true } });
          skipped.push({ id, reason: inv ? `already ${inv.status}` : "not found" });
          continue;
        }
        const inv = await tx.invoice.findFirst({
          where: { id },
          select: { id: true, studentId: true, reference: true, totalMinor: true, currency: true, dueDate: true },
        });
        if (inv) {
          issued.push(inv);
          // The same rule as the single issue: a zero bill is PAID, not ISSUED.
          // (Net paid 0: it was a DRAFT a statement ago, and a draft takes no payment.)
          const status = invoiceStatusForNet(0, inv.totalMinor);
          if (status !== "ISSUED") await tx.invoice.update({ where: { id }, data: { status } });
        }
        await this.log(tx, p, "fee.invoice.issue", "invoice", id, { bulk: true });
      }
      // Credit the families already hold pays these bills now. ONE grouped
      // query decides who has any; only those pay the per-bill cost.
      const holders = await pupilsWithCredit(tx, issued.map((i) => i.studentId));
      for (const inv of issued) {
        if (!holders.has(inv.studentId)) continue;
        const r = await applyCreditToInvoiceInTx(tx, { schoolId: p.schoolId, actorId: p.userId, audit: this.audit, trigger: "INVOICE_ISSUED" }, inv.id);
        if (r.appliedMinor > 0) creditBy.set(inv.id, { applied: r.appliedMinor, left: r.balanceAfterMinor });
      }
    });
    // Told AFTER the transaction, one family at a time: a notification failure
    // must not roll back invoices that are now real bills.
    const issuedFacts = await this.factsFor(p, issued.map((i) => i.id));
    for (const inv of issued) {
      const c = creditBy.get(inv.id);
      await this.notifyGuardians(p, inv.studentId, {
        type: "INVOICE_ISSUED",
        ...this.familyMessage(issuedFacts.get(inv.id), "New invoice", this.issuedNotice(inv, c?.applied ?? 0, c?.left)),
        data: { invoiceId: inv.id, reference: inv.reference },
      });
    }
    return { issued: issued.map((i) => i.id), skipped };
  }

  async cancelInvoice(p: Principal, id: string, reason: string): Promise<CancelInvoiceResultDto> {
    const why = (reason ?? "").trim();
    if (why.length < 3) throw new BadRequestException("Say why the invoice is being cancelled.");
    const outcome = await this.db.runAsTenant(this.ctx(p), async (tx): Promise<{ toCredit: true } | { updated: Prisma.InvoiceGetPayload<object>; wasAnnounced: boolean }> => {
      // Locked like every other writer that reads an invoice's money and then
      // changes it, so a payment cannot land between the check and the cancel.
      await tx.$executeRaw`SELECT id FROM "invoice" WHERE id = ${id}::uuid FOR UPDATE`;
      const inv = await tx.invoice.findFirst({ where: { id } });
      if (!inv) throw new NotFoundException("Invoice not found");
      if (inv.status === "CANCELLED") throw new BadRequestException("This invoice is already cancelled.");
      if (inv.status === "PAID") throw new BadRequestException("Cannot cancel a paid invoice");
      // NO CANCELLING A BILL THAT HOLDS MONEY (finding F-1). Only PAID was
      // refused, so a PART-PAID invoice could be cancelled by one person with
      // its money left recorded against a cancelled bill — not credited, not
      // refunded, not flagged, and visible nowhere a family would look. Money
      // awaiting approval counts: it is committed against this invoice. The way
      // out is a refund, which a second person approves; once the net paid is
      // zero, the bill can be withdrawn.
      const paid = await this.paidMinor(tx, id);
      const pending = await this.pendingMinor(tx, id);
      if (pending !== 0) {
        throw new BadRequestException(
          "A payment on this invoice is waiting for approval. Approve or reject it first — an invoice holding money cannot be cancelled until what it holds is settled.",
        );
      }
      // FROM STAGE 5B: an invoice holding money is cancelled INTO THE PUPIL'S
      // CREDIT, by a second fee approver (AllocationService). Nothing changes
      // here; the request is raised once this transaction has let go.
      if (paid > 0 && this.allocation) return { toCredit: true as const };
      if (paid !== 0) {
        throw new BadRequestException(
          "Money has been paid against this invoice. Record a refund for it first (a second person approves it); once nothing is paid, the invoice can be cancelled.",
        );
      }
      const row = await tx.invoice.update({
        where: { id },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancellationReason: why.slice(0, 500) },
      });
      await this.log(tx, p, "fee.invoice.cancel", "invoice", id, { reason: why.slice(0, 500), previousStatus: inv.status });
      // RETRACT ONLY WHAT WAS SENT, AND ONLY ONCE.
      //
      // Issuing is what emails the family; a DRAFT is where a bursar assembles a
      // bill and was never announced, so cancelling one stays silent — a "your
      // invoice is cancelled" for a bill they never heard of would be the first
      // they knew of any of it.
      //
      // And cancelling is not blocked on an already-CANCELLED invoice, so the
      // notice keys on the TRANSITION rather than on the outcome: pressing
      // Cancel twice sent the family two identical withdrawals. Caught by the
      // live probe re-running, not by reading — the same duplicate-alert defect
      // the register beside it has just been fixed for.
      // A second press is now refused above ("already cancelled"), so the
      // transition is the only thing left to key the notice on.
      return { updated: row, wasAnnounced: inv.status !== "DRAFT" };
    });
    if ("toCredit" in outcome) {
      const r = await this.allocation!.requestCancelToCredit(p, id, why);
      return { pendingApproval: true, requestId: r.requestId, creditMinor: r.creditMinor };
    }
    const { updated, wasAnnounced } = outcome;

    // A BILL WITHDRAWN IS WITHDRAWN OUT LOUD.
    //
    // Issuing emails the guardians "Invoice X for Y is due on Z"; cancelling
    // told them nothing, so the family's last word was that they owed money the
    // school had since withdrawn. Paying it is already refused, so a parent
    // acting on that message meets a refusal with no explanation.
    //
    // Third instance of this class here after a withdrawn duty and a retracted
    // bus boarding, and the second on a notice a family acts on.
    if (wasAnnounced) {
      const cancelFacts = await this.factsFor(p, [updated.id]);
      const cancelMsg = this.familyMessage(
        cancelFacts.get(updated.id),
        "Invoice cancelled",
        `Invoice ${updated.reference} for ${this.money(updated.totalMinor, updated.currency)} has been cancelled by the school and is no longer due. If you have already paid it, please contact the school office.`,
        { showDue: false },
      );
      await this.notifyGuardians(p, updated.studentId, {
        // The ESSENTIAL invoice type, so a family that muted billing mail cannot
        // keep the demand and miss the cancellation.
        type: "INVOICE_ISSUED",
        title: cancelMsg.title,
        // Only an invoice holding NOTHING is cancelled here (F-1): one holding
        // money is cancelled into credit by a second approver, with its own
        // notice saying where the money went. The sentence below is for money
        // still IN FLIGHT — a transfer the school has not recorded yet — and
        // promises no outcome, because the ledger has not made one.
        body: cancelMsg.body,
        data: { invoiceId: updated.id, reference: updated.reference },
      });
    }
    return { cancelled: true, invoiceId: updated.id };
  }

  /**
   * Receivables aging + collection summary (billing-wide staff/board only).
   *
   * scale: computed ENTIRELY in Postgres — the same treatment AnalyticsService
   * already gives its fee stats, and for the same reason. This used to load
   * EVERY non-DRAFT invoice the school has ever issued, each with its POSTED
   * payments, into Node and add them up in a JS loop. Nothing bounded it: not a
   * date window, not a cap, and financial records are never deleted, so the cost
   * grew with the school's whole lifetime on a page finance staff open daily.
   * Measured at 5,401 invoices / 4,502 payments it took 308ms against 1.3ms for
   * the SQL — the time was Prisma hydrating ten thousand objects, not the query
   * — which puts a ten-year-old school of the same size around three seconds.
   *
   * The money SUMs are cast ::float8, NOT ::int/::bigint: a lifetime kobo total
   * overflows int4, and Prisma maps int8 to a JS BigInt that the JSON layer
   * cannot serialize. float8 is exact for integers to 2^53 — identical
   * semantics to the JS reduce it replaces.
   *
   * `today` is still computed in JS and passed in, deliberately: CURRENT_DATE
   * would read the DB session's timezone and silently move every bucket
   * boundary by a day. Same expression as before, so the buckets do not shift.
   */
  /**
   * What each part of the school brought in, separated.
   *
   * Hostel rent, transport fares, library fines and tuition all land on the
   * same line-item table so a family gets ONE bill — which left "what did
   * boarding bring in this term?" with no answer. Each line now carries the
   * source the raising module stamped on it.
   *
   * PER CURRENCY, and never summed across. Invoices carry their own currency
   * per row (this platform bills USD through Stripe beside a school's local
   * rail), so a single figure would be kobo added to cents — the mistake this
   * codebase has now recorded in eight places.
   *
   * BILLED is exact: it is the line items themselves. COLLECTED is not, and the
   * shape says so. A payment settles an INVOICE, not a line, so on an invoice
   * mixing tuition and hostel rent a part payment does not say which part it
   * paid. Each posted payment is apportioned across its invoice's lines pro
   * rata by amount, the ordinary convention for an unallocated receipt, and
   * exact wherever an invoice carries one department.
   *
   * // GOTCHA on the SHAPE, and it took measuring to get right. The first
   * version aggregated line items by (invoice, source) and then re-aggregated
   * to per-invoice — 180,000 intermediate rows to return four. Measured as
   * `major_user` with RLS in force on ten years of a school (60,015 invoices,
   * 72,271 lines, 45,141 payments): **1,328 ms -> 687 ms** by grouping the
   * final result directly by (currency, source) and joining per-invoice scalars
   * instead. A WINDOW-FUNCTION variant looked cleaner and measured WORSE
   * (2,522 ms), and a `scoped` CTE referenced three times materialised and was
   * worse again — both rejected on the numbers, not on taste.
   * `MIN(src) <> MAX(src)` replaces `COUNT(DISTINCT src)` for the mixed test.
   *
   * // WHERE THE CEILING IS, stated rather than implied. This is
   * O(THE SCHOOL'S LIFETIME): every line the school has ever raised is
   * aggregated, because the collected figure needs each invoice's own total to
   * apportion against. An ordinary school reads in tens of milliseconds. At the
   * fixture above — ten years, 60,015 invoices — it is **1,197 ms all-time and
   * 826 ms for one session**, and it will keep growing with the school's age.
   *
   * // THE `stranded` ARM IS 520 MS OF THAT (725 ms without it), and it stays,
   * because the alternative is a finance report quietly worth less than the
   * bank. Two cheaper shapes were built and measured and both were WORSE — an
   * anti-join with a correlated EXISTS over the CTE came out at 2,394 ms — so
   * the cost is the price of the correctness, not of a clumsy expression.
   *
   * // Two covering indexes were built and measured — 808 ms and 418 ms, about
   * a tenth — and NOT added: `payment` INCLUDE was never chosen at all, and an
   * index buying a tenth on the two hottest tables in the product is write
   * amplification. The same conclusion the invoice-list index reached.
   *
   * // GOTCHA: money the apportionment CANNOT REACH is still money received.
   * Two ways an invoice carries a posted payment with no denominator to share
   * it out by: it has NO line items at all, so there is nothing to join to; or
   * its lines sum to ZERO because a waiver cancelled them out, and
   * `NULLIF(inv_total, 0)` makes the share NULL. Both used to drop the payment
   * on the floor — seeded live, ₦5,000 posted against a lineless invoice and
   * the collected figure did not move. A finance report quietly worth less than
   * the bank is the confident-false-statement shape this codebase keeps
   * meeting, so the `stranded` arm surfaces it as UNATTRIBUTED: a number
   * somebody can go and look into rather than one that is simply absent.
   *
   * // GOTCHA: mixing is COMMON. The hostel and transport runs APPEND to a
   * family's existing DRAFT invoice when there is one — right, since the point
   * is one bill per family — so measured on real data 19 invoices carried more
   * than one department against 25 that did not. `mixedCollectedMinor` is
   * therefore a material share, not a footnote, and is reported so a convention
   * is never read as a measurement.
   */
  async revenueBySource(p: Principal, range?: { from?: string; to?: string }): Promise<FeeSourceReportDto[]> {
    if (!this.isBillingWide(p)) return [];
    const window = dateWindow(range?.from, range?.to);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const rows = (await tx.$queryRaw`
        WITH inv AS (
          SELECT li."invoiceId",
                 SUM(li."amountMinor"::numeric * li.quantity) AS inv_total,
                 MIN(COALESCE(li."source", 'UNATTRIBUTED')) AS min_src,
                 MAX(COALESCE(li."source", 'UNATTRIBUTED')) AS max_src
          FROM "invoice_line_item" li
          GROUP BY 1
        ),
        paid AS (
          -- What each invoice has been PAID: its allocations (stage 5), signed.
          SELECT x."invoiceId", x.paid::numeric AS paid_total FROM (${netPaidByInvoiceSql()}) x
        ),
        apportioned AS (
          SELECT i.currency,
                 COALESCE(li."source", 'UNATTRIBUTED') AS source,
                 SUM(li."amountMinor"::numeric * li.quantity) AS billed,
                 SUM(li."amountMinor"::numeric * li.quantity * COALESCE(pd.paid_total, 0) / NULLIF(inv.inv_total, 0)) AS collected,
                 SUM(CASE WHEN inv.min_src <> inv.max_src
                          THEN li."amountMinor"::numeric * li.quantity * COALESCE(pd.paid_total, 0) / NULLIF(inv.inv_total, 0)
                          ELSE 0 END) AS mixed_collected,
                 COUNT(*)::bigint AS line_count
          FROM "invoice_line_item" li
          JOIN "invoice" i ON i.id = li."invoiceId" AND i.status <> 'CANCELLED'
          JOIN inv ON inv."invoiceId" = li."invoiceId"
          LEFT JOIN paid pd ON pd."invoiceId" = li."invoiceId"
          WHERE TRUE
            ${window.from ? Prisma.sql`AND i."createdAt" >= ${window.from}` : Prisma.empty}
            ${window.to ? Prisma.sql`AND i."createdAt" <= ${window.to}` : Prisma.empty}
          GROUP BY 1, 2
        ),
        -- Money the apportionment cannot reach; see the note above this method.
        stranded AS (
          SELECT i.currency,
                 'UNATTRIBUTED' AS source,
                 0::numeric AS billed,
                 SUM(pd.paid_total) AS collected,
                 0::numeric AS mixed_collected,
                 0::bigint AS line_count
          FROM paid pd
          JOIN "invoice" i ON i.id = pd."invoiceId"
          LEFT JOIN inv ON inv."invoiceId" = pd."invoiceId"
          WHERE i.status <> 'CANCELLED'
            AND COALESCE(inv.inv_total, 0) = 0
            ${window.from ? Prisma.sql`AND i."createdAt" >= ${window.from}` : Prisma.empty}
            ${window.to ? Prisma.sql`AND i."createdAt" <= ${window.to}` : Prisma.empty}
          GROUP BY 1, 2
        )
        SELECT currency,
               source,
               SUM(billed)::float8 AS billed,
               SUM(collected)::float8 AS collected,
               SUM(mixed_collected)::float8 AS mixed_collected,
               SUM(line_count)::int AS line_count
        FROM (SELECT * FROM apportioned UNION ALL SELECT * FROM stranded) x
        GROUP BY 1, 2
        ORDER BY 1, 3 DESC
      `) as Array<{
        currency: string;
        source: string;
        billed: number;
        collected: number | null;
        mixed_collected: number | null;
        line_count: number;
      }>;

      const byCurrency = new Map<string, FeeSourceReportDto>();
      for (const r of rows) {
        const entry =
          byCurrency.get(r.currency) ??
          ({
            currency: r.currency,
            sources: [],
            billedMinor: 0,
            collectedMinor: 0,
            outstandingMinor: 0,
            mixedCollectedMinor: 0,
          } satisfies FeeSourceReportDto);
        const billed = Math.round(r.billed);
        const collected = Math.round(r.collected ?? 0);
        entry.sources.push({
          source: r.source,
          label: FEE_SOURCE_LABELS[r.source as FeeSource] ?? "Not attributed",
          billedMinor: billed,
          collectedMinor: collected,
          // Never negative: a source over-collected through apportionment on a
          // mixed invoice would otherwise read as a debt owed TO the family.
          outstandingMinor: Math.max(0, billed - collected),
          lineCount: r.line_count,
        });
        entry.billedMinor += billed;
        entry.collectedMinor += collected;
        entry.outstandingMinor += Math.max(0, billed - collected);
        entry.mixedCollectedMinor += Math.round(r.mixed_collected ?? 0);
        byCurrency.set(r.currency, entry);
      }
      return [...byCurrency.values()];
    });
  }

  async financeReport(p: Principal) {
    if (!this.isBillingWide(p)) return { scope: "none" as const };
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // Aging buckets are measured from the SCHOOL's today. The ladder is coarse
      // (0/30/60 days), so a UTC day boundary only ever moved an invoice one
      // bucket — but it moved it on the school's clock, not the server's, and a
      // finance report that disagrees with the calendar on the wall is one
      // nobody trusts twice.
      const today = await this.region.todayInTx(tx, p.schoolId);
      // Each bucket is (count, outstanding) over invoices with a POSITIVE
      // balance, split by how far past `today` the due date is — the same
      // days <= 0 / <= 30 / <= 60 / else ladder this replaces. Written out in
      // full rather than generated: a helper emitting two columns can only
      // alias one of them, and a mislabelled money column is silent.
      // GROUPED BY CURRENCY, in the same one pass.
      //
      // An invoice carries its own currency and a payment inherits its
      // invoice's, so the ungrouped `SUM("totalMinor")` this replaces added
      // kobo to cents and the page put one symbol in front of the result. The
      // group console had already worked this out for its cross-campus totals
      // ("a payment carries no currency of its own — it inherits its INVOICE's
      // ... precisely the assumption that made the old totals wrong") and the
      // school's own receivables report, which is the screen an accountant
      // actually reconciles against, was left as it was.
      //
      // It costs nothing: same scan, one small grouping, one round trip — and
      // a school billing in one currency gets exactly one row back.
      //
      // THE `net` CTE IS UNCORRELATED, AND THAT IS WORTH 1.8 SECONDS.
      //
      // It used to end `AND p."invoiceId" IN (SELECT id FROM billable)`, which
      // made the planner nested-loop `payment_invoiceId_idx` once PER INVOICE.
      // Measured as `major_user` with the tenant GUC set (never as `postgres`,
      // which bypasses RLS and plans differently), on ten years of a real
      // secondary school — 185,413 invoices, 156,537 payments:
      //
      //   IN-subquery    2,394 ms   185,413 index lookups, spilling to disk
      //   uncorrelated     571 ms   one hash aggregate over the school's payments
      //
      // This report is billing-wide by definition — a parent gets `scope: "none"`
      // — so there is no narrow case to preserve, unlike `invoiceSummary`, which
      // branches on scope for exactly that reason. RLS already confines
      // `payment` to this school; the subquery was never doing the scoping.
      const rows = (await tx.$queryRaw`
        WITH billable AS (
          SELECT id, currency, "totalMinor", "dueDate" FROM "invoice"
          WHERE status IN ('ISSUED', 'PARTIALLY_PAID', 'PAID')
        ),
        net AS (${netPaidByInvoiceSql()}),
        bal AS (
          SELECT b.currency,
                 b."totalMinor",
                 COALESCE(n.paid, 0) AS paid,
                 b."totalMinor" - COALESCE(n.paid, 0) AS balance,
                 (${today}::date - b."dueDate") AS days
            FROM billable b LEFT JOIN net n ON n."invoiceId" = b.id
        )
        SELECT
          currency,
          COALESCE(SUM("totalMinor"), 0)::float8 AS "invoicedMinor",
          COALESCE(SUM(paid), 0)::float8         AS "collectedMinor",
          count(*) FILTER (WHERE balance > 0 AND days <= 0)::int AS "currentCount",
          COALESCE(SUM(balance) FILTER (WHERE balance > 0 AND days <= 0), 0)::float8 AS "currentMinor",
          count(*) FILTER (WHERE balance > 0 AND days > 0 AND days <= 30)::int AS "d1_30Count",
          COALESCE(SUM(balance) FILTER (WHERE balance > 0 AND days > 0 AND days <= 30), 0)::float8 AS "d1_30Minor",
          count(*) FILTER (WHERE balance > 0 AND days > 30 AND days <= 60)::int AS "d31_60Count",
          COALESCE(SUM(balance) FILTER (WHERE balance > 0 AND days > 30 AND days <= 60), 0)::float8 AS "d31_60Minor",
          count(*) FILTER (WHERE balance > 0 AND days > 60)::int AS "d60plusCount",
          COALESCE(SUM(balance) FILTER (WHERE balance > 0 AND days > 60), 0)::float8 AS "d60plusMinor"
        FROM bal GROUP BY currency`) as Array<Record<string, number | string>>;
      // Pending approvals carry the currency of the invoice they sit on — the
      // maker-checker threshold is judged in the school's own money, so a
      // figure labelled with the wrong currency here misstates the control.
      const pending = (await tx.$queryRaw`
        SELECT i.currency, count(*)::int AS count, COALESCE(SUM(p."amountMinor"), 0)::float8 AS "amountMinor"
          FROM "payment" p JOIN "invoice" i ON i.id = p."invoiceId"
         WHERE p.status = 'PENDING_APPROVAL' GROUP BY i.currency`) as Array<{ currency: string; count: number; amountMinor: number }>;

      const schoolCurrency = (await tx.school.findFirst({ where: { id: p.schoolId }, select: { currency: true } }))?.currency
        ?? PLATFORM_HOME_CURRENCY;
      const byCurrency: FeeCurrencyReportDto[] = rows.map((raw) => {
        const n = (k: string) => Number(raw[k] ?? 0);
        const invoiced = n("invoicedMinor");
        const collected = n("collectedMinor");
        return {
          currency: String(raw.currency ?? schoolCurrency),
          totals: { invoicedMinor: invoiced, collectedMinor: collected, outstandingMinor: invoiced - collected },
          aging: {
            current: { count: n("currentCount"), amountMinor: n("currentMinor") },
            d1_30: { count: n("d1_30Count"), amountMinor: n("d1_30Minor") },
            d31_60: { count: n("d31_60Count"), amountMinor: n("d31_60Minor") },
            d60plus: { count: n("d60plusCount"), amountMinor: n("d60plusMinor") },
          },
        };
      });
      // The school's own currency FIRST and always present, even at zero: the
      // headline block is what the page reads, and a school that happens to
      // have raised only dollar invoices this term must not have a USD figure
      // promoted into the position its staff read as "our money".
      const empty: FeeCurrencyReportDto = {
        currency: schoolCurrency,
        totals: { invoicedMinor: 0, collectedMinor: 0, outstandingMinor: 0 },
        aging: {
          current: { count: 0, amountMinor: 0 },
          d1_30: { count: 0, amountMinor: 0 },
          d31_60: { count: 0, amountMinor: 0 },
          d60plus: { count: 0, amountMinor: 0 },
        },
      };
      const home = byCurrency.find((b) => b.currency === schoolCurrency) ?? empty;
      const ordered = [home, ...byCurrency.filter((b) => b.currency !== schoolCurrency).sort((a, b) => a.currency.localeCompare(b.currency))];
      return {
        scope: "school" as const,
        currency: schoolCurrency,
        totals: home.totals,
        aging: home.aging,
        byCurrency: ordered,
        pendingApprovals: {
          count: pending.find((x) => x.currency === schoolCurrency)?.count ?? 0,
          amountMinor: Number(pending.find((x) => x.currency === schoolCurrency)?.amountMinor ?? 0),
          byCurrency: pending
            .map((x) => ({ currency: x.currency, count: Number(x.count), amountMinor: Number(x.amountMinor) }))
            .sort((a, b) => (a.currency === schoolCurrency ? -1 : b.currency === schoolCurrency ? 1 : a.currency.localeCompare(b.currency))),
        },
      };
    });
  }

  /**
   * Invoices, filtered and PAGED.
   *
   * This was a flat `take: 200` with no way to reach past it, and the page passed no
   * filters at all — so an accountant saw the 200 most recent invoices and older ones
   * were simply unreachable from the fees page. A term's billing for a few hundred
   * students exceeds that in one issue run.
   *
   * `q` matches the reference, which is how staff actually look an invoice up: a
   * parent quotes "INV-2041" off their copy, not a student id.
   *
   * Paging is by CURSOR on (createdAt, id) rather than an offset. Offsets shift when
   * a new invoice is issued mid-browse, which silently skips or repeats rows on the
   * next page — for a financial list that is not cosmetic.
   */
  async listInvoices(
    p: Principal,
    opts?: { studentId?: string; status?: InvoiceStatusValue; q?: string; cursor?: string; limit?: number },
  ): Promise<{ items: unknown[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(opts?.limit ?? INVOICE_PAGE_SIZE, 1), INVOICE_PAGE_MAX);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const where: Record<string, unknown> = {};
      if (opts?.status) where.status = opts.status;
      if (this.isBillingWide(p)) {
        if (opts?.studentId) where.studentId = opts.studentId;
      } else {
        const ids = await this.visibleStudentIds(tx, p);
        if (ids.length === 0) return { items: [], nextCursor: null };
        // A FILTER THIS CALLER CANNOT SATISFY IS REFUSED, not widened.
        //
        // This used to DROP the requested id and answer with the caller's whole
        // visible set, so a parent filtering for another family's child was
        // handed their OWN children's invoices as the answer. Nothing leaked —
        // every row was already theirs — but the list did not answer the
        // question it was asked, and looked exactly as though it had.
        //
        // NOT an empty page either, and the test that pinned the old behaviour
        // is right about why: "no invoices" hides the refusal and reads as a
        // fact about that child. 404 is what every per-student route already
        // answers for a pupil outside your scope, so this agrees with them and
        // discloses nothing a random id would not.
        if (opts?.studentId && !ids.includes(opts.studentId)) {
          throw new NotFoundException("Invoice not found");
        }
        where.studentId = opts?.studentId ?? { in: ids };
        // A DRAFT IS NOT A BILL YET, so a family must not be shown one.
        //
        // There was no default status filter, so every status came back to
        // whoever asked. Finance staff need that — a draft is one they are
        // writing. A parent seeing it is being shown a charge the school has
        // not issued: the amount can still change, lines can be added, and it
        // may never be sent. Proven against the running system — a freshly
        // created DRAFT appeared in the parent's own invoice list.
        //
        // CANCELLED stays visible on purpose. A withdrawn charge is part of the
        // family's history and hiding it invites "what happened to that bill?";
        // what it must not be is PAYABLE, which is guarded at pay/init.
        // Applied UNCONDITIONALLY, not only when no status was asked for:
        // `?status=DRAFT` would otherwise hand back exactly what this hides.
        where.status = opts?.status && opts.status !== "DRAFT" ? opts.status : { not: "DRAFT" };
      }

      const q = opts?.q?.trim();
      // Fetch one extra to learn whether another page exists without a second query.
      const rows = q
        ? await this.searchInvoicePage(tx, q, where, limit + 1, opts?.cursor)
        : ((await tx.invoice.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(opts?.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
          })) as Array<{ id: string }>);

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const items = await this.identifyInvoices(tx, page as unknown as InvoiceRowForList[]);
      return { items, nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null };
    });
  }

  /**
   * One page of bills matching a typed search: the bill's number (its START or
   * its END), the PUPIL's name (every word typed starts a word of the name) or
   * their admission number — how staff look one up when a parent calls.
   *
   * Every branch is a range on a `text_pattern_ops` index (`~>=~`/`~<~` are
   * leakproof, so usable under RLS — ILIKE is not, and scanned every bill and
   * every person at ten years: 499 ms / 114 ms). The matches stay IN SQL and
   * the page is picked there, scope, status and cursor included — as a UNION
   * of the match sets, each driven by its own index (an `OR` across two
   * subqueries could use neither and scanned the bills: 497 ms; a join from the
   * matched people let the planner misjudge them and scan every bill twice:
   * 723 ms — hence the LATERAL probe per person). Handing the
   * matched ids back to Prisma sent `id IN ($1…$1350)`, one bind parameter per
   * id and a new statement shape each time, re-planned on every call
   * (108–132 ms). Only the page's ids cross the wire.
   *
   * `scope` is the same `where` the unsearched list uses — status and the
   * visible-set studentId rule — so a search never widens what a family sees.
   */
  private async searchInvoicePage(
    tx: TenantTx,
    q: string,
    scope: Record<string, unknown>,
    take: number,
    cursor?: string,
  ): Promise<Array<{ id: string }>> {
    const range = (v: string) => ({ lo: v, hi: v.slice(0, -1) + String.fromCharCode(v.charCodeAt(v.length - 1) + 1) });
    const upper = range(q.toUpperCase());
    // …and the END of a bill number ("000123", "FO-LATE"), on the reversed
    // column the trigger keeps (migration 20270624000001).
    const tail = range([...q.toUpperCase()].reverse().join(""));
    const asTyped = range(q);
    const words = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 4).map(range);
    const byName = words.map((w) => Prisma.sql`SELECT "userId" FROM user_name_token WHERE token ~>=~ ${w.lo} AND token ~<~ ${w.hi}`);
    const people = Prisma.sql`
      ${byName.length ? Prisma.sql`(${Prisma.join(byName, " INTERSECT ")})` : Prisma.sql`SELECT NULL::uuid AS "userId" WHERE false`}
      UNION SELECT sp."studentId" FROM student_profile sp
       WHERE sp."admissionNumber" IS NOT NULL
         AND ((sp."admissionNumber" ~>=~ ${asTyped.lo} AND sp."admissionNumber" ~<~ ${asTyped.hi})
           OR (sp."admissionNumber" ~>=~ ${upper.lo} AND sp."admissionNumber" ~<~ ${upper.hi}))`;
    const numbers = Prisma.sql`
      SELECT id FROM invoice WHERE reference ~>=~ ${upper.lo} AND reference ~<~ ${upper.hi}
      UNION SELECT id FROM invoice WHERE "referenceReversed" ~>=~ ${tail.lo} AND "referenceReversed" ~<~ ${tail.hi}`;

    // Too broad to be a lookup: say so, rather than page through half the school.
    const [{ people: nPeople, numbers: nNumbers }] = await tx.$queryRaw<Array<{ people: number; numbers: number }>>`
      SELECT (SELECT count(*)::int FROM (SELECT 1 FROM (${people}) AS x LIMIT ${INVOICE_SEARCH_PUPIL_CAP + 1}) AS a) AS people,
             (SELECT count(*)::int FROM (SELECT 1 FROM (${numbers}) AS y LIMIT ${INVOICE_SEARCH_BILL_CAP + 1}) AS b) AS numbers`;
    if (nPeople > INVOICE_SEARCH_PUPIL_CAP) {
      throw new BadRequestException(`More than ${INVOICE_SEARCH_PUPIL_CAP} people match "${q}" — type more of the name, or the admission number.`);
    }
    if (nNumbers > INVOICE_SEARCH_BILL_CAP) {
      throw new BadRequestException(`More than ${INVOICE_SEARCH_BILL_CAP.toLocaleString()} bill numbers start or end with "${q}" — type more of the number.`);
    }
    if (nPeople === 0 && nNumbers === 0) return [];

    // The scope, as SQL: the same three rules the unsearched list applies.
    const filters: Prisma.Sql[] = [];
    const status = scope.status as string | { not: string } | undefined;
    if (typeof status === "string") filters.push(Prisma.sql`i.status::text = ${status}`);
    else if (status?.not) filters.push(Prisma.sql`i.status::text <> ${status.not}`);
    const student = scope.studentId as string | { in: string[] } | undefined;
    if (typeof student === "string") filters.push(Prisma.sql`i."studentId" = ${student}::uuid`);
    else if (student?.in) filters.push(Prisma.sql`i."studentId" = ANY(${student.in}::uuid[])`);
    if (cursor) {
      filters.push(Prisma.sql`(i."createdAt", i.id) < (SELECT c."createdAt", c.id FROM invoice c WHERE c.id = ${cursor}::uuid)`);
    }
    const page = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT i.id FROM (
        SELECT id, "createdAt", "studentId", status FROM invoice WHERE reference ~>=~ ${upper.lo} AND reference ~<~ ${upper.hi}
        UNION SELECT id, "createdAt", "studentId", status FROM invoice WHERE "referenceReversed" ~>=~ ${tail.lo} AND "referenceReversed" ~<~ ${tail.hi}
        -- A pupil's bills, one indexed probe per matched person: a plain join let
        -- the planner misjudge how many people matched and scan every bill.
        UNION SELECT pb.id, pb."createdAt", pb."studentId", pb.status
          FROM (${people}) AS x("userId")
          -- OFFSET 0 keeps the planner from flattening this back into that join;
          -- unlike a LIMIT it drops nothing.
          CROSS JOIN LATERAL (SELECT id, "createdAt", "studentId", status FROM invoice WHERE "studentId" = x."userId" OFFSET 0) AS pb
      ) AS i
       ${filters.length ? Prisma.sql`WHERE ${Prisma.join(filters, " AND ")}` : Prisma.empty}
       ORDER BY i."createdAt" DESC, i.id DESC
       LIMIT ${take}`;
    if (page.length === 0) return [];
    const order = new Map(page.map((r, n) => [r.id, n]));
    const rows = (await tx.invoice.findMany({ where: { id: { in: page.map((r) => r.id) } } })) as Array<{ id: string }>;
    return rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  }

  /**
   * WHOSE bill each one is and what it is for (finance 8d follow-up): the pupil,
   * their admission number and current class, the purpose, and what is paid and
   * left. A page of bills in a fixed handful of batched reads — never per row.
   */
  private async identifyInvoices(tx: TenantTx, rows: InvoiceRowForList[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const students = [...new Set(rows.map((r) => r.studentId))];
    const scheduleIds = [...new Set(rows.map((r) => r.scheduleId).filter((x): x is string => Boolean(x)))];
    const [users, profiles, classes, schedules, lines, paid] = await Promise.all([
      tx.user.findMany({ where: { id: { in: students } }, select: { id: true, name: true } }),
      tx.studentProfile.findMany({ where: { studentId: { in: students } }, select: { studentId: true, admissionNumber: true } }),
      // The current class — ACTIVE enrolment, the first by name: the same rule
      // the finance reports use.
      tx.$queryRaw<Array<{ studentId: string; name: string }>>`
        SELECT DISTINCT ON (e."studentId") e."studentId", c.name FROM enrollment e JOIN class c ON c.id = e."classId"
         WHERE e."studentId" = ANY(${students}::uuid[]) AND e.status = 'ACTIVE' ORDER BY e."studentId", c.name, c.id`,
      scheduleIds.length ? tx.feeSchedule.findMany({ where: { id: { in: scheduleIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
      tx.invoiceLineItem.findMany({ where: { invoiceId: { in: ids }, amountMinor: { gt: 0 } }, select: { invoiceId: true, description: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
      netPaidByInvoice(tx, { invoiceId: { in: ids } }),
    ]);
    const nameOf = new Map(users.map((u) => [u.id, u.name]));
    const admOf = new Map(profiles.map((x) => [x.studentId, x.admissionNumber]));
    const classOf = new Map(classes.map((x) => [x.studentId, x.name]));
    const scheduleOf = new Map(schedules.map((x) => [x.id, x.name]));
    const linesOf = new Map<string, string[]>();
    for (const l of lines) linesOf.set(l.invoiceId, [...(linesOf.get(l.invoiceId) ?? []), l.description]);
    return rows.map((r) => {
      const ls = linesOf.get(r.id) ?? [];
      const purpose = (r.scheduleId && scheduleOf.get(r.scheduleId)) || (ls.length === 0 ? "—" : ls.length === 1 ? ls[0] : `${ls[0]} + ${ls.length - 1} more`);
      const paidMinor = paid.get(r.id) ?? 0;
      return {
        ...r,
        studentName: nameOf.get(r.studentId) ?? null,
        admissionNumber: admOf.get(r.studentId) ?? null,
        className: classOf.get(r.studentId) ?? null,
        purpose,
        paidMinor,
        balanceMinor: r.status === "CANCELLED" || r.status === "DRAFT" ? 0 : Math.max(0, r.totalMinor - paidMinor),
      };
    });
  }

  /**
   * The three numbers a fees page is opened for: outstanding, collected, overdue.
   *
   * Computed as ONE aggregate in Postgres over the caller's visible set, never by
   * summing the rows the page happens to be showing — with paging in place those are
   * one page of many, and a total derived from a page is simply wrong.
   *
   * Money is cast to ::float8 deliberately, matching the analytics aggregate: a
   * school's lifetime kobo total overflows int4, and int8 comes back as BigInt which
   * the JSON layer cannot serialize. float8 is exact well past any real total.
   */
  async invoiceSummary(p: Principal): Promise<InvoiceSummaryDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const school = await tx.school.findFirst({ where: { id: p.schoolId }, select: SCHOOL_REGION_SELECT });
      const schoolCurrency = school?.currency ?? PLATFORM_HOME_CURRENCY;
      // "Overdue" is from the day AFTER the due day, by the SCHOOL's calendar —
      // the rule the family's per-child summary uses. A due date is a @db.Date
      // (midnight UTC), so comparing it with now() made every bill due TODAY
      // overdue from the first minute of the day, and the parent's fees page
      // then said "1 overdue" above a card saying nothing was late.
      const today = schoolDateString(resolveRegion(school ?? {}).timezone);
      const none: InvoiceSummaryDto = {
        outstandingMinor: 0,
        collectedMinor: 0,
        overdueCount: 0,
        currency: schoolCurrency,
        byCurrency: [{ currency: schoolCurrency, outstandingMinor: 0, collectedMinor: 0, overdueCount: 0 }],
      };
      // Scope first: a parent's summary must cover only their children.
      let studentFilter = Prisma.sql``;
      const wide = this.isBillingWide(p);
      if (!wide) {
        const ids = await this.visibleStudentIds(tx, p);
        if (ids.length === 0) return none;
        // = ANY(ARRAY[...]) rather than IN (...): with Prisma.join, `IN (a,b,c)::uuid[]`
        // applies the cast to the LAST element only and Postgres rejects it
        // (42883, uuid = uuid[]). Only the parent-scoped path builds this clause, so
        // the staff path would have kept working while every parent got a 500.
        studentFilter = Prisma.sql`AND i."studentId" = ANY(ARRAY[${Prisma.join(ids)}]::uuid[])`;
      }

      // THE PAYMENT AGGREGATE IS CHOSEN BY SCOPE, and the difference is 2.3
      // SECONDS on every load of /fees and /admin.
      //
      // `IN (SELECT id FROM billable)` made the planner nested-loop the payment
      // index once PER INVOICE. Measured as `major_user` with the tenant GUC set
      // (never as `postgres`), on ten years of a real secondary school —
      // 185,413 invoices, 156,537 payments:
      //
      //   whole school, IN-subquery  2,280 ms   185,413 index lookups, 712k buffers, spilling to disk
      //   whole school, uncorrelated   542 ms   one hash aggregate over the school's payments
      //   one family,   IN-subquery      5 ms   the loop is over a handful of invoices
      //   one family,   uncorrelated   228 ms   aggregating the WHOLE school to answer about one child
      //
      // Neither form wins both, so the scope the method already knows picks
      // one. RLS confines `payment` to this school either way; the subquery was
      // never doing the scoping, only the planner's arm-twisting.
      //
      // // GOTCHA: covering indexes were built and measured alongside
      // (`payment (invoiceId) INCLUDE (amountMinor, kind) WHERE status='POSTED'`
      // and an invoice equivalent) and the planner NEVER chose the invoice one;
      // the pair moved 542 ms to 448 ms, inside the noise. An index nothing
      // selects is storage and write amplification on the two hottest tables in
      // the product — the same conclusion as the three trigram indexes dropped
      // in 20261228000000. Neither is added.
      const paidScope = wide ? undefined : Prisma.sql`a."invoiceId" IN (SELECT id FROM billable)`;
      // GROUPED BY CURRENCY — one extra column on the same scan.
      const rows = (await tx.$queryRaw`
        WITH billable AS (
          SELECT i.id, i.currency, i."totalMinor", i."dueDate", i.status
          FROM invoice i
          WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID', 'PAID')
          ${studentFilter}
        ), paid AS (
          SELECT x."invoiceId", x.paid AS amt FROM (${netPaidByInvoiceSql(paidScope)}) x
        )
        SELECT
          b.currency,
          COALESCE(SUM(b."totalMinor" - COALESCE(pd.amt, 0)), 0)::float8 AS "outstandingMinor",
          COALESCE(SUM(COALESCE(pd.amt, 0)), 0)::float8                  AS "collectedMinor",
          COUNT(*) FILTER (
            WHERE b."dueDate" IS NOT NULL
              AND b."dueDate" < ${today}::date
              AND b."totalMinor" - COALESCE(pd.amt, 0) > 0
          )::int AS "overdueCount"
        FROM billable b
        LEFT JOIN paid pd ON pd."invoiceId" = b.id
        GROUP BY b.currency
      `) as Array<{ currency: string; outstandingMinor: number; collectedMinor: number; overdueCount: number }>;

      const byCurrency = rows.map((r) => ({
        currency: r.currency || schoolCurrency,
        outstandingMinor: Math.round(Number(r.outstandingMinor)),
        collectedMinor: Math.round(Number(r.collectedMinor)),
        overdueCount: Number(r.overdueCount),
      }));
      // The school's own currency is the headline and is always present, even at
      // zero — the tiles on /admin and /fees read it as "our money", and
      // promoting a USD figure into that slot because it happened to be the only
      // one this term would be the same wrong answer in a new place.
      const home = byCurrency.find((b) => b.currency === schoolCurrency) ?? none.byCurrency[0];
      return {
        ...home,
        currency: schoolCurrency,
        byCurrency: [home, ...byCurrency.filter((b) => b.currency !== schoolCurrency).sort((a, b) => a.currency.localeCompare(b.currency))],
      };
    });
  }

  async getInvoice(p: Principal, id: string) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const inv = await this.loadInvoice(tx, id);
      if (!inv) throw new NotFoundException("Invoice not found");
      await this.assertCanAccessStudent(tx, p, inv.studentId);
      // A pending cancellation names who asked and why — office business, so
      // only the finance read scope sees it; a family sees the bill as it is.
      const pendingCancellation = this.isBillingWide(p) ? await pendingCancellationOf(tx, id) : null;
      // Overdue by the SCHOOL's calendar day, as the summary and the family cards
      // count it — it was the UTC day, so a Toronto bill due today turned overdue
      // at 7 pm local, and a Lagos one due yesterday was not overdue till 1 am.
      const today = await this.schoolDayInTx(tx, p.schoolId);
      const withBalance = this.withBalance(inv, today);
      // Decided refunds not yet sent (stage 7a) — by the invoice index, a few rows.
      const refundsInProgress = await tx.refundRequest.findMany({
        where: { invoiceId: id, status: { in: ["APPROVED", "PROCESSING", "FAILED"] } },
        orderBy: { createdAt: "asc" },
        select: { number: true, amountMinor: true, status: true },
      });
      // Which REFUND rows reverse a lost chargeback (stage 7b) — by the unique
      // reversal index, only for this bill's refunds.
      const refundIds = withBalance.payments.filter((x) => x.kind === "REFUND").map((x) => x.id);
      const chargebacks = refundIds.length
        ? new Set(
            (await tx.paymentDispute.findMany({ where: { reversalPaymentId: { in: refundIds } }, select: { reversalPaymentId: true } })).map((d) => d.reversalPaymentId),
          )
        : new Set<string | null>();
      const facts = (await billFacts(tx, [withBalance.id])).get(withBalance.id);
      return {
        ...withBalance,
        pupil: { name: facts?.pupilName ?? "", className: facts?.className ?? null, admissionNumber: facts?.admissionNumber ?? null },
        purpose: facts?.purpose ?? "School fees",
        payments: withBalance.payments.map(({ receipts, ...pay }) => ({ ...pay, receiptNumber: receipts[0]?.number ?? null, chargeback: chargebacks.has(pay.id) })),
        pendingCancellation,
        refundsInProgress,
      };
    });
  }

  // --- payments (maker-checker) ----------------------------------------------
  /** Record a payment or refund. Large payments and ALL refunds post as
   *  PENDING_APPROVAL and don't change the balance until a different staff
   *  member approves them. */
  async recordPayment(p: Principal, invoiceId: string, input: PaymentInput) {
    if (input.amountMinor <= 0) throw new BadRequestException("amountMinor must be > 0");
    const kind = input.kind ?? "PAYMENT";
    // A RECORD-ONLY holder (the cashier: `fee.payment.record` without
    // `fee.manage`) takes money; they do not give it back and they never post.
    // A refund is the finance office's act, and every payment they record waits
    // for a different person with `fee.approve` — whatever its size.
    const recordOnly =
      p.permissions.includes(FEES_PERMISSIONS.FEE_PAYMENT_RECORD) &&
      !p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE);
    if (recordOnly && kind === "REFUND") {
      throw new ForbiddenException("A cashier records payments received. Refunds are recorded by the finance office.");
    }
    // ONE DOOR FOR MONEY GOING BACK (stage 7a). A refund typed against an
    // INVOICE named no payment, held nothing while it waited, and was pushed to
    // whichever card charge looked big enough. It is now a refund REQUEST on
    // the payment it returns (RefundService) — reserved, decided by a second
    // fee approver, and written to the ledger only when the money has gone.
    if (kind === "REFUND") {
      throw new BadRequestException(
        "A refund is now requested on the payment it returns: open the invoice, choose the payment, and use Request a refund. " +
          "A second fee approver decides it, and it is recorded here when the money is sent.",
      );
    }

    const result = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      // Serialize concurrent recorders on THIS invoice by locking its row for
      // the rest of the transaction — the overpayment check below is a
      // read-then-insert, so two racing recorders could otherwise both pass it
      // and post more than the outstanding balance. (Mirrors the hostel
      // capacity lock; RLS still applies.)
      await tx.$executeRaw`SELECT id FROM "invoice" WHERE id = ${invoiceId}::uuid FOR UPDATE`;
      const inv = await tx.invoice.findFirst({ where: { id: invoiceId } });
      if (!inv) throw new NotFoundException("Invoice not found");

      // THE THRESHOLD IS CUMULATIVE. Judged per payment it is trivially evaded:
      // two of NGN 30,000 post immediately where one of NGN 60,000 waits for a
      // second pair of eyes. Confirmed live — same amount, same person, same
      // invoice, one route through the control and one straight past it, and
      // the invoice moved to PARTIALLY_PAID off the split.
      //
      // Read inside the FOR UPDATE above, so two concurrent recorders cannot
      // each see the other's total as absent and both slip under.
      const since = new Date(Date.now() - PAYMENT_APPROVAL_WINDOW_HOURS * 60 * 60 * 1000);
      const recent = (await tx.payment.aggregate({
        where: { invoiceId, status: "POSTED", createdAt: { gte: since } },
        _sum: { amountMinor: true },
      })) as { _sum: { amountMinor: number | null } };
      // THE THRESHOLD IS THE SCHOOL'S, IN THE SCHOOL'S OWN CURRENCY.
      //
      // It was a single naira constant applied to every school: 5,000,000 minor
      // units, which is ₦50,000 as intended and £50,000 in a British school —
      // a two-person rule that never fires, on a screen still saying large
      // payments need a second signature. There is no FX rate here and
      // inventing one to convert a control would be worse than the bug, so the
      // school states the figure and an unset one FAILS TIGHT.
      const school = await tx.school.findFirst({
        where: { id: p.schoolId },
        select: { paymentApprovalThresholdMinor: true, currency: true },
      });
      const thresholdMinor = effectivePaymentApprovalThresholdMinor({
        configuredMinor: school?.paymentApprovalThresholdMinor,
        currency: school?.currency,
      });
      const needsApproval =
        recordOnly ||
        paymentNeedsApproval({
          kind,
          amountMinor: input.amountMinor,
          recentPostedMinor: recent._sum.amountMinor ?? 0,
          thresholdMinor,
        });
      if (inv.status === "DRAFT") throw new BadRequestException("Issue the invoice before recording payment");
      if (inv.status === "CANCELLED") throw new BadRequestException("Invoice is cancelled");
      if (inv.status === "PAID" && kind === "PAYMENT") {
        throw new BadRequestException("Invoice is already paid");
      }

      // WHAT IS QUEUED COUNTS AGAINST THE BALANCE.
      //
      // This read POSTED payments only, and a payment awaiting a second
      // signature is not POSTED — so two payments each for the FULL outstanding
      // balance both passed, because neither could see the other. Both then
      // approved, and the invoice was paid twice.
      //
      // Not a race: sequential, deterministic, through the front door. Measured
      // on a GBP school (where an unset threshold correctly makes every payment
      // reviewable): a 15,000,000 invoice with 5,000,000 posted took two
      // payments of 10,000,000 each, both accepted, both approved, finishing at
      // 25,000,000 posted with a balance of MINUS 10,000,000 and a status of
      // PAID. The invoice DTO has reported `pendingApprovalMinor` all along —
      // the number was on the screen and simply not in the guard.
      const paid = await this.paidMinor(tx, invoiceId); // net of POSTED only
      const pending = await this.pendingMinor(tx, invoiceId);
      const committed = paid + pending;
      if (input.amountMinor > inv.totalMinor - committed) {
        const free = inv.totalMinor - committed;
        throw new BadRequestException(
          pending > 0
            ? `Payment exceeds the outstanding balance ${free}. ${pending} is already awaiting approval on this invoice.`
            : `Payment exceeds the outstanding balance ${free}`,
        );
      }
      // The same bank / teller reference already on another payment is, almost
      // always, the same money recorded twice (stage 6c).
      const duplicateOf = await assertReferenceNotUsed(tx, input.reference, input.confirmDuplicateReference);

      const payment = await tx.payment.create({
        data: {
          schoolId: p.schoolId,
          invoiceId,
          amountMinor: input.amountMinor,
          method: input.method,
          kind,
          status: needsApproval ? "PENDING_APPROVAL" : "POSTED",
          reference: normaliseReference(input.reference),
          note: input.note ?? null,
          paidAt: input.paidAt ? new Date(input.paidAt) : new Date(),
          recordedById: p.userId,
          // Keyed at the desk (stage 6c) — what the end-of-day report counts.
          manual: true,
        },
      });
      // Posted now: apply its money to the invoice, in this transaction (the
      // deferred trigger refuses the commit otherwise). A payment waiting for
      // approval moves nothing yet — it is allocated when it is approved.
      if (!needsApproval) await allocatePayment(tx, payment, p.userId);

      let invoice = inv;
      const netAfter = paid + input.amountMinor;
      if (!needsApproval) {
        invoice = await this.applyToInvoiceStatus(tx, inv, netAfter);
      }
      await this.log(tx, p, "fee.payment.record", "invoice", invoiceId, {
        kind,
        amountMinor: input.amountMinor,
        method: input.method,
        status: payment.status,
        ...(duplicateOf ? { duplicateReferenceConfirmed: { reference: duplicateOf.reference, earlierPaymentId: duplicateOf.paymentId } } : {}),
      });
      return { payment, invoice, posted: !needsApproval, balanceAfter: inv.totalMinor - netAfter };
    });

    // EVERY posted payment gets a receipt — partial payments included.
    if (result.posted) {
      await this.sendPaymentReceipt(
        p,
        result.invoice,
        { amountMinor: input.amountMinor, method: input.method, reference: input.reference, kind },
        result.balanceAfter,
      );
    } else if (kind === "PAYMENT") {
      // HELD for a second signature: the family is told it was RECEIVED and is
      // being confirmed — pending, never paid — so a parent who handed over
      // cash is not left wondering, and is not told the bill is settled when
      // the balance has not moved (stage 8e).
      await this.sendPaymentPending(p, result.invoice.studentId, input.amountMinor, result.invoice.currency, input.method, input.reference ?? null, [result.invoice.reference]);
    }
    return result.payment;
  }

  /** "We have received this and it is being confirmed" (PAYMENT_PENDING). */
  private async sendPaymentPending(
    p: Principal,
    studentId: string,
    amountMinor: number,
    currency: string,
    method: string,
    reference: string | null,
    bills: string[],
  ) {
    await this.notifyGuardians(
      p,
      studentId,
      {
        type: "PAYMENT_PENDING",
        ...this.familyMessage(
          await this.factsByRef(p, bills),
          "Payment received — being confirmed",
          `The school has recorded ${this.money(amountMinor, currency)} (${method.toLowerCase()}${reference ? `, ref ${reference}` : ""}) towards ${bills.join(", ")}. ` +
            "It is being confirmed by a second member of the finance office and will show on the balance once it is; you will get a receipt then.",
          { showDue: false },
        ),
        data: { studentId, amountMinor },
      },
      [studentId],
    );
  }

  // --- one payment across a pupil's invoices (stage 5b) ----------------------

  /** What a payment recorded at the desk for this pupil can go to: their open
   *  invoices per currency, oldest due first, with what each can still take,
   *  and their credit. The finance office only (the route is fee.manage /
   *  fee.payment.record); a leaver's unpaid bills are still here. */
  async openInvoicesFor(p: Principal, studentId: string): Promise<StudentOpenInvoicesDto> {
    if (!this.isBillingWide(p)) throw new NotFoundException("Student not found");
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const pupil = await tx.user.findFirst({ where: { id: studentId, ...EVER_ENROLLED_STUDENT }, select: { id: true, name: true } });
      if (!pupil) throw new NotFoundException("Student not found");
      const [open, credit, school] = await Promise.all([
        openInvoicesOf(tx, studentId),
        tx.studentCreditEntry.groupBy({ by: ["currency"], where: { studentId }, _sum: { deltaMinor: true } }),
        tx.school.findFirst({ where: { id: p.schoolId }, select: { currency: true } }),
      ]);
      const home = school?.currency ?? PLATFORM_HOME_CURRENCY;
      const creditBy = new Map<string, number>();
      // A NULL currency is the school's own (entries written before the column).
      for (const c of credit) creditBy.set(c.currency ?? home, (creditBy.get(c.currency ?? home) ?? 0) + (c._sum.deltaMinor ?? 0));
      const byCur = new Map<string, OpenInvoiceRow[]>();
      for (const i of open) byCur.set(i.currency, [...(byCur.get(i.currency) ?? []), i]);
      const currencies = [...new Set([...byCur.keys(), ...[...creditBy].filter(([, v]) => v !== 0).map(([c]) => c)])].sort((a, b) =>
        a === home ? -1 : b === home ? 1 : a.localeCompare(b),
      );
      return {
        studentId,
        studentName: pupil.name,
        currencies: currencies.map((currency) => ({
          currency,
          creditMinor: creditBy.get(currency) ?? 0,
          invoices: (byCur.get(currency) ?? []).map((i) => ({
            id: i.id,
            reference: i.reference,
            status: i.status,
            dueDate: i.dueDate,
            createdAt: i.createdAt,
            totalMinor: i.totalMinor,
            paidMinor: i.paidMinor,
            pendingMinor: i.pendingMinor,
            outstandingMinor: i.outstandingMinor,
          })),
        })),
      };
    });
  }

  /**
   * ONE payment spread over a pupil's open invoices — oldest due first, or the
   * invoices chosen, in the order chosen (`planAllocation`, the rule the form
   * previews). Whatever exceeds what is owed becomes the pupil's CREDIT, and
   * only when the recorder says so (`excessToCredit`): an extra zero typed into
   * the amount must be a refusal, not a silent credit.
   *
   * Every rule of the one-invoice door applies, judged across the pupil: a
   * record-only holder's payment always waits; the approval threshold is
   * cumulative over the pupil's recent posted payments in this currency, so
   * splitting a large payment over bills does not slip under it. A payment that
   * waits is allocated when APPROVED, by the same rule against the balances as
   * they are then.
   */
  async recordPaymentAcross(
    p: Principal,
    studentId: string,
    input: Omit<PaymentInput, "kind"> & { currency: string; invoiceIds?: string[] | null; excessToCredit?: boolean },
  ): Promise<RecordAcrossResultDto> {
    if (!this.isBillingWide(p)) throw new NotFoundException("Student not found");
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw new BadRequestException("amountMinor must be > 0");
    const recordOnly =
      p.permissions.includes(FEES_PERMISSIONS.FEE_PAYMENT_RECORD) && !p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE);
    const result = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const pupil = await tx.user.findFirst({ where: { id: studentId, ...EVER_ENROLLED_STUDENT }, select: { id: true } });
      if (!pupil) throw new NotFoundException("Student not found");
      // Every open bill of the pupil in this currency, locked in id order — the
      // plan reads them all, and a concurrent payment must queue behind it.
      const before = await openInvoicesOf(tx, studentId, input.currency);
      await lockInvoices(tx, before.map((i) => i.id));
      const open = await openInvoicesOf(tx, studentId, input.currency);
      const plan = planAllocation(open, input.amountMinor, input.invoiceIds);
      if (plan.problems.length) throw new BadRequestException(plan.problems.join(" "));
      if (plan.lines.length === 0) {
        throw new BadRequestException(
          `Nothing is owed on this pupil's open ${input.currency} invoices${input.invoiceIds?.length ? " that were chosen" : ""}, so there is nothing for this payment to settle.`,
        );
      }
      if (plan.excessMinor > 0 && !input.excessToCredit) {
        throw new BadRequestException(
          `This is ${this.money(plan.excessMinor, input.currency)} more than the ${input.invoiceIds?.length ? "chosen invoices" : "pupil's open invoices"} owe. ` +
            "Correct the amount, or choose to keep the rest as the pupil's credit.",
        );
      }
      const since = new Date(Date.now() - PAYMENT_APPROVAL_WINDOW_HOURS * 60 * 60 * 1000);
      const recent = await tx.payment.aggregate({
        // As the one-invoice door counts it: everything posted in the window.
        where: { status: "POSTED", createdAt: { gte: since }, invoice: { studentId, currency: input.currency } },
        _sum: { amountMinor: true },
      });
      const school = await tx.school.findFirst({ where: { id: p.schoolId }, select: { paymentApprovalThresholdMinor: true, currency: true } });
      const needsApproval =
        recordOnly ||
        paymentNeedsApproval({
          kind: "PAYMENT",
          amountMinor: input.amountMinor,
          recentPostedMinor: recent._sum.amountMinor ?? 0,
          thresholdMinor: effectivePaymentApprovalThresholdMinor({ configuredMinor: school?.paymentApprovalThresholdMinor, currency: school?.currency }),
        });
      const duplicateOf = await assertReferenceNotUsed(tx, input.reference, input.confirmDuplicateReference);
      const primaryId = plan.lines[0].invoiceId;
      const payment = await tx.payment.create({
        data: {
          schoolId: p.schoolId,
          invoiceId: primaryId,
          amountMinor: input.amountMinor,
          method: input.method,
          kind: "PAYMENT",
          status: needsApproval ? "PENDING_APPROVAL" : "POSTED",
          reference: normaliseReference(input.reference),
          note: input.note ?? null,
          paidAt: input.paidAt ? new Date(input.paidAt) : new Date(),
          recordedById: p.userId,
          manual: true,
          allocationRequest: needsApproval
            ? ({ studentId, invoiceIds: input.invoiceIds?.length ? input.invoiceIds : null, excessToCredit: Boolean(input.excessToCredit) } as Prisma.InputJsonValue)
            : Prisma.DbNull,
        },
      });
      const refs = new Map(open.map((i) => [i.id, i.reference]));
      const lines = plan.lines.map((l) => ({ ...l, reference: refs.get(l.invoiceId) ?? "" }));
      if (!needsApproval) await this.postAcross(tx, p.userId, payment, plan);
      await this.log(tx, p, "fee.payment.record", "payment", payment.id, {
        across: true,
        studentId,
        currency: input.currency,
        amountMinor: input.amountMinor,
        method: input.method,
        status: payment.status,
        lines: plan.lines,
        excessMinor: plan.excessMinor,
        ...(duplicateOf ? { duplicateReferenceConfirmed: { reference: duplicateOf.reference, earlierPaymentId: duplicateOf.paymentId } } : {}),
      });
      const outstandingAfter = needsApproval ? null : (await openInvoicesOf(tx, studentId, input.currency)).reduce((n, i) => n + i.outstandingMinor, 0);
      return { payment, lines, excessMinor: plan.excessMinor, outstandingAfter };
    });
    if (result.payment.status === "POSTED") {
      await this.sendAcrossReceipt(p, studentId, input.currency, result.payment, result.lines, result.excessMinor, result.outstandingAfter ?? 0);
    } else {
      await this.sendPaymentPending(p, studentId, input.amountMinor, input.currency, input.method, input.reference ?? null, result.lines.map((l) => l.reference).filter(Boolean));
    }
    return {
      paymentId: result.payment.id,
      status: result.payment.status === "POSTED" ? "POSTED" : "PENDING_APPROVAL",
      currency: input.currency,
      lines: result.lines,
      excessMinor: result.excessMinor,
    };
  }

  /**
   * Post a payment's money across invoices: the planned lines, plus any excess
   * applied to the first invoice and moved straight off it into the pupil's
   * credit (the same double entry an overpayment uses). Every touched bill's
   * status follows its money. The caller holds the invoices' locks.
   */
  private async postAcross(
    tx: TenantTx,
    actorId: string,
    payment: { id: string; schoolId: string; invoiceId: string; amountMinor: number; kind: string },
    plan: { lines: Array<{ invoiceId: string; amountMinor: number }>; excessMinor: number },
  ): Promise<void> {
    const lines = plan.lines.length ? [...plan.lines] : [{ invoiceId: payment.invoiceId, amountMinor: 0 }];
    if (plan.excessMinor > 0) {
      const i = lines.findIndex((l) => l.invoiceId === payment.invoiceId);
      if (i >= 0) lines[i] = { ...lines[i], amountMinor: lines[i].amountMinor + plan.excessMinor };
      else lines.push({ invoiceId: payment.invoiceId, amountMinor: plan.excessMinor });
    }
    await allocatePayment(tx, payment, actorId, { lines });
    if (plan.excessMinor > 0) {
      const primary = await tx.invoice.findFirst({ where: { id: payment.invoiceId }, select: { id: true, studentId: true, currency: true, reference: true } });
      if (!primary) throw new NotFoundException("Invoice not found");
      await moveInvoiceMoneyToCredit(tx, {
        schoolId: payment.schoolId,
        invoice: primary,
        amountMinor: plan.excessMinor,
        reason: "OVERPAYMENT",
        actorId,
        note: "The part of a payment more than the bills owed",
      });
    }
    const touched = await tx.invoice.findMany({
      where: { id: { in: [...new Set(lines.map((l) => l.invoiceId))] } },
      select: { id: true, totalMinor: true, status: true },
    });
    for (const inv of touched) {
      if (inv.status === "CANCELLED" || inv.status === "DRAFT") continue;
      await this.applyToInvoiceStatus(tx, inv, await this.paidMinor(tx, inv.id));
    }
  }

  /** ONE receipt for a payment across invoices, saying where every part went. */
  private async sendAcrossReceipt(
    p: Principal,
    studentId: string,
    currency: string,
    payment: { amountMinor: number; method: string; reference: string | null },
    lines: Array<{ reference: string; amountMinor: number }>,
    excessMinor: number,
    outstandingAfter: number,
  ) {
    const applied = lines.map((l) => `${l.reference} ${this.money(l.amountMinor, currency)}`).join(", ");
    await this.notifyGuardians(
      p,
      studentId,
      {
        type: "PAYMENT_RECEIVED",
        ...this.familyMessage(
          await this.factsByRef(p, lines.map((l) => l.reference)),
          "Payment receipt — successful",
          `We received ${this.money(payment.amountMinor, currency)} (${payment.method.toLowerCase()}${payment.reference ? `, ref ${payment.reference}` : ""}). ` +
            `Applied to: ${applied}.` +
            (excessMinor > 0 ? ` ${this.money(excessMinor, currency)} more than the bills owed is kept as credit on the account.` : "") +
            (outstandingAfter > 0 ? ` Still outstanding on open bills: ${this.money(outstandingAfter, currency)}.` : " Every open bill in this currency is now paid. Thank you."),
          { showDue: false },
        ),
        data: { studentId, amountMinor: payment.amountMinor },
      },
      [studentId],
    );
  }

  /**
   * The approver queue — OLDEST FIRST, counted, paged.
   *
   * This was `createdAt DESC, take: 200` with no count, under a docstring
   * claiming "ALL PENDING_APPROVAL payments". A pending payment is money a
   * family has handed over that has NOT moved the invoice balance, and it is
   * pending precisely because nobody has dealt with it — so the backlog is
   * bounded by what the school never got round to approving, which grows.
   *
   * Newest-first on such a queue hides exactly the rows it exists to surface.
   * Measured on a five-year backlog of 901 pending payments: 200 returned,
   * reaching back only to 2023-09-10, with 53,630,000 of 242,370,000 minor
   * units visible — 78% of the money awaiting a second signature invisible, and
   * nothing saying a row had been left out. The families at the far end paid
   * years ago and their invoices still show a balance.
   *
   * A queue is worked oldest-first, which also makes the cap benign: what falls
   * off is the most recent arrival rather than the longest wait.
   *
   * // NOTE: this returns a COUNT, not a money total, deliberately. A payment's
   * // currency lives on its INVOICE, so summing `amountMinor` across the queue
   * // would add naira to pounds — the one thing this repo's money rules forbid.
   * // A money figure here needs a per-currency group, not a `_sum`.
   */
  async listPendingPayments(
    p: Principal,
    opts: { page?: number } = {},
  ): Promise<PendingPaymentPageDto> {
    const page = Math.max(1, opts.page ?? 1);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // RAW, with the status as a LITERAL. Under RLS an enum `=` is not
      // leakproof, so it can never be an index condition: `(schoolId, status)`
      // narrowed to the school and FILTERED every payment it ever took. What
      // works is a partial index whose predicate the query states verbatim
      // (`payment_pending_queue_idx`, migration 20270626000001) — and Prisma
      // sends the status as a parameter, which proves nothing. Measured at ten
      // years (391,900 payments, 200 pending), app role, generic plan: page
      // 116 ms -> 0.2 ms, count 29 ms -> 0.2 ms, both index-only. ONE fragment
      // for the page and its count.
      const pending = Prisma.sql`FROM payment WHERE status = 'PENDING_APPROVAL'`;
      const [pageIds, counted] = await Promise.all([
        // `id` breaks ties: a billing run records many payments in the same
        // second, and offset paging over a partial order skips and repeats.
        tx.$queryRaw<Array<{ id: string }>>`
          SELECT id ${pending} ORDER BY "createdAt", id
           LIMIT ${PENDING_PAGE_SIZE} OFFSET ${(page - 1) * PENDING_PAGE_SIZE}`,
        tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n ${pending}`,
      ]);
      const total = Number(counted[0]?.n ?? 0);
      // Hydrate the PAGE by id, then restore the queue's order — `IN` does not
      // keep it, and the order is the point of this list.
      const found = pageIds.length
        ? await tx.payment.findMany({
            where: { id: { in: pageIds.map((r) => r.id) } },
            include: { invoice: { select: { currency: true, reference: true } } },
          })
        : [];
      const byId = new Map(found.map((f) => [f.id, f]));
      const items = pageIds.flatMap((r) => byId.get(r.id) ?? []);
      // ONE query for the page: each payment's reference, used anywhere else?
      // Each row excludes only ITSELF, so two queued payments carrying the same
      // slip each show the other — the likeliest duplicate of all.
      const uses = await usesOfReferences(tx, items.map((i) => i.reference ?? "").filter(Boolean));
      // Proof of payment per queued payment — one grouped count for the page.
      const evidence = items.length
        ? new Map(
            (await tx.paymentEvidence.groupBy({ by: ["paymentId"], where: { paymentId: { in: items.map((i) => i.id) } }, _count: { _all: true } })).map(
              (g) => [g.paymentId, g._count._all],
            ),
          )
        : new Map<string, number>();
      return {
        items: items.map(({ invoice, allocationRequest, ...row }) => ({
          referenceUsedBy: otherUse(uses, row.reference, row.id),
          evidenceCount: evidence.get(row.id) ?? 0,
          ...row,
          currency: invoice.currency,
          invoiceReference: invoice.reference,
          across: allocationRequest !== null,
        })),
        total,
        shown: items.length,
        page,
        pageSize: PENDING_PAGE_SIZE,
      };
    });
  }

  async approvePayment(p: Principal, paymentId: string) {
    const result = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const pay = await tx.payment.findFirst({ where: { id: paymentId } });
      if (!pay) throw new NotFoundException("Payment not found");
      if (pay.status !== "PENDING_APPROVAL") throw new BadRequestException("Payment is not pending");
      // SECURITY: separation of duties — the approver must differ from the recorder.
      if (pay.recordedById === p.userId) {
        throw new ForbiddenException("You cannot approve a payment you recorded");
      }
      // A refund recorded against an invoice before stage 7a. Approving it would
      // send money back with no payment named and nothing reserved — the door
      // RefundService replaced. Reject it, and request the refund on the payment.
      if (pay.kind === "REFUND") {
        throw new BadRequestException(
          "This refund was recorded the old way, against an invoice rather than the payment it returns. " +
            "Reject it, then request the refund on the payment (the invoice → the payment → Request a refund).",
        );
      }
      // A payment recorded ACROSS a pupil's invoices (stage 5b) is decided
      // against all of them: every open bill of the pupil in its currency is
      // locked, in the id order every multi-invoice writer uses.
      const across = pay.allocationRequest as { studentId: string; invoiceIds: string[] | null; excessToCredit: boolean } | null;
      const acrossCurrency = across
        ? (await tx.invoice.findFirst({ where: { id: pay.invoiceId }, select: { currency: true } }))?.currency ?? null
        : null;
      if (across && acrossCurrency) {
        const open = await openInvoicesOf(tx, across.studentId, acrossCurrency);
        await lockInvoices(tx, [...open.map((i) => i.id), pay.invoiceId]);
      } else {
        // Same invoice lock as recordPayment — the status recomputation below
        // reads the posted total, so concurrent decisions must queue.
        await tx.$executeRaw`SELECT id FROM "invoice" WHERE id = ${pay.invoiceId}::uuid FOR UPDATE`;
      }
      // RE-CHECKED AT APPROVAL, because the world moves in between.
      //
      // The record-time guard now counts what is queued, so two payments cannot
      // both be accepted for the same balance. That is not sufficient on its
      // own: a payment can sit pending for days while an ONLINE payment settles
      // against the same invoice through `InvoiceSettlementService`, or a
      // sibling pending payment is approved first. Approving is the moment the
      // money lands, so it is the moment the balance has to hold.
      //
      // Refused rather than posted, and the invoice is left exactly as it was —
      // posting is not reversible in any useful sense, and the approver can
      // reject the payment or record the right amount. The message says what
      // the balance actually is so they can act on it rather than guess.
      // Optimistic claim: two staff deciding the same payment at once — only
      // the first write lands; the loser matches 0 rows and is told so.
      const claimed = await tx.payment.updateMany({
        where: { id: paymentId, status: "PENDING_APPROVAL" },
        data: { status: "POSTED", approvedById: p.userId },
      });
      if (claimed.count === 0) throw new BadRequestException("Payment is not pending");
      if (across && acrossCurrency) {
        // Where the money goes is decided NOW, by the rule the form previewed,
        // against the balances as they are now — bills may have been paid while
        // it waited. Whatever no longer has a bill to go to becomes the pupil's
        // credit: the money has been received, and credit is where received
        // money with nowhere to go belongs (never income, never a refusal that
        // leaves a family's payment in limbo). The approver is told the split.
        const open = await openInvoicesOf(tx, across.studentId, acrossCurrency);
        const plan = planAllocation(open, pay.amountMinor, across.invoiceIds?.filter((id) => open.some((o) => o.id === id)) ?? null);
        await this.postAcross(tx, p.userId, pay, plan);
        const refs = new Map(open.map((i) => [i.id, i.reference]));
        const lines = plan.lines.map((l) => ({ ...l, reference: refs.get(l.invoiceId) ?? "" }));
        await this.log(tx, p, "fee.payment.approve", "payment", paymentId, {
          across: true,
          studentId: across.studentId,
          currency: acrossCurrency,
          amountMinor: pay.amountMinor,
          lines: plan.lines,
          excessMinor: plan.excessMinor,
        });
        const outstandingAfter = (await openInvoicesOf(tx, across.studentId, acrossCurrency)).reduce((n, i) => n + i.outstandingMinor, 0);
        return { across: { studentId: across.studentId, currency: acrossCurrency, lines, excessMinor: plan.excessMinor, outstandingAfter, payment: pay } };
      }
      // Approved is the moment the money lands: allocate it NOW, before the
      // balance below is read, so that read includes it — as it always did when
      // "paid" was a sum over POSTED payments.
      await allocatePayment(tx, pay, p.userId);
      const inv = await tx.invoice.findFirst({ where: { id: pay.invoiceId } });
      if (!inv) throw new NotFoundException("Invoice not found");
      const net = await this.paidMinor(tx, pay.invoiceId);
      // RE-CHECKED AT APPROVAL, because the world moves in between.
      //
      // The record-time guard now counts what is queued, so two payments cannot
      // both be accepted against the same balance. That is not sufficient alone:
      // a payment can sit pending for days while an ONLINE payment settles
      // against the same invoice through `InvoiceSettlementService`. Approving
      // is the moment the money lands, so it is the moment the balance has to
      // hold.
      //
      // AFTER the claim, deliberately. Ordering it before meant the LOSER of two
      // people approving the same payment was told the invoice was full rather
      // than that somebody had already approved it — true of the balance, and
      // the wrong answer to the question they asked. Throwing here rolls the
      // claim back with the rest of the transaction, so nothing is half-applied.
      if (pay.kind === "PAYMENT" && net > inv.totalMinor) {
        throw new BadRequestException(
          `Approving this would take the invoice past its total — only ${inv.totalMinor - (net - pay.amountMinor)} is outstanding. ` +
            `Reject it, or record the correct amount.`,
        );
      }
      const invoice = await this.applyToInvoiceStatus(tx, inv, net);
      await this.log(tx, p, "fee.payment.approve", "invoice", pay.invoiceId, {
        paymentId,
        kind: pay.kind,
        amountMinor: pay.amountMinor,
      });
      return {
        invoice,
        payment: { amountMinor: pay.amountMinor, method: pay.method, reference: pay.reference, kind: pay.kind },
        balanceAfter: inv.totalMinor - net,
      };
    });

    if ("across" in result && result.across) {
      const a = result.across;
      await this.sendAcrossReceipt(p, a.studentId, a.currency, a.payment, a.lines, a.excessMinor, a.outstandingAfter);
      return { id: paymentId, status: "POSTED", lines: a.lines, excessMinor: a.excessMinor };
    }
    await this.sendPaymentReceipt(p, result.invoice, result.payment, result.balanceAfter);
    return { id: paymentId, status: "POSTED" };
  }

  async rejectPayment(p: Principal, paymentId: string) {
    const out = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const pay = await tx.payment.findFirst({ where: { id: paymentId } });
      if (!pay) throw new NotFoundException("Payment not found");
      if (pay.status !== "PENDING_APPROVAL") throw new BadRequestException("Payment is not pending");
      // Optimistic claim — a reject racing an approve (or another reject) must
      // never overwrite a decision that already landed.
      const claimed = await tx.payment.updateMany({
        where: { id: paymentId, status: "PENDING_APPROVAL" },
        data: { status: "REJECTED", approvedById: p.userId },
      });
      if (claimed.count === 0) throw new BadRequestException("Payment is not pending");
      await this.log(tx, p, "fee.payment.reject", "invoice", pay.invoiceId, { paymentId });
      const inv = await tx.invoice.findFirst({ where: { id: pay.invoiceId }, select: { studentId: true, reference: true, currency: true } });
      return { id: paymentId, status: "REJECTED" as const, pay, inv };
    });
    // The family was told it was being confirmed (PAYMENT_PENDING); they are
    // told it was NOT — after the decision commits, and only for money they
    // paid (a refund held and rejected is the office's own business).
    if (out.pay.kind === "PAYMENT" && out.inv) {
      await this.notifyGuardians(
        p,
        out.inv.studentId,
        {
          type: "PAYMENT_FAILED",
          ...this.familyMessage(
            (await this.factsFor(p, [out.pay.invoiceId])).get(out.pay.invoiceId),
            "A recorded payment was not accepted",
            `The ${this.money(out.pay.amountMinor, out.inv.currency)} recorded towards ${out.inv.reference}${out.pay.reference ? ` (ref ${out.pay.reference})` : ""} was not accepted by the school's finance office, so it is not on the balance. ` +
              "If you made this payment, please contact the finance office with your receipt or bank reference.",
            { showDue: false },
          ),
          data: { paymentId, invoiceId: out.pay.invoiceId },
        },
        [out.inv.studentId],
      );
    }
    return { id: out.id, status: out.status };
  }

  /** Recompute invoice status from a net-paid figure (PAID / PARTIALLY_PAID / ISSUED). */
  private async applyToInvoiceStatus(tx: TenantTx, inv: { id: string; totalMinor: number }, net: number) {
    const status: InvoiceStatusValue = invoiceStatusForNet(net, inv.totalMinor);
    return tx.invoice.update({ where: { id: inv.id }, data: { status } });
  }

  /**
   * Universal payment receipt: EVERY posted payment (manual or online, partial
   * or full) notifies the guardians AND the student (in-app + email) with the
   * amount, method, reference and the NEW balance. Refunds send a refund notice.
   * Best-effort — never fails the financial action.
   */
  private async sendPaymentReceipt(
    p: Principal,
    invoice: { id: string; studentId: string; reference: string; currency: string; totalMinor: number },
    payment: { amountMinor: number; method: string; reference?: string | null; kind: string },
    balanceAfter: number,
    extraLine = "",
  ) {
    const amount = this.money(payment.amountMinor, invoice.currency);
    const isRefund = payment.kind === "REFUND";
    const balanceLine =
      balanceAfter <= 0
        ? "The invoice is now fully paid. Thank you."
        : `Outstanding balance: ${this.money(balanceAfter, invoice.currency)}.`;
    await this.notifyGuardians(
      p,
      invoice.studentId,
      {
        type: "PAYMENT_RECEIVED",
        ...this.familyMessage(
          (await this.factsFor(p, [invoice.id])).get(invoice.id),
          isRefund ? "Refund processed" : "Payment receipt — successful",
          `${isRefund ? "A refund of" : "We received"} ${amount} on invoice ${invoice.reference} ` +
            `(${payment.method.toLowerCase()}${payment.reference ? `, ref ${payment.reference}` : ""}). ${balanceLine}${extraLine}`,
          { showDue: false },
        ),
        data: { invoiceId: invoice.id, reference: invoice.reference, amountMinor: payment.amountMinor },
      },
      [invoice.studentId],
    );
  }

  async listPayments(p: Principal, invoiceId: string) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const inv = await tx.invoice.findFirst({
        where: { id: invoiceId },
        select: { studentId: true },
      });
      if (!inv) throw new NotFoundException("Invoice not found");
      await this.assertCanAccessStudent(tx, p, inv.studentId);
      return tx.payment.findMany({ where: { invoiceId }, orderBy: { paidAt: "desc" } });
    });
  }

  // --- helpers ---------------------------------------------------------------
  private assertNonNegative(n: number, field: string) {
    if (!Number.isInteger(n) || n < 0) {
      throw new BadRequestException(`${field} must be a non-negative integer (minor units)`);
    }
  }

  private money(minor: number, currency: string): string {
    return formatMoney(minor, currency);
  }

  /** The formatting the family block uses — the same money and date as every other line here. */
  private get billFmt() {
    return { money: (m: number, c: string) => this.money(m, c), date: (d: Date) => this.dateOnly(d) };
  }

  /** A lookup that decorates a notice must never be what stops it — not even its log line. */
  private noteLookupFailed(err: unknown): void {
    try {
      (this.logger.warn ?? this.logger.error).call(this.logger, `bill facts lookup failed: ${String(err)}`);
    } catch {
      /* the notice still goes out */
    }
  }

  /** What identifies each bill (fees/bill-facts.ts), in ONE batched read.
   *  Best effort: a failed lookup must not stop the notice itself. */
  private async factsFor(p: Principal, invoiceIds: string[]): Promise<Map<string, BillFacts>> {
    if (invoiceIds.length === 0) return new Map();
    try {
      return await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => billFacts(tx, invoiceIds));
    } catch (err) {
      this.noteLookupFailed(err);
      return new Map();
    }
  }

  /** A fee message to a family: the PUPIL leads the subject line, the sentence
   *  says what happened, and the block says whose bill and what it is for. */
  private familyMessage(f: BillFacts | BillFacts[] | undefined, headline: string, sentence: string, opts: { showDue?: boolean } = {}): { title: string; body: string } {
    return familyMessage(f ? (Array.isArray(f) ? f : [f]) : [], headline, sentence, this.billFmt, opts);
  }

  /** Facts for bills named by reference — best effort, like factsFor. */
  private async factsByRef(p: Principal, refs: string[]): Promise<BillFacts[]> {
    if (refs.length === 0) return [];
    try {
      return await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => billFactsByReference(tx, refs));
    } catch (err) {
      this.noteLookupFailed(err);
      return [];
    }
  }
  /** The SCHOOL's calendar day (YYYY-MM-DD), read in the caller's transaction —
   *  the day "overdue" is judged by, in the summary and on the invoice alike. */
  private async schoolDayInTx(tx: TenantTx, schoolId: string): Promise<string> {
    const school = await tx.school.findFirst({ where: { id: schoolId }, select: SCHOOL_REGION_SELECT });
    return schoolDateString(resolveRegion(school ?? {}).timezone);
  }

  private dateOnly(d: Date): string {
    return new Date(d).toISOString().slice(0, 10);
  }

  /** Net amount paid: POSTED payments minus POSTED refunds. PENDING_APPROVAL and
   *  REJECTED rows never count toward the balance. */
  /**
   * Money already QUEUED to post on this invoice: PENDING_APPROVAL payments,
   * net of pending refunds.
   *
   * A pending payment is not money received, but it IS money committed — the
   * only thing standing between it and the ledger is a second person clicking
   * approve. So it has to count against the outstanding balance, or the balance
   * can be committed twice over.
   */
  private async pendingMinor(tx: TenantTx, invoiceId: string): Promise<number> {
    const pending = await tx.payment.findMany({
      where: { invoiceId, status: "PENDING_APPROVAL" },
      select: { amountMinor: true, kind: true },
    });
    return pending.reduce(
      (n: number, pmt: { amountMinor: number; kind: string }) =>
        n + (pmt.kind === "REFUND" ? -pmt.amountMinor : pmt.amountMinor),
      0,
    );
  }

  /** What this invoice has been paid — its allocations (the one definition). */
  private async paidMinor(tx: TenantTx, invoiceId: string): Promise<number> {
    return netPaidMinor(tx, invoiceId);
  }

  private async loadInvoice(tx: TenantTx, id: string) {
    return tx.invoice.findFirst({
      where: { id },
      // Allocations, not payments, are what this invoice has been PAID (stage 5).
      include: {
        lineItems: true,
        payments: {
          orderBy: { paidAt: "desc" },
          // The stored receipt number, printed beside the receipt link (6a).
          include: { receipts: { where: { status: "ISSUED" }, select: { number: true }, take: 1 } },
        },
        allocations: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            paymentId: true,
            amountMinor: true,
            reversesId: true,
            reason: true,
            createdAt: true,
            payment: { select: { kind: true, method: true, reference: true, paidAt: true, invoiceId: true } },
          },
        },
      },
    });
  }

  private withBalance<
    T extends {
      totalMinor: number;
      status: string;
      dueDate: Date;
      payments: { amountMinor: number; kind: string; status: string }[];
      allocations: { amountMinor: number }[];
    },
  >(inv: T, today: string) {
    // What the invoice has been PAID is the signed sum of the money APPLIED to
    // it — not of the payment rows that name it (stage 5: one payment can be
    // spread over several invoices, or moved by reversal).
    const amountPaidMinor = inv.allocations.reduce((n, a) => n + a.amountMinor, 0);
    const pendingApprovalMinor = inv.payments
      .filter((pmt) => pmt.status === "PENDING_APPROVAL")
      .reduce((n, pmt) => n + pmt.amountMinor, 0);
    const balanceMinor = inv.totalMinor - amountPaidMinor;
    const overdue =
      balanceMinor > 0 &&
      inv.status !== "PAID" &&
      inv.status !== "CANCELLED" &&
      // A @db.Date is a DAY: compared as the day it stores, never as an instant.
      inv.dueDate.toISOString().slice(0, 10) < today;
    return { ...inv, amountPaidMinor, balanceMinor, pendingApprovalMinor, overdue };
  }

  /** The studentIds a non-billing-wide caller may see (own / their children). */
  private async visibleStudentIds(tx: TenantTx, p: Principal): Promise<string[]> {
    const ids = new Set<string>();
    if (p.roles.includes("student")) ids.add(p.userId);
    const links = await tx.parentChild.findMany({
      where: { parentId: p.userId },
      select: { studentId: true },
    });
    links.forEach((l: { studentId: string }) => ids.add(l.studentId));
    return [...ids];
  }

  private async assertCanAccessStudent(tx: TenantTx, p: Principal, studentId: string) {
    // SECURITY: 404, not 403 — never reveal another family's invoice. The rule
    // is shared with the account statement (pupil-money-scope.ts).
    await assertCanSeePupilMoney(tx, p, studentId, "Invoice not found");
  }

  private async notifyGuardians(
    p: Principal,
    studentId: string,
    // `type` is the CATALOGUE, not a string: a helper that widened it back to
    // `string` is how an emitter invents a category nobody can filter to.
    msg: { type: NotificationTypeValue; title: string; body: string; data?: Record<string, unknown> },
    extraRecipientIds: string[] = [],
    /** Pre-resolved guardians, for a sweep that looked them all up at once. */
    knownGuardianIds?: string[],
  ) {
    try {
      const guardians =
        knownGuardianIds ??
        ((await this.db.runAsTenant(this.ctx(p), (tx) =>
          tx.parentChild.findMany({ where: { studentId }, select: { parentId: true } }),
        )) as { parentId: string }[]).map((g) => g.parentId);
      const recipients = [...new Set([...guardians, ...extraRecipientIds])];
      // ONE transaction for the whole family, not one per guardian. `enqueue`
      // opens a tenant transaction and a queue round trip EACH — the shape the
      // scholarship announce already had to be fixed for, and this is on the
      // weekly sweep that asks families for money.
      await this.notifications.enqueueMany(this.ctx(p), recipients, {
        type: msg.type,
        title: msg.title,
        body: msg.body,
        data: msg.data,
        channels: ["EMAIL"],
      });
    } catch (err) {
      // Best-effort: a notification failure never fails the financial action.
      this.logger.error(`Fees notification failed for student ${studentId}: ${String(err)}`);
    }
  }

  private async log(
    tx: TenantTx,
    p: Principal,
    action: string,
    entity: string,
    entityId: string,
    metadata?: Record<string, unknown>,
  ) {
    await this.audit.record(
      { actorId: p.userId, action, entity, entityId, schoolId: p.schoolId, metadata },
      tx,
    );
  }
}
