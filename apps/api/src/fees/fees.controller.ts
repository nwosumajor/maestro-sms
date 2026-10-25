import { isIsoDay, isoDay } from "../common/calendar-day";
import { BadRequestException, Body, Controller, Get, Headers, Param, Patch, Post, Put, Query, Req, Res } from "@nestjs/common";
import { boundedInt, narrowStatus } from "../common/status-filter";
import { MODULES } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import type { RawBodyRequest } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { FEES_PERMISSIONS, INVOICE_SEARCH_MAX, INVOICE_STATUSES, PAYMENT_METHODS } from "@sms/types";
import type { PaymentAttemptDto } from "@sms/types";
import type { CreditBalanceDto, FeeItemDto, FeeReportDto, InvoiceAdjustmentDto, InvoiceDetailDto, InvoicePageDto, InvoiceSummaryDto, LateFeeConfigDto, PaymentPlanDto, PendingPaymentPageDto, SettlementAccountDto, VirtualAccountDto, FeeSourceReportDto } from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { RequireStepUp } from "../auth/require-stepup.decorator";
import { Public } from "../auth/public.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { pageNumber } from "../common/status-filter";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { FeesService } from "./fees.service";
import { MAX_BILLS_PER_CHECKOUT, PaymentGatewayService } from "./payment-gateway.service";
import { PaymentReconciliationService } from "./reconciliation.service";
import { VirtualAccountsService } from "./virtual-accounts.service";
import { PaymentPlansService } from "./payment-plans.service";
import { FeeOpsService } from "./fee-ops.service";
import { JobRunsService } from "../maintenance/job-runs.service";
import { safeFilename } from "../documents/safe-content-type";

const minor = z.number().int().min(0);
const feeItemSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).nullish(),
  amountMinor: minor,
  currency: z.string().length(3).optional(),
  active: z.boolean().optional(),
});
const feeItemUpdateSchema = feeItemSchema.partial();
const invoiceSchema = z.object({
  studentId: z.string().uuid(),
  dueDate: isoDay,
  reference: z.string().max(64).optional(),
  notes: z.string().max(2000).nullish(),
  currency: z.string().length(3).optional(),
  lines: z
    .array(
      z.object({
        description: z.string().min(1).max(300),
        amountMinor: minor,
        quantity: z.number().int().min(1).optional(),
        feeItemId: z.string().uuid().nullish(),
      }),
    )
    .min(1),
});
/** A bounded, explicit list. Capped because this notifies a family per invoice
 *  and an unbounded batch is a way to send a school's worth of email by accident. */
const issueBulkSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
});
// WHY an invoice is withdrawn is part of the record (finding F-1).
const cancelSchema = z.object({ reason: z.string().trim().min(3).max(500) });
const paymentSchema = z.object({
  amountMinor: z.number().int().min(1),
  method: z.enum(PAYMENT_METHODS),
  kind: z.enum(["PAYMENT", "REFUND"]).optional(),
  reference: z.string().max(128).nullish(),
  note: z.string().max(500).nullish(),
  paidAt: z.string().datetime().optional(),
  /** Confirms a different payment from the earlier one with the same reference (6c). */
  confirmDuplicateReference: z.boolean().optional(),
});

const resolveAccountSchema = z.object({
  /** Paystack bank code (e.g. "058" GTBank). */
  bankCode: z.string().min(3).max(10),
  /** 10-digit NUBAN — sent to Paystack, never stored. */
  accountNumber: z.string().regex(/^\d{10}$/),
});

const settlementSchema = resolveAccountSchema.extend({
  /** The account name the school READ BACK and confirmed. The service compares
   *  it to what the bank returns, so a save cannot proceed on an account nobody
   *  looked at — see PaystackService.resolveAccount for why that matters. */
  confirmedAccountName: z.string().min(2).max(200),
});

const feeBearerSchema = z.object({ bearer: z.enum(["PARENT", "SCHOOL"]) });

const adjustmentSchema = z.object({
  kind: z.enum(["DISCOUNT", "WAIVER"]),
  amountMinor: z.number().int().min(1),
  reason: z.string().min(3).max(500),
});
const lateFeeSchema = z.object({
  lateFeeFlatMinor: z.number().int().min(0).max(10_000_000),
  lateFeeGraceDays: z.number().int().min(0).max(90),
  // NULLABLE and OPTIONAL are different answers here and both are accepted:
  // null CLEARS the figure back to its fail-safe, undefined leaves it alone.
  // Collapsing them would make "unset it again" impossible from the screen.
  paymentApprovalThresholdMinor: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  libraryFinePerDayMinor: z.number().int().min(0).max(10_000_000).nullable().optional(),
});

