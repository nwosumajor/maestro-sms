// =============================================================================
// Held settlements — the PLATFORM operator's view (finance stage 7c)
// =============================================================================
// A settlement the daily pull refused may name OTHER schools' charges, so it is
// never a school's to read. Platform permission only (`fee.reconcile.run`, the
// same as the fleet reconciliation it sits beside); no module gate — the
// operator console is always on.
// =============================================================================

import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { FEES_PERMISSIONS, type SettlementHoldPageDto } from "@sms/types";
import { pageNumber } from "../common/status-filter";
import { RequirePermission } from "../auth/require-permission.decorator";
import { RequireStepUp } from "../auth/require-stepup.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { SettlementSyncService } from "./settlement-sync.service";

const resolveSchema = z.object({ note: z.string().trim().min(3).max(500) });

@Controller("operator/settlement-holds")
export class SettlementHoldController {
  constructor(private readonly sync: SettlementSyncService) {}

  /** Open holds, oldest first; or resolved ones, newest first (`?resolved=1`). Paged and counted. */
  @Get()
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  list(@Query("resolved") resolved?: string, @Query("page") page?: string): Promise<SettlementHoldPageDto> {
    return this.sync.listHolds({ open: resolved !== "1", page: pageNumber(page) });
  }

  /** The cause is fixed: the next pull tries the settlement again. */
  @Post(":id/resolve")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  // Releasing a hold decides that a settlement's charges may enter a school's
  // books on the next pull — re-authenticated, like the gateway replay beside it.
  @RequireStepUp()
  resolve(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Body(new ZodValidationPipe(resolveSchema)) body: z.infer<typeof resolveSchema>) {
    return this.sync.resolveHold(p, id, body.note);
  }
}
