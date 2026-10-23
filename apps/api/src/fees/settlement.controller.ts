// =============================================================================
// Settlements — routes (finance stage 7c)
// =============================================================================
// Reading is `fee.reconcile.read` (the finance read tier, the auditor included;
// the service narrows to the finance read scope, 404 otherwise). Importing and
// re-matching are `fee.reconcile.manage`: they record what a provider reports
// and compare it with the ledger, and move no money.
//
// The import takes the CSV as the request body itself (`text/csv` or
// `text/plain`): a 20,000-line file is over a megabyte, and the JSON limit stays
// at its default for every other route. Only THIS route has a text parser, with
// its own ceiling (FeesModule.configure).
// =============================================================================

import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import {
  FEES_PERMISSIONS,
  MODULES,
  SETTLEMENT_MATCH_STATUSES,
  type SettlementDetailDto,
  type SettlementImportResultDto,
  type SettlementPageDto,
  type UnsettledPaymentPageDto,
} from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { narrowStatus, pageNumber } from "../common/status-filter";
import { SETTLEMENT_FILE_MAX_BYTES, SettlementImportService } from "./settlement-import.service";
import { SettlementSyncService } from "./settlement-sync.service";
import { JobRunsService } from "../maintenance/job-runs.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { z } from "zod";

/** The file itself: the route's text parser gives a string; a JSON body, or no
 *  body, is not a settlement file and is refused here, at the boundary. */
const fileSchema = z.string({ invalid_type_error: "Send the settlement file itself as the body (Content-Type: text/csv)." }).min(1).max(SETTLEMENT_FILE_MAX_BYTES);

@RequireModule(MODULES.FEES)
@Controller()
export class SettlementController {
  constructor(
    private readonly settlements: SettlementImportService,
    private readonly sync: SettlementSyncService,
    private readonly jobRuns: JobRunsService,
  ) {}

  /** Card payments the provider has not yet been seen to settle (stage 7c). */
  @Get("fees/settlements/unsettled")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_READ)
  unsettled(@CurrentPrincipal() p: Principal, @Query("page") page?: string): Promise<UnsettledPaymentPageDto> {
    return this.settlements.unsettled(p, { page: pageNumber(page) });
  }

  /** The daily pull, on demand — a PLATFORM act (it reads every school's
   *  settlements), gated like reconciliation. `days` reaches back up to 90. */
  @Post("fees/settlements/sync/run")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  runSync(@Query("days") days?: string) {
    const n = pageNumber(days, "days", 90);
    return this.jobRuns.record("fees.settlementSync", "MANUAL", () => this.sync.sync("MANUAL", { fromDays: n }));
  }

  @Get("fees/settlements")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_READ)
  list(@CurrentPrincipal() p: Principal, @Query("page") page?: string): Promise<SettlementPageDto> {
    return this.settlements.list(p, { page: pageNumber(page) });
  }

  @Get("fees/settlements/:id")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_READ)
  detail(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Query("status") status?: string,
    @Query("page") page?: string,
  ): Promise<SettlementDetailDto> {
    return this.settlements.detail(p, id, { status: narrowStatus(status, SETTLEMENT_MATCH_STATUSES), page: pageNumber(page) });
  }

  /** A settlement file in the platform's template, as the body. */
  @Post("fees/settlements/import")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)
  import(
    @CurrentPrincipal() p: Principal,
    @Query("provider") provider: string,
    @Query("fileName") fileName: string | undefined,
    @Body(new ZodValidationPipe(fileSchema)) body: string,
  ): Promise<SettlementImportResultDto> {
    return this.settlements.importCsv(p, { provider: provider ?? "", fileName, content: body });
  }

  /** Match a settlement's unexplained lines again, after the ledger moved. */
  @Post("fees/settlements/:id/rematch")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_MANAGE)
  rematch(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    return this.settlements.rematch(p, id);
  }
}
