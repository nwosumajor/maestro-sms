// =============================================================================
// Standing discounts — routes (finance stage 3). Reads: `fee.read` + the
// finance read scope (service, 404 otherwise). Requests and the ways out:
// `fee.manage`. Approval is NOT here — it is the workflow inbox (`fee.approve`,
// a different person, engine-enforced).
// =============================================================================

import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { z } from "zod";
import {
  FEES_PERMISSIONS,
  MODULES,
  STUDENT_DISCOUNT_STATUSES,
  STUDENT_DISCOUNT_TYPES,
  type DiscountPupilSearchDto,
  type StudentDiscountDto,
  type StudentDiscountOptionsDto,
  type StudentDiscountPageDto,
} from "@sms/types";
import { narrowStatus, pageNumber } from "../common/status-filter";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { FeeDiscountService } from "./fee-discount.service";

const requestSchema = z.object({
  studentId: z.string().uuid(),
  discountType: z.enum(STUDENT_DISCOUNT_TYPES),
  amountMinor: z.number().int().min(1).max(10_000_000_000).nullish(),
  percentBp: z.number().int().min(1).max(10_000).nullish(),
  maxAmountMinor: z.number().int().min(1).max(10_000_000_000).nullish(),
  categoryId: z.string().uuid().nullish(),
  sessionId: z.string().uuid(),
  termId: z.string().uuid().nullish(),
  reason: z.string().trim().min(3).max(500),
  staffUserId: z.string().uuid().nullish(),
});
const reasonSchema = z.object({ reason: z.string().trim().min(3).max(500) });

@RequireModule(MODULES.FEES)
@Controller("fees/discounts")
export class FeeDiscountController {
  constructor(private readonly discounts: FeeDiscountService) {}

  @Get()
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  list(
    @CurrentPrincipal() p: Principal,
    @Query("status") status?: string,
    @Query("q") q?: string,
    @Query("studentId") studentId?: string,
    @Query("page") page?: string,
  ): Promise<StudentDiscountPageDto> {
    return this.discounts.list(p, {
      status: narrowStatus(status, STUDENT_DISCOUNT_STATUSES),
      q: q?.slice(0, 100),
      studentId: studentId && z.string().uuid().safeParse(studentId).success ? studentId : undefined,
      page: pageNumber(page),
    });
  }

  @Get("options")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  options(@CurrentPrincipal() p: Principal): Promise<StudentDiscountOptionsDto> {
    return this.discounts.options(p);
  }

  /** The request form's pupil picker — searched, capped, with the total. */
  @Get("pupils")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  pupils(@CurrentPrincipal() p: Principal, @Query("q") q?: string): Promise<DiscountPupilSearchDto> {
    return this.discounts.searchPupils(p, (q ?? "").slice(0, 100));
  }

  @Post()
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  request(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodValidationPipe(requestSchema)) body: z.infer<typeof requestSchema>,
  ): Promise<StudentDiscountDto> {
    return this.discounts.request(p, body);
  }

  /** Withdraw a request the approver sent back for revision. */
  @Post(":id/withdraw")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  withdraw(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reasonSchema)) body: z.infer<typeof reasonSchema>,
  ): Promise<StudentDiscountDto> {
    return this.discounts.withdraw(p, id, body.reason);
  }

  /** End an active discount — it stops applying to bills generated after now. */
  @Post(":id/end")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE)
  end(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reasonSchema)) body: z.infer<typeof reasonSchema>,
  ): Promise<StudentDiscountDto> {
    return this.discounts.end(p, id, body.reason);
  }
}
