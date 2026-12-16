import { Module } from "@nestjs/common";
import { AdminController } from "./admin.controller";
import { AdminService } from "./admin.service";
import { StudentImportService } from "./student-import.service";
import { OfflineSyncController } from "./offline-sync.controller";
import { OfflineSyncService } from "./offline-sync.service";
import { WorkflowModule } from "../workflow/workflow.module";
import { SisModule } from "../sis/sis.module";

@Module({
  imports: [WorkflowModule, SisModule],
  controllers: [AdminController, OfflineSyncController],
  providers: [AdminService, StudentImportService, OfflineSyncService],
  exports: [AdminService, StudentImportService],
})
export class AdminModule {}
