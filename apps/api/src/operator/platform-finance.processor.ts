import { Processor, WorkerHost } from "@nestjs/bullmq";
import type { Job } from "bullmq";
import type { FinanceRollupResult } from "@sms/types";
import { JobRunsService } from "../maintenance/job-runs.service";
import { FINANCE_ROLLUP_JOB, FINANCE_ROLLUP_QUEUE, PlatformFinanceService } from "./platform-finance.service";

/** BullMQ worker for the nightly finance rollup. Privileged and cross-tenant
 *  inside the service. */
@Processor(FINANCE_ROLLUP_QUEUE)
export class PlatformFinanceProcessor extends WorkerHost {
  constructor(
    private readonly finance: PlatformFinanceService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<FinanceRollupResult> {
    return this.runs.record("operator.financeRollup", "SCHEDULE", async () => {
      if (job.name !== FINANCE_ROLLUP_JOB) return { months: 0, skipped: 0, rows: 0, failed: 0 };
      // The result is RETURNED, so `failed` reaches the jobs console.
      return this.finance.rollup("SCHEDULED");
    });
  }
}
