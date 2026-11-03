import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { MaintenanceModule } from "../maintenance/maintenance.module";
import { PrivilegedDatabaseModule } from "../common/privileged-database.module";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { RETENTION_DATABASE } from "../integrity/integrity.constants";
import { RECORDING_RETENTION_QUEUE } from "./recording-retention.constants";
import { RecordingRetentionService } from "./recording-retention.service";
import { RecordingRetentionScheduler } from "./recording-retention.scheduler";
import { RecordingRetentionProcessor } from "./recording-retention.processor";
import { LMS_REMINDER_QUEUE } from "./lms-reminder.constants";
import { LmsReminderService } from "./lms-reminder.service";
import { LmsReminderScheduler } from "./lms-reminder.scheduler";
import { LmsReminderProcessor } from "./lms-reminder.processor";
import { LmsPolicyService } from "./lms-policy.service";
import { LmsController } from "./lms.controller";
import { StudentExitService } from './student-exit.service';
import { LmsService } from "./lms.service";
import { SyllabusService } from "./syllabus.service";
import { PromotionService } from "./promotion.service";
import { AcademicService } from "./academic.service";
import { LmsContentController } from "./lms-content.controller";
import { LmsContentService } from "./lms-content.service";
import { WorkflowModule } from "../workflow/workflow.module";
import { NotificationModule } from "../notifications/notification.module";
import { GradebookModule } from "../gradebook/gradebook.module";
import { STORAGE_PROVIDER, StubStorageProvider } from "../documents/storage.provider";
import { S3StorageProvider } from "../documents/s3-storage.provider";
import { ACADEMIC_PROGRESSION_QUEUE } from "./progression/academic-progression.constants";
import { AcademicProgressionService } from "./progression/academic-progression.service";
import { AcademicProgressionScheduler } from "./progression/academic-progression.scheduler";
import { AcademicProgressionProcessor } from "./progression/academic-progression.processor";
import { AcademicProgressionController } from "./progression/academic-progression.controller";
import { usingS3 } from "../documents/storage-provider.config";

// Depends on the global FoundationModule (TENANT_DATABASE, AUDIT_LOG_SERVICE,
// auth guard). Imports WorkflowModule for approval-gated content publication, and
// binds the same pluggable StorageProvider as the Document Vault for PDF uploads
// (STORAGE_PROVIDER=s3 -> real presigner; otherwise the local stub). GradebookModule
// gives LmsContentService the TermResultService so a subject teacher can pull
// aggregated LMS scores into the report card's CA component (one-way dep, no cycle).
@Module({
  imports: [
    WorkflowModule,
    NotificationModule,
    GradebookModule,
    BullModule.registerQueue({ name: ACADEMIC_PROGRESSION_QUEUE }),
    BullModule.registerQueue({ name: RECORDING_RETENTION_QUEUE }),
    BullModule.registerQueue({ name: LMS_REMINDER_QUEUE }),
    // The recording purge crosses tenants and writes to a bucket, so it needs
    // the privileged client and the job-runs recorder — the same two the other
    // fleet sweeps take.
    MaintenanceModule,
    PrivilegedDatabaseModule,
  ],
  controllers: [LmsController, LmsContentController, AcademicProgressionController],
  providers: [StudentExitService, SyllabusService, 
    LmsService,
    PromotionService,
    AcademicService,
    LmsContentService,
    AcademicProgressionService,
    AcademicProgressionScheduler,
    AcademicProgressionProcessor,
    RecordingRetentionService,
    RecordingRetentionScheduler,
    RecordingRetentionProcessor,
    LmsReminderService,
    LmsReminderScheduler,
    LmsReminderProcessor,
    LmsPolicyService,
    { provide: RETENTION_DATABASE, useExisting: PrivilegedDatabaseService },
    {
      provide: STORAGE_PROVIDER,
      useClass:
        usingS3() ? S3StorageProvider : StubStorageProvider,
    },
  ],
  exports: [LmsService],
})
export class LmsModule {}
