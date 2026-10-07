import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { AbandonedUploadService, type AbandonedUploadResult } from "./abandoned-upload.service";
import { ABANDONED_UPLOAD_JOB, ABANDONED_UPLOAD_QUEUE } from "./abandoned-upload.constants";

@Processor(ABANDONED_UPLOAD_QUEUE)
export class AbandonedUploadProcessor extends WorkerHost {
  private readonly logger = new Logger(AbandonedUploadProcessor.name);

  constructor(
    private readonly uploads: AbandonedUploadService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<AbandonedUploadResult> {
    return this.runs.record("documents.abandonedUploads", "SCHEDULE", async () => {
      if (job.name !== ABANDONED_UPLOAD_JOB) return { removed: 0, keptReferenced: 0, failed: 0, backlog: 0 };
      const result = await this.uploads.sweep("SCHEDULED");
      this.logger.log(
        result.skipped
          ? "Abandoned uploads: SKIPPED (no privileged DB)."
          : `Abandoned uploads: ${result.removed} removed, ${result.failed} deferred, ${result.backlog} queued.`,
      );
      return result;
    });
  }
}
