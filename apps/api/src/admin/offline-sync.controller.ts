// GET /admin/offline-sync — the school's offline-sync report. See the service.
import { Controller, Get, Query } from "@nestjs/common";
import { z } from "zod";
import { ADMIN_PERMISSIONS, OFFLINE_SYNC_VIEWS, type OfflineSyncReportDto } from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import type { Principal } from "../integrity/integrity.foundation";
import { OfflineSyncService } from "./offline-sync.service";

const reportQuerySchema = z.object({
  view: z.enum(OFFLINE_SYNC_VIEWS).default("all"),
  userId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});

@Controller("admin")
export class OfflineSyncController {
  constructor(private readonly offlineSync: OfflineSyncService) {}

  @Get("offline-sync")
  @RequirePermission(ADMIN_PERMISSIONS.OFFLINE_SYNC_READ)
  report(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodValidationPipe(reportQuerySchema)) q: z.infer<typeof reportQuerySchema>,
  ): Promise<OfflineSyncReportDto> {
    return this.offlineSync.report(p, q);
  }
}