const planSchema = z.object({
  tranches: z
    .array(z.object({ dueDate: isoDay, amountMinor: z.number().int().min(1) }))
    .min(1)
    .max(24),
});

/** One checkout across a pupil's bills (stage 8b): the bills, in pay order. */
const payAcrossSchema = z.object({ invoiceIds: z.array(z.string().uuid()).min(2).max(MAX_BILLS_PER_CHECKOUT) });

@RequireModule(MODULES.FEES)
@Controller()
export class FeesController {
  constructor(
    private readonly jobRuns: JobRunsService,
    private readonly fees: FeesService,
    private readonly gateway: PaymentGatewayService,
    private readonly reconciliation: PaymentReconciliationService,
    private readonly virtualAccounts: VirtualAccountsService,
    private readonly paymentPlans: PaymentPlansService,
    private readonly feeOps: FeeOpsService,
  ) {}

  // --- online payments (Paystack) ---
  /**
   * PRE-FLIGHT: can this invoice be paid online right now?
   *
   * Asked BEFORE the payer clicks. A button that starts a payment which cannot
   * succeed is the worst outcome — the payer has committed, waited, and been
   * failed — and until now the only way to find out was to try.
   *
   * Payer-safe by construction: a boolean and a sentence written for a parent.
   * Never the gateway's status code, the account's currencies, or whether a key
   * is missing versus wrong. None of that is actionable by the person reading
   * it, and none of it is theirs to see.
   */
  @Get("invoices/:id/pay/availability")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  payAvailability(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.gateway.paymentAvailability(p, id);
  }

  /** Start a hosted checkout for the invoice's balance; returns the pay URL. */
  @Post("invoices/:id/pay/init")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  payInit(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Headers("idempotency-key") key?: string) {
    // The SAME key returns the SAME attempt (stage 4). Bounded and plain, or
    // refused: it is stored and compared, never interpreted.
    const k = key?.trim();
    if (k && !/^[A-Za-z0-9_-]{8,100}$/.test(k)) throw new BadRequestException("Idempotency-Key must be 8–100 letters, digits, - or _");
    return this.gateway.initInvoicePayment(p, id, { idempotencyKey: k || undefined });
  }

