// =============================================================================
// The finance reports — routes (plan §12, stage 8d)
// =============================================================================
// `fee.report.read` — the finance office, the auditor and the board. The
// service narrows to the billing-wide read scope (404 otherwise): these are
// school-wide figures, and a family reads its own statement instead.
// The CSV streams, chunk by chunk, from the same query as the screen.
// =============================================================================

import { Controller, Get, Param, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { FEES_PERMISSIONS, MODULES, type FinanceReportPageDto } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { pageNumber } from "../common/status-filter";
import { safeFilename } from "../documents/safe-content-type";
import { FinanceReportsService } from "./finance-reports.service";

@RequireModule(MODULES.FEES)
@Controller("fees/finance-reports")
export class FinanceReportsController {
  constructor(private readonly reports: FinanceReportsService) {}

  @Get(":key")
  @RequirePermission(FEES_PERMISSIONS.FEE_REPORT_READ)
  page(
    @CurrentPrincipal() p: Principal,
    @Param("key") key: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("termId") termId?: string,
    @Query("page") page?: string,
  ): Promise<FinanceReportPageDto> {
    return this.reports.page(p, key, { from, to, termId, page: pageNumber(page) });
  }

  @Get(":key/export.csv")
  @RequirePermission(FEES_PERMISSIONS.FEE_REPORT_READ)
  async csv(
    @CurrentPrincipal() p: Principal,
    @Param("key") key: string,
    @Res() res: Response,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("termId") termId?: string,
  ): Promise<void> {
    const rows = this.reports.csv(p, key, { from, to, termId });
    // The FIRST chunk is read before any header goes out, so a refusal (an
    // unknown report, a period too large) is still an ordinary error response.
    const first = await rows.next();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(`${key}${from ? `-${from}` : ""}${to ? `-to-${to}` : ""}.csv`)}"`);
    if (!first.done) res.write(first.value);
    for await (const chunk of rows) res.write(chunk);
    res.end();
  }
}
