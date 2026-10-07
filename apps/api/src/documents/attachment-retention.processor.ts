import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { AttachmentRetentionService, type AttachmentRetentionResult } from "./attachment-retention.service";
import { ATTACHMENT_RETENTION_JOB, ATTACHMENT_RETENTION_QUEUE } from "./attachment-retention.constants";

@Processor(ATTACHMENT_RETENTION_QUEUE)
export class AttachmentRetentionProcessor extends WorkerHost {
  private readonly logger = new Logger(AttachmentRetentionProcessor.name);

  constructor(
    private readonly retention: AttachmentRetentionService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<AttachmentRetentionResult> {
    return this.runs.record("workflow.attachmentRetention", "SCHEDULE", async () => {
      if (job.name !== ATTACHMENT_RETENTION_JOB) return { removed: 0, vaultCopiesRemoved: 0, failed: 0, backlog: 0 };
      const result = await this.retention.sweep("SCHEDULED");
      this.logger.log(
        result.skipped
          ? "Approval-attachment retention: SKIPPED (no privileged DB)."
          : `Approval-attachment retention: ${result.removed} removed, ${result.failed} deferred, ${result.backlog} queued.`,
      );
      return result;
    });
  }
}
