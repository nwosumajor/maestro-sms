// =============================================================================
// The webhook inbox — operator routes (finance stage 4). Cross-tenant, so
// gated on `fee.reconcile.run` (super_admin only), like the reconciliation
// sweep beside it. Untagged by module: the platform's own org is not a school
// on a plan.
// =============================================================================

import { Controller, Get, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { FEES_PERMISSIONS, GATEWAY_EVENT_STATUSES, type GatewayEventPageDto, type GatewayEventRowDto } from "@sms/types";
import { narrowStatus, pageNumber } from "../common/status-filter";
import { RequirePermission } from "../auth/require-permission.decorator";
import { RequireStepUp } from "../auth/require-stepup.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { GatewayInboxService } from "./gateway-inbox.service";

@Controller("operator/gateway-events")
export class GatewayInboxController {
  constructor(private readonly inbox: GatewayInboxService) {}

  /** Deliveries needing attention (FAILED or stuck) by default, oldest first. */
  @Get()
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  list(
    @Query("status") status?: string,
    @Query("gateway") gateway?: string,
    @Query("page") page?: string,
  ): Promise<GatewayEventPageDto> {
    return this.inbox.list({
      status: narrowStatus(status, [...GATEWAY_EVENT_STATUSES, "ATTENTION"] as const),
      gateway: narrowStatus(gateway, ["PAYSTACK", "STRIPE", "MPESA", "MTN_MOMO", "AIRTEL"] as const, "gateway"),
      page: pageNumber(page),
    });
  }

  /** Re-dispatch a FAILED (or stuck) delivery through the webhook's own dispatcher. */
  // Step-up, like correcting a ledger label on the same permission: a replay
  // can POST A PAYMENT, and it is the platform owner's hand on a school's money.
  @Post(":id/replay")
  @RequirePermission(FEES_PERMISSIONS.FEE_RECONCILE_RUN)
  @RequireStepUp()
  replay(@CurrentPrincipal() p: Principal, @Param("id", new ParseUUIDPipe()) id: string): Promise<GatewayEventRowDto> {
    return this.inbox.replay(p, id);
  }
}
