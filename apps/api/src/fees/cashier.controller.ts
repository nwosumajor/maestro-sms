import { Controller, Get, Query } from "@nestjs/common";
import { FEES_PERMISSIONS, MODULES, type CashierDayDto } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { CashierService } from "./cashier.service";

/** The cash desk (finance stage 6c). */
@RequireModule(MODULES.FEES)
@Controller("fees")
export class CashierController {
  constructor(private readonly cashier: CashierService) {}

  /** A desk's end of day: what one person keyed on one school day. Opened by
   *  fee.read and narrowed by the service — the finance read scope only (404
   *  otherwise), and a cashier to their OWN till. */
  @Get("cashier/day")
  @RequirePermission(FEES_PERMISSIONS.FEE_READ)
  day(
    @CurrentPrincipal() p: Principal,
    @Query("date") date?: string,
    @Query("recorderId") recorderId?: string,
  ): Promise<CashierDayDto> {
    return this.cashier.day(p, { date, recorderId });
  }

  /** Find a pupil to take a payment for — searched, capped, with a total. */
  @Get("pupils/search")
  @RequirePermission(FEES_PERMISSIONS.FEE_MANAGE, FEES_PERMISSIONS.FEE_PAYMENT_RECORD)
  searchPupils(@CurrentPrincipal() p: Principal, @Query("q") q = ""): Promise<{ items: Array<{ id: string; name: string }>; total: number }> {
    return this.cashier.searchPupils(p, q);
  }
}
