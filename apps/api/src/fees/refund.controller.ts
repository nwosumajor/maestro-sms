// =============================================================================
// Refund requests — routes (finance stage 7a)
// =============================================================================
// Reading is the finance office (the service narrows to the finance read
// scope, 404 otherwise). Requesting is `fee.refund.request`; DECIDING is never
// here — it is the workflow inbox, a different `fee.approve` holder. Sending the
// money is `fee.refund.process`. Cancelling an approved or failed refund is
// either of the two.
// =============================================================================

import { RequireStepUp } from "../auth/require-stepup.decorator";
import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { z } from "zod";
import {
  FEES_PERMISSIONS,
  MODULES,
  REFUND_DESTINATIONS,
  REFUND_PAYOUT_METHODS,
  REFUND_STATUSES,
  type PaymentRefundsDto,
  type RefundQueuePageDto,
  type RefundRequestDto,
} from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { RefundService } from "./refund.service";
import { narrowStatus, pageNumber } from "../common/status-filter";
import { JobRunsService } from "../maintenance/job-runs.service";

const requestSchema = z.object({
  invoiceId: z.string().uuid().optional(),
  destinationType: z.enum(REFUND_DESTINATIONS).optional(),
  amountMinor: z.number().int().min(1).max(10_000_000_000),
  reason: z.string().trim().min(3).max(500),
  destination: z.string().trim().max(200).optional(),
  idempotencyKey: z.string().trim().min(8).max(100),
});
const payoutSchema = z.object({
  method: z.enum(REFUND_PAYOUT_METHODS),
  reference: z.string().trim().min(2).max(120),
});
const cancelSchema = z.object({ reason: z.string().trim().min(3).max(500) });

@RequireModule(MODULES.FEES)
@Controller()
export class RefundController {
  constructor(
    private readonly refunds: RefundService,
    private readonly jobRuns: JobRunsService,
  ) {}

  /** What may still be refunded of a payment, per invoice, and every refund of it. */
  @Get("payments/:id/refunds")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  paymentRefunds(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<PaymentRefundsDto> {
    return this.refunds.paymentRefunds(p, id);
  }

  @Post("payments/:id/refunds")
  @RequirePermission(FEES_PERMISSIONS.FEE_REFUND_REQUEST)
  request(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(requestSchema)) body: z.infer<typeof requestSchema>,
  ) {
    return this.refunds.request(p, id, body);
  }

  /** The refunds queue, one status at a time, oldest first; counted. */
  @Get("fees/refunds")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  queue(@CurrentPrincipal() p: Principal, @Query("status") status?: string, @Query("page") page?: string): Promise<RefundQueuePageDto> {
    return this.refunds.queue(p, { status: narrowStatus(status, REFUND_STATUSES), page: pageNumber(page) });
  }

  /** The school has paid it out by hand: how, and the reference that proves it. */
  @Post("fees/refunds/:id/payout")
  @RequirePermission(FEES_PERMISSIONS.FEE_REFUND_PROCESS)
  // Cash leaves: a fresh re-authentication, as every other money mutation asks —
  // a stolen session alone must not be enough to pay a refund out.
  @RequireStepUp()
  payout(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(payoutSchema)) body: z.infer<typeof payoutSchema>,
  ): Promise<RefundRequestDto> {
    return this.refunds.recordPayout(p, id, body);
  }

  /** Send an approved card refund back through the provider that took it. */
  @Post("fees/refunds/:id/send")
  @RequirePermission(FEES_PERMISSIONS.FEE_REFUND_PROCESS)
  @RequireStepUp()
  send(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<RefundRequestDto> {
    return this.refunds.send(p, id);
  }

  /** Ask the provider what became of a card refund that is in flight. */
  @Post("fees/refunds/:id/check")
  @RequirePermission(FEES_PERMISSIONS.FEE_REFUND_PROCESS)
  check(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<RefundRequestDto> {
    return this.refunds.check(p, id);
  }

  /** The hourly fleet sweep, on demand — a PLATFORM act (it reads every school's
   *  refunds in flight), gated like reconciliation and mobile-money recovery. */
  @Post("fees/refunds/recovery/run")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  recover() {
    return this.jobRuns.record("fees.refundRecovery", "MANUAL", () => this.refunds.recoverProcessing("MANUAL"));
  }

  @Post("fees/refunds/:id/cancel")
  @RequirePermission(FEES_PERMISSIONS.FEE_REFUND_REQUEST, FEES_PERMISSIONS.FEE_REFUND_PROCESS)
  cancel(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ): Promise<RefundRequestDto> {
    return this.refunds.cancel(p, id, body);
  }
}
