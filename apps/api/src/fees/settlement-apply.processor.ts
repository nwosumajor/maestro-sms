import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { MoneyControlService } from "./money-control.service";
import { SETTLEMENT_APPLY_JOB, SETTLEMENT_APPLY_QUEUE } from "./settlement-apply.scheduler";

/** BullMQ worker for the settlement-account apply sweep. Privileged inside the
 *  service (cross-tenant scan) — the same posture as refund recovery. */
@Processor(SETTLEMENT_APPLY_QUEUE)
export class SettlementApplyProcessor extends WorkerHost {
  private readonly logger = new Logger(SettlementApplyProcessor.name);

  constructor(
    private readonly moneyControl: MoneyControlService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job) {
    return this.runs.record("fees.settlementAccountApply", "SCHEDULE", async () => {
      if (job.name !== SETTLEMENT_APPLY_JOB) return { scanned: 0, applied: 0, rejected: 0, stillFailing: 0, failed: 0 };
      const r = await this.moneyControl.recoverSettlementChanges("SCHEDULED");
      const line = `Settlement apply: scanned=${r.scanned} applied=${r.applied} rejected=${r.rejected} stillFailing=${r.stillFailing} failed=${r.failed}`;
      if (r.failed > 0 || r.stillFailing > 0) this.logger.warn(line);
      else this.logger.log(line);
      return r;
    });
  }
}
