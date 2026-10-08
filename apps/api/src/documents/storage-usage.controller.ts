import { Controller, Get, Query } from "@nestjs/common";
import { BILLING_PERMISSIONS, OPERATOR_PERMISSIONS, type SchoolStorageDto, type StorageUsagePageDto } from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { StorageUsageService } from "./storage-usage.service";
import { pageNumber } from "../common/status-filter";

/**
 * How much a school stores. Always on (no module gate), like billing: it is a
 * fact about what the school's subscription carries, not a product feature.
 */
@Controller()
export class StorageUsageController {
  constructor(private readonly usage: StorageUsageService) {}

  /** The caller's own school — leadership who already read the bill. */
  @Get("billing/storage")
  @RequirePermission(BILLING_PERMISSIONS.BILLING_READ)
  mine(@CurrentPrincipal() p: Principal): Promise<SchoolStorageDto> {
    return this.usage.forMySchool(p);
  }

  /** Every school, largest first. Sizes and counts only — no file names, no
   *  people — so the tenant-read baseline is the right gate. */
  @Get("operator/storage")
  @RequirePermission(OPERATOR_PERMISSIONS.PLATFORM_TENANTS_READ)
  platform(@Query("page") page?: string): Promise<StorageUsagePageDto> {
    return this.usage.forPlatform(pageNumber(page));
  }
}
