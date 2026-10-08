import { Controller, Get, Param, Query } from "@nestjs/common";
import {
  BILLING_PERMISSIONS,
  OPERATOR_PERMISSIONS,
  type OperatorSchoolStoragePageDto,
  type SchoolStorageDto,
  type StorageSort,
  type StorageUsagePageDto,
} from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { StorageUsageService } from "./storage-usage.service";
import { narrowStatus, pageNumber } from "../common/status-filter";

const SORTS: readonly StorageSort[] = ["size", "perStudent"];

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
  platform(@Query("page") page?: string, @Query("sort") sort?: string): Promise<StorageUsagePageDto> {
    return this.usage.forPlatform(pageNumber(page), narrowStatus(sort, SORTS, "sort") ?? "size");
  }

  /** One school's storage for the operator's school page: its breakdown, per
   *  pupil against the platform's typical, cost against its price where the
   *  currencies match, and what removes each kind. Same gate as the ranking. */
  @Get("operator/schools/:id/storage")
  @RequirePermission(OPERATOR_PERMISSIONS.PLATFORM_TENANTS_READ)
  school(@Param("id") id: string): Promise<OperatorSchoolStoragePageDto> {
    return this.usage.forSchoolAsOperator(id);
  }
}
