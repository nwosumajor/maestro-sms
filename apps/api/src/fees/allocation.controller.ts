// =============================================================================
// Allocations — routes (finance stage 5b)
// =============================================================================
// Recording ONE payment across a pupil's invoices, reading a payment and where
// its money went, and asking for money to be MOVED between invoices. Reads and
// recording are the finance office (the service narrows to the finance read
// scope, 404 otherwise); a move is `fee.manage` and is decided in the workflow
// inbox by a DIFFERENT fee approver — never here. Cancelling an invoice that
// holds money stays on `POST /invoices/:id/cancel`, which raises the approval.
// =============================================================================

import { Body, Controller, Get, Param, Post, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import {
  FEES_PERMISSIONS,
  MODULES,
  PAYMENT_METHODS,
  type PaymentDetailDto,
  type PaymentEvidenceDto,
  type StatementDto,
  type RecordAcrossResultDto,
  type StudentOpenInvoicesDto,
} from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { FeesService } from "./fees.service";
import { AllocationService } from "./allocation.service";
import { ReceiptService } from "./receipt.service";
import { PaymentEvidenceService } from "./payment-evidence.service";
import { StatementService } from "./statement.service";
import { safeFilename } from "../documents/safe-content-type";

const uuid = z.string().uuid();
const acrossSchema = z.object({
  amountMinor: z.number().int().min(1).max(10_000_000_000),
  currency: z.string().regex(/^[A-Z]{3}$/),
  method: z.enum(PAYMENT_METHODS),
  reference: z.string().max(128).nullish(),
  note: z.string().max(500).nullish(),
  paidAt: z.string().datetime().optional(),
  /** Chosen invoices, in the order chosen; omitted = oldest due first. */
  invoiceIds: z.array(uuid).max(50).nullish(),
  /** The recorder's explicit yes to keeping any excess as the pupil's credit. */
  excessToCredit: z.boolean().optional(),
  /** Confirms a different payment from the earlier one with the same reference (6c). */
  confirmDuplicateReference: z.boolean().optional(),
});
const reallocateSchema = z.object({
  fromInvoiceId: uuid,
  toInvoiceId: uuid,
  amountMinor: z.number().int().min(1).max(10_000_000_000),
  reason: z.string().trim().min(3).max(500),
});
const evidencePresignSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  contentType: z.string().min(1).max(100),
  sizeBytes: z.number().int().min(1),
});
const evidenceConfirmSchema = z.object({ key: z.string().min(1).max(500), fileName: z.string().trim().min(1).max(200) });
const receiptVoidSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  /** True: a replacement receipt (new number and code) is issued on approval. */
  reissue: z.boolean(),
});

@RequireModule(MODULES.FEES)
@Controller()
export class AllocationController {
  constructor(
    private readonly fees: FeesService,
    private readonly allocation: AllocationService,
    private readonly receipts: ReceiptService,
    private readonly evidence: PaymentEvidenceService,
    private readonly statements: StatementService,
  ) {}

  /** A pupil's account statement (stage 6d): per currency, opening, running and
   *  closing balance over `from`..`to` (school days). The finance read scope,
   *  the pupil and their guardians — 404 for anyone else. */
  @Get("students/:id/statement")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  statement(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ): Promise<StatementDto> {
    return this.statements.statement(p, id, { from, to });
  }

  @Get("students/:id/statement.pdf")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  async statementPdf(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { buffer, filename } = await this.statements.statementPdf(p, id, { from, to });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(filename)}"`);
    res.send(buffer);
  }

  /** Proof of payment (stage 6c): presign -> PUT -> confirm, the bytes read on
   *  confirm. Adding it: the office, or the cashier who keyed the payment. */
  @Post("payments/:id/evidence/presign")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE, FEES_PERMISSIONS.FEE_PAYMENT_RECORD)
  presignEvidence(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(evidencePresignSchema)) body: z.infer<typeof evidencePresignSchema>,
  ): Promise<{ url: string; key: string }> {
    return this.evidence.presign(p, id, body);
  }

  @Post("payments/:id/evidence/confirm")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE, FEES_PERMISSIONS.FEE_PAYMENT_RECORD)
  confirmEvidence(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(evidenceConfirmSchema)) body: z.infer<typeof evidenceConfirmSchema>,
  ): Promise<PaymentEvidenceDto[]> {
    return this.evidence.confirm(p, id, body);
  }

  /** Open one piece — the finance read scope; audited. */
  @Get("payments/:id/evidence/:evidenceId")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  openEvidence(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Param("evidenceId") evidenceId: string): Promise<{ url: string }> {
    return this.evidence.open(p, id, evidenceId);
  }

  /** Ask to void a receipt — with or without a replacement (stage 6b). A
   *  DIFFERENT fee approver decides it under Approvals; nothing changes until then. */
  @Post("receipts/:id/void")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  voidReceipt(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(receiptVoidSchema)) body: z.infer<typeof receiptVoidSchema>,
  ): Promise<{ pendingApproval: true; requestId: string }> {
    return this.receipts.requestVoid(p, id, body);
  }

  @Get("students/:id/open-invoices")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE, FEES_PERMISSIONS.FEE_PAYMENT_RECORD)
  openInvoices(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<StudentOpenInvoicesDto> {
    return this.fees.openInvoicesFor(p, id);
  }

  /** Either opens the route; a record-only holder's payment always waits. */
  @Post("students/:id/payments")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE, FEES_PERMISSIONS.FEE_PAYMENT_RECORD)
  recordAcross(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(acrossSchema)) body: z.infer<typeof acrossSchema>,
  ): Promise<RecordAcrossResultDto> {
    return this.fees.recordPaymentAcross(p, id, body);
  }

  @Get("payments/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  payment(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<PaymentDetailDto> {
    return this.allocation.paymentDetail(p, id);
  }

  @Post("payments/:id/reallocate")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  reallocate(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reallocateSchema)) body: z.infer<typeof reallocateSchema>,
  ): Promise<{ pendingApproval: true; requestId: string }> {
    return this.allocation.requestReallocation(p, id, body);
  }
}
