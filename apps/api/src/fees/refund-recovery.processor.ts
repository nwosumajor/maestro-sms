import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { REFUND_RECOVERY_JOB, REFUND_RECOVERY_QUEUE, RefundService, type RefundRecoveryResult } from "./refund.service";

/** BullMQ worker for the card-refund recovery sweep. Privileged inside the
 *  service (cross-tenant scan) — the same posture as mobile-money recovery. */
@Processor(REFUND_RECOVERY_QUEUE)
export class RefundRecoveryProcessor extends WorkerHost {
  private readonly logger = new Logger(RefundRecoveryProcessor.name);

  constructor(
    private readonly refunds: RefundService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<RefundRecoveryResult> {
    return this.runs.record("fees.refundRecovery", "SCHEDULE", async () => {
      if (job.name !== REFUND_RECOVERY_JOB) return { scanned: 0, processed: 0, refundsFailed: 0, stillProcessing: 0, failed: 0 };
      const r = await this.refunds.recoverProcessing("SCHEDULED");
      const line = `Refund recovery: scanned=${r.scanned} processed=${r.processed} refundsFailed=${r.refundsFailed} processing=${r.stillProcessing} failed=${r.failed}`;
      if (r.refundsFailed > 0 || r.failed > 0) this.logger.warn(line);
      else this.logger.log(line);
      return r;
    });
  }
}
