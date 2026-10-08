import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { CvRetentionService, type CvRetentionResult } from "./cv-retention.service";
import { CV_RETENTION_JOB, CV_RETENTION_QUEUE } from "./cv-retention.constants";

@Processor(CV_RETENTION_QUEUE)
export class CvRetentionProcessor extends WorkerHost {
  private readonly logger = new Logger(CvRetentionProcessor.name);

  constructor(
    private readonly retention: CvRetentionService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<CvRetentionResult> {
    return this.runs.record("hr.cvRetention", "SCHEDULE", async () => {
      if (job.name !== CV_RETENTION_JOB) return { removed: 0, failed: 0, backlog: 0 };
      const result = await this.retention.sweep("SCHEDULED");
      this.logger.log(
        result.skipped
          ? "CV retention: SKIPPED (no privileged DB)."
          : `CV retention: ${result.removed} removed, ${result.failed} deferred, ${result.backlog} queued.`,
      );
      return result;
    });
  }
}
