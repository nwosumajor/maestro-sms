// =============================================================================
// Reconciliation cases — routes (finance stage 7d)
// =============================================================================
// Reading is `fee.reconcile.read` (the finance read tier, the auditor included;
// the service narrows to the finance read scope, 404 otherwise). Working a case
// — opening one, owning it, closing it, asking for a write-off — is
// `fee.reconcile.manage`. The WRITE-OFF itself is decided by a different
// `fee.approve` holder through Approvals; nothing here moves money.
// =============================================================================

import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { z } from "zod";
import {
  FEES_PERMISSIONS,
  MODULES,
  RECON_CASE_STATUSES,
  RECON_CASE_TYPES,
  RECON_RESOLUTIONS,
  type ReconAssigneeDto,
  type ReconCaseDetailDto,
  type ReconCaseDto,
  type ReconCasePageDto,
  type ReconSummaryDto,
} from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { narrowStatus, pageNumber } from "../common/status-filter";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ReconciliationCaseService } from "./reconciliation-case.service";

const openSchema = z.object({ paymentId: z.string().uuid() });
const assignSchema = z.object({ assigneeId: z.string().uuid().nullable() });
const resolveSchema = z.object({ resolution: z.enum(RECON_RESOLUTIONS), note: z.string().trim().min(5).max(1000) });
// `resolution` present: close a SHORTFALL case that way, decided by a second fee approver.
const writeOffSchema = z.object({ note: z.string().trim().min(5).max(500), resolution: z.enum(RECON_RESOLUTIONS).optional() });

@RequireModule(MODULES.FEES)
@Controller("fees/reconciliation")
export class ReconciliationCaseController {
  constructor(private readonly cases: ReconciliationCaseService) {}

  /** The dashboard: every open case by age, owner and money. */
  @Get("summary")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_READ)
  summary(@CurrentPrincipal() p: Principal): Promise<ReconSummaryDto> {
    return this.cases.summary(p);
  }

  @Get("cases")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_READ)
  list(
    @CurrentPrincipal() p: Principal,
    @Query("view") view?: string,
    @Query("status") status?: string,
    @Query("type") type?: string,
    @Query("assignee") assignee?: string,
    @Query("page") page?: string,
    @Query("year") year?: string,
  ): Promise<ReconCasePageDto> {
    return this.cases.list(p, {
      view: narrowStatus(view, ["open", "closed"] as const, "view"),
      status: narrowStatus(status, RECON_CASE_STATUSES),
      type: narrowStatus(type, RECON_CASE_TYPES, "type"),
      assignee: narrowStatus(assignee, ["me", "none"] as const, "assignee"),
      page: pageNumber(page),
      year: pageNumber(year, "year", 2100),
    });
  }

  /** Who a case can be given to. */
  @Get("assignees")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)
  assignees(@CurrentPrincipal() p: Principal): Promise<ReconAssigneeDto[]> {
    return this.cases.assignees(p);
  }

  @Get("cases/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_READ)
  detail(@CurrentPrincipal() p: Principal, @Param("id") id: string): Promise<ReconCaseDetailDto> {
    return this.cases.detail(p, id);
  }

  /** Open a case for a card payment no settlement has covered. */
  @Post("cases")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)
  open(@CurrentPrincipal() p: Principal, @Body(new ZodValidationPipe(openSchema)) body: z.infer<typeof openSchema>): Promise<ReconCaseDto> {
    return this.cases.openForUnsettledPayment(p, body.paymentId);
  }

  @Post("cases/:id/assign")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)
  assign(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Body(new ZodValidationPipe(assignSchema)) body: z.infer<typeof assignSchema>): Promise<ReconCaseDto> {
    return this.cases.assign(p, id, body.assigneeId);
  }

  @Post("cases/:id/resolve")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)
  resolve(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Body(new ZodValidationPipe(resolveSchema)) body: z.infer<typeof resolveSchema>): Promise<ReconCaseDto> {
    return this.cases.resolve(p, id, body.resolution, body.note);
  }

  /** Ask a DIFFERENT fee approver to write the case off (decided under Approvals). */
  @Post("cases/:id/write-off")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)
  writeOff(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Body(new ZodValidationPipe(writeOffSchema)) body: z.infer<typeof writeOffSchema>) {
    return this.cases.requestWriteOff(p, id, body.note, body.resolution ?? null);
  }
}
