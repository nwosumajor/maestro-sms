import { Module } from "@nestjs/common";
import { WorkflowController } from "./workflow.controller";
import { WorkflowService } from "./workflow.service";
import { WorkflowHooksService } from "./workflow-hooks.service";
import { NotificationModule } from "../notifications/notification.module";
import { STORAGE_PROVIDER, StubStorageProvider } from "../documents/storage.provider";
import { S3StorageProvider } from "../documents/s3-storage.provider";
import { usingS3 } from "../documents/storage-provider.config";

// NotificationModule: the engine tells whoever must act next. SAFE — Notification
// imports only BullModule and PaymentsModule, and neither reaches Workflow, so
// this cannot close a cycle. A cycle here would stop Nest booting rather than
// fail a test, which is why the boot is checked as well as the suite.
@Module({
  imports: [NotificationModule],
  controllers: [WorkflowController],
  providers: [
    WorkflowService,
    WorkflowHooksService,
    // Approval-request attachments. Same per-module binding as Discipline/LMS:
    // STORAGE_PROVIDER=s3 binds the real presigner, else the local stub.
    { provide: STORAGE_PROVIDER, useClass: usingS3() ? S3StorageProvider : StubStorageProvider },
  ],
  // WorkflowHooksService is exported so reactor modules (e.g. HR leave) can
  // register a finalized-handler without the engine depending on them.
  exports: [WorkflowService, WorkflowHooksService],
})
export class WorkflowModule {}