  /** ONE checkout across several of a pupil's bills (stage 8b): the bills, in
   *  the order the payer wants them paid. */
  @Post("students/:id/pay/init")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  payAcrossInit(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(payAcrossSchema)) body: z.infer<typeof payAcrossSchema>,
    @Headers("idempotency-key") key?: string,
  ) {
    const k = key?.trim();
    if (k && !/^[A-Za-z0-9_-]{8,100}$/.test(k)) throw new BadRequestException("Idempotency-Key must be 8–100 letters, digits, - or _");
    return this.gateway.initAcrossPayment(p, id, body.invoiceIds, { idempotencyKey: k || undefined });
  }

  /** Every online payment attempt on the invoice (family or finance scope). */
  @Get("invoices/:id/attempts")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  attempts(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<{ items: PaymentAttemptDto[]; total: number }> {
    return this.gateway.listAttempts(p, id);
  }

  // --- adjustments (maker-checker discounts/waivers) ---
  @Get("invoices/:id/adjustments")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  adjustments(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<InvoiceAdjustmentDto[]> {
    return this.feeOps.listAdjustments(p, id);
  }

  @Post("invoices/:id/adjustments")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  requestAdjustment(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(adjustmentSchema)) body: z.infer<typeof adjustmentSchema>,
  ) {
    return this.feeOps.requestAdjustment(p, id, body);
  }

  /** Approve/reject — a DIFFERENT fee.approve holder (separation of duties). */
  @Post("fees/adjustments/:id/decide")
  @RequirePermission(FEES_PERMISSIONS.FEE_APPROVE)
  decideAdjustment(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(z.object({ approve: z.boolean() }))) body: { approve: boolean },
  ) {
    return this.feeOps.decideAdjustment(p, id, body.approve);
  }

  // --- late-fee policy ---
  @Get("fees/late-fee-config")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  lateFeeConfig(@CurrentPrincipal() p: Principal): Promise<LateFeeConfigDto> {
    return this.feeOps.getLateFeeConfig(p);
  }

  /** Money-policy write: fee.manage + step-up (matches settlement config). */
  @Put("fees/late-fee-config")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  @RequireStepUp()
  setLateFeeConfig(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(lateFeeSchema)) body: z.infer<typeof lateFeeSchema>,
  ) {
    return this.feeOps.setLateFeeConfig(p, body);
  }

  // --- receipts + journal export ---
  /** Numbered receipt PDF for a POSTED payment (family/staff scoped). */
  @Get("payments/:id/receipt.pdf")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  async receipt(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Res() res: Response) {
    const { buffer, filename } = await this.feeOps.receiptPdf(p, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(filename)}"`);
    res.send(buffer);
  }

  /** The invoice itself as a PDF (family/staff scoped; a DRAFT is staff-only). */
  @Get("invoices/:id/document.pdf")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  async invoiceDocument(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Res() res: Response) {
    const { buffer, filename } = await this.feeOps.invoicePdf(p, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(filename)}"`);
    res.send(buffer);
  }

  /** A credit note (an APPROVED adjustment) as a PDF — scoped as its invoice. */
  @Get("fees/credit-notes/:id/document.pdf")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  async creditNoteDocument(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Res() res: Response) {
    const { buffer, filename } = await this.feeOps.creditNotePdf(p, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(filename)}"`);
    res.send(buffer);
  }

  /** Posted-payments journal CSV for a date range (fee.manage; audited). */
  @Get("fees/export/journal.csv")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  async journal(
    @CurrentPrincipal() p: Principal,
    @Query("from") from: string,
    @Query("to") to: string,
    @Res() res: Response,
  ) {
    if (!isIsoDay(from ?? "") || !isIsoDay(to ?? "")) {
      throw new BadRequestException("from/to must be YYYY-MM-DD");
    }
    const { csv, filename } = await this.feeOps.journalCsv(p, from, to);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(filename)}"`);
    res.send(csv);
  }

  // --- installment plans + credit ledger ---
  /** The invoice's payment plan with derived tranche states (scoped read). */
  @Get("invoices/:id/plan")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  getPlan(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<PaymentPlanDto | null> {
    return this.paymentPlans.getPlan(p, id);
  }

  /** Staff replaces the invoice's plan (tranches must sum to the total). */
  @Put("invoices/:id/plan")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  setPlan(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(planSchema)) body: z.infer<typeof planSchema>,
  ) {
    return this.paymentPlans.setPlan(p, id, body.tranches);
  }

  /** A student's credit balance + ledger (self / guardian / staff). */
  @Get("students/:id/credit")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  credit(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<CreditBalanceDto> {
    return this.paymentPlans.creditBalance(p, id);
  }

  /** Parent/student prepays into the credit balance (hosted checkout). */
  @Post("students/:id/prepay/init")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  prepay(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(z.object({ amountMinor: z.number().int().min(10_000) })))
    body: { amountMinor: number },
  ) {
    return this.paymentPlans.initPrepay(p, id, body.amountMinor);
  }

  /** Staff applies the student's credit balance to this invoice. */
  @Post("invoices/:id/apply-credit")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  applyCredit(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.paymentPlans.applyCreditToInvoice(p, id);
  }

  /** Staff moves the invoice's overpaid excess to the credit balance. */
  @Post("invoices/:id/overpayment-to-credit")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  overpaymentToCredit(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.paymentPlans.moveOverpaymentToCredit(p, id);
  }

  // --- dedicated virtual accounts (bank-transfer fees) ---
  /** A student's dedicated NUBAN — self / guardian / staff (404-not-403). */
  @Get("students/:id/virtual-account")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  virtualAccount(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<VirtualAccountDto | null> {
    return this.virtualAccounts.getForStudent(p, id);
  }

  /** Provision a student's dedicated NUBAN (idempotent). Finance staff. */
  @Post("students/:id/virtual-account")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  provisionVirtualAccount(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.virtualAccounts.provision(p, id);
  }

  /** Verify-on-return: the payer landed back from checkout with ?reference=…;
   *  confirm the charge against the gateway and post it if the webhook was
   *  lost. Idempotent — safe to race the webhook. */
  @Post("invoices/:id/pay/confirm")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  payConfirm(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(z.object({ reference: z.string().min(1).max(128) })))
    body: { reference: string },
  ) {
    return this.gateway.confirmInvoicePayment(p, id, body.reference);
  }

  /** Cross-tenant gateway reconciliation sweep (super_admin; the daily BullMQ
   *  job runs the same sweep). */
  @Post("fees/reconciliation/run")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  reconcile(@CurrentPrincipal() p: Principal) {
    return this.jobRuns.record("fees.reconciliation", "MANUAL", () =>
      this.reconciliation.runManual(p),
    );
  }

  /** Paystack webhook (HMAC-verified). Public: it carries no session. */
  @Public()
  @Post("payments/webhook")
  webhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers("x-paystack-signature") signature?: string,
  ) {
    return this.gateway.handleWebhook(req.rawBody, signature);
  }

  /** The school's fee-settlement posture (bank display fields, never the full
   *  account number). Finance staff only. */
  @Get("fees/settlement")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  settlement(@CurrentPrincipal() p: Principal): Promise<SettlementAccountDto> {
    return this.gateway.getSettlement(p);
  }

  /** Banks the gateway can settle to, for the settlement picker. Read-only. */
  @Get("fees/settlement/banks")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  settlementBanks(@CurrentPrincipal() p: Principal) {
    return this.gateway.listSettlementBanks(p);
  }

  /** Read back whose account a bank + NUBAN actually is, BEFORE saving it.
   *  A lookup: writes nothing, so no step-up — it is the check that makes the
   *  save safe, and putting a re-auth in front of it would only discourage it. */
  @Post("fees/settlement/resolve")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  resolveSettlement(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(resolveAccountSchema)) body: z.infer<typeof resolveAccountSchema>,
  ) {
    return this.gateway.resolveSettlementAccount(p, body);
  }

  /** Set the school's settlement bank (creates the Paystack subaccount; every
   *  fee charge then splits to the school's own account). Step-up: money-critical. */
  @Put("fees/settlement")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  @RequireStepUp()
  setSettlement(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(settlementSchema)) body: z.infer<typeof settlementSchema>,
  ) {
    return this.gateway.setSettlement(p, body);
  }

  /** Apply the school's APPROVED settlement change now, rather than waiting for
   *  the sweep. Changes nothing new — what was approved is what is applied — so
   *  no step-up; a definite refusal is reported, never retried. */
  @Post("fees/settlement/retry")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  retrySettlement(@CurrentPrincipal() p: Principal) {
    return this.gateway.retrySettlementChange(p);
  }

  /** The fleet's approved settlement changes still not applied, retried now. */
  @Post("fees/settlement/apply/run")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  runSettlementApply() {
    return this.jobRuns.record("fees.settlementAccountApply", "MANUAL", () => this.gateway.recoverSettlementChanges("MANUAL"));
  }

  /** Choose who bears the platform's online-payment convenience fee for this
   *  school: PARENT (payer pays invoice + fee) or SCHOOL (fee comes out of
   *  settlement). Step-up: it changes what parents are charged. */
  @Put("fees/settlement/fee-bearer")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  @RequireStepUp()
  setFeeBearer(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(feeBearerSchema)) body: z.infer<typeof feeBearerSchema>,
  ) {
    return this.gateway.setFeeBearer(p, body.bearer);
  }

  /** Send payment reminders to guardians of students with outstanding invoices. */
  @Post("fees/reminders/run")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  sendReminders(@CurrentPrincipal() p: Principal, @Query("overdueOnly") overdueOnly?: string) {
    return this.jobRuns.record("fees.ops", "MANUAL", () =>
      this.fees.sendFeeReminders(p, { overdueOnly: overdueOnly === "true" }),
    );
  }

  /** Pupils on roll, for the raise-an-invoice picker (finance roles lack class.read). */
  @Get("fees/pupils")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  pupils(@CurrentPrincipal() p: Principal): Promise<Array<{ id: string; name: string }>> {
    return this.fees.billablePupils(p);
  }

  // --- fee catalog (manage) ---
  @Get("fees/items")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  listItems(@CurrentPrincipal() p: Principal): Promise<FeeItemDto[]> {
    return this.fees.listFeeItems(p);
  }

  @Post("fees/items")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  createItem(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(feeItemSchema)) body: z.infer<typeof feeItemSchema>,
  ) {
    return this.fees.createFeeItem(p, body);
  }

  @Patch("fees/items/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  updateItem(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(feeItemUpdateSchema)) body: z.infer<typeof feeItemUpdateSchema>,
  ) {
    return this.fees.updateFeeItem(p, id, body);
  }

  // --- invoices ---
  @Post("invoices")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  createInvoice(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(invoiceSchema)) body: z.infer<typeof invoiceSchema>,
  ) {
    return this.fees.createInvoice(p, body);
  }

  /** Receivables aging + collection summary (billing-wide staff). */
  /**
   * What each part of the school brought in — hostel, transport, library and
   * academic fees, separated, per currency.
   *
   * `fee.manage`, like the finance report it sits beside: this is revenue by
   * department, not a family's own bill.
   */
  @Get("fees/revenue-by-source")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  revenueBySource(
    @CurrentPrincipal() p: Principal,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ): Promise<FeeSourceReportDto[]> {
    return this.fees.revenueBySource(p, { from, to });
  }

  @Get("fees/reports")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  reports(@CurrentPrincipal() p: Principal): Promise<FeeReportDto> {
    return this.fees.financeReport(p);
  }

  /** Invoices, filtered and paged. `q` matches the reference — how staff actually
   *  look one up when a parent quotes it off their copy. */
  @Get("invoices")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  listInvoices(
    @CurrentPrincipal() p: Principal,
    @Query("studentId") studentId?: string,
    @Query("status") status?: string,
    @Query("q") q?: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ): Promise<InvoicePageDto> {
    // `/fees/disputes`, three hundred lines below in this same controller,
    // already refuses an unrecognised status: "a 400 that renders the
    // LOAD-FAILURE card — never 'No disputes recorded', which is a statement
    // about money a finance officer acts on". This DROPPED it to `undefined`,
    // so the filter was ignored and every invoice came back under whatever
    // label the user picked. Same reasoning, same module, opposite behaviour.
    const parsed = narrowStatus(status, INVOICE_STATUSES);
    const n = boundedInt(limit, { field: "limit" });
    // Every query value checked AT THE BOUNDARY: a search that is text of a
    // sane length with no control characters, and ids that are ids — a typo is
    // a 400 that says so, never something the database chokes on.
    const search = q?.trim() ?? "";
    if (search.length > INVOICE_SEARCH_MAX) throw new BadRequestException(`Search for at most ${INVOICE_SEARCH_MAX} characters.`);
    if ([...search].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) throw new BadRequestException("The search contains characters that are not text.");
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (studentId && !uuid.test(studentId)) throw new BadRequestException("studentId must be an id.");
    if (cursor && !uuid.test(cursor)) throw new BadRequestException("cursor must be an id.");
    return this.fees.listInvoices(p, {
      studentId,
      status: parsed,
      q: search || undefined,
      cursor,
      limit: n,
    }) as Promise<InvoicePageDto>;
  }

  /** Outstanding / collected / overdue over the caller's VISIBLE set — one SQL
   *  aggregate, never a sum of the page currently on screen. */
  @Get("invoices/summary")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  invoiceSummary(@CurrentPrincipal() p: Principal): Promise<InvoiceSummaryDto> {
    return this.fees.invoiceSummary(p);
  }

  @Get("invoices/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  getInvoice(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<InvoiceDetailDto> {
    return this.fees.getInvoice(p, id);
  }

  /** Issue many drafts at once — the batch end of a fee run. Declared BEFORE
   *  `invoices/:id/issue` so "issue-bulk" is never captured as an invoice id. */
  @Post("invoices/issue-bulk")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  issueBulk(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(issueBulkSchema)) body: z.infer<typeof issueBulkSchema>,
  ) {
    return this.fees.issueInvoices(p, body.ids);
  }

  @Post("invoices/:id/issue")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  issue(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.fees.issueInvoice(p, id);
  }

  @Post("invoices/:id/cancel")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  cancel(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.fees.cancelInvoice(p, id, body.reason);
  }

  // --- payments ---
  @Post("invoices/:id/payments")
  // Either opens the route; the service decides what a record-only holder
  // (the cashier) gets — always a pending payment, never a refund.
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE, FEES_PERMISSIONS.FEE_PAYMENT_RECORD)
  recordPayment(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(paymentSchema)) body: z.infer<typeof paymentSchema>,
  ) {
    return this.fees.recordPayment(p, id, body);
  }

  @Get("invoices/:id/payments")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  listPayments(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.fees.listPayments(p, id);
  }

  // --- maker-checker: the "checker" approves/rejects pending payments ---
  @Get("fees/payments/pending")
  @RequirePermission(FEES_PERMISSIONS.FEE_APPROVE)
  pending(
    @CurrentPrincipal() p: Principal,
    @Query("page") page?: string,
  ): Promise<PendingPaymentPageDto> {
    return this.fees.listPendingPayments(p, { page: pageNumber(page) });
  }

  @Post("payments/:id/approve")
  @RequirePermission(FEES_PERMISSIONS.FEE_APPROVE)
  approvePayment(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.fees.approvePayment(p, id);
  }

  @Post("payments/:id/reject")
  @RequirePermission(FEES_PERMISSIONS.FEE_APPROVE)
  rejectPayment(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.fees.rejectPayment(p, id);
  }
}
