// =============================================================================
// A family's question about a bill or a payment — routes (finance stage 8c)
// =============================================================================
// `fee.read` opens every route — a family holds it, and so does the finance
// office. WHO may do what is the service's relationship scope: a family about
// their own child's money, the office (fee.manage) answering. 404 otherwise.
// =============================================================================

import { BadRequestException, Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { FEES_PERMISSIONS, FEE_QUERY_CATEGORIES, FEE_QUERY_MESSAGE_MAX, MODULES, type FeeQueryDetailDto, type FeeQueryDto, type FeeQueryPageDto } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { narrowStatus, pageNumber } from "../common/status-filter";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { FeeQueryService } from "./fee-query.service";

const raiseSchema = z
  .object({
    studentId: z.string().uuid().optional(),
    invoiceId: z.string().uuid().optional(),
    paymentId: z.string().uuid().optional(),
    category: z.enum(FEE_QUERY_CATEGORIES),
    message: z.string().trim().min(5).max(FEE_QUERY_MESSAGE_MAX),
  })
  .refine((b) => b.studentId || b.invoiceId || b.paymentId, { message: "Say which child, bill or payment this is about." });
const replySchema = z.object({ message: z.string().trim().min(1).max(FEE_QUERY_MESSAGE_MAX) });

@RequireModule(MODULES.FEES)
@Controller("fees/queries")
export class FeeQueryController {
  constructor(private readonly queries: FeeQueryService) {}

  @Post()
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  raise(@CurrentPrincipal() p: Principal, @Body(new ZodValidationPipe(raiseSchema)) body: z.infer<typeof raiseSchema>): Promise<FeeQueryDto> {
    return this.queries.raise(p, body);
  }

  @Get()
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  list(@CurrentPrincipal() p: Principal, @Query("view") view?: string, @Query("page") page?: string, @Query("year") year?: string): Promise<FeeQueryPageDto> {
    const y = pageNumber(year, "year", 2100);
    if (y !== undefined && y < 2000) throw new BadRequestException("year must be between 2000 and 2100");
    return this.queries.list(p, { view: narrowStatus(view, ["open", "closed"] as const, "view"), page: pageNumber(page), year: y });
  }

  @Get(":id")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  detail(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeQueryDetailDto> {
    return this.queries.detail(p, id);
  }

  @Post(":id/reply")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  reply(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Body(new ZodValidationPipe(replySchema)) body: z.infer<typeof replySchema>): Promise<FeeQueryDto> {
    return this.queries.reply(p, id, body.message);
  }

  @Post(":id/close")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  close(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<FeeQueryDto> {
    return this.queries.close(p, id);
  }
}
