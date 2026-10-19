import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { SETTLEMENT_SYNC_JOB, SETTLEMENT_SYNC_QUEUE, SettlementSyncService, type SettlementSyncResult } from "./settlement-sync.service";

/** BullMQ worker for the daily settlement pull. Privileged inside the service
 *  (it attributes charges across schools) — the same posture as reconciliation. */
@Processor(SETTLEMENT_SYNC_QUEUE)
export class SettlementSyncProcessor extends WorkerHost {
  private readonly logger = new Logger(SettlementSyncProcessor.name);

  constructor(
    private readonly sync: SettlementSyncService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<SettlementSyncResult> {
    return this.runs.record("fees.settlementSync", "SCHEDULE", async () => {
      if (job.name !== SETTLEMENT_SYNC_JOB) return { scanned: 0, recorded: 0, alreadyRecorded: 0, notFinal: 0, platformAccount: 0, held: 0, stillHeld: 0, failed: 0 };
      const r = await this.sync.sync("SCHEDULED");
      if (r.held || r.failed) this.logger.warn(`Settlement pull: ${JSON.stringify(r)}`);
      return r;
    });
  }
}
