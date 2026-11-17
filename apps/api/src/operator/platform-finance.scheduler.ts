import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import {
  DEFAULT_FINANCE_ROLLUP_CRON,
  FINANCE_ROLLUP_JOB,
  FINANCE_ROLLUP_QUEUE,
  FINANCE_ROLLUP_SCHEDULER_ID,
} from "./platform-finance.service";
import { pruneStaleRepeatables } from "../common/repeatable";

/** Registers the daily finance rollup (idempotent by stable job id; schedule
 *  overridable via FINANCE_ROLLUP_CRON). Mirrors the ledger-integrity sweep. */
@Injectable()
export class PlatformFinanceScheduler implements OnModuleInit {
  private readonly logger = new Logger("PlatformFinanceScheduler");

  constructor(@InjectQueue(FINANCE_ROLLUP_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.FINANCE_ROLLUP_CRON ?? DEFAULT_FINANCE_ROLLUP_CRON;
    // Replace, do not accumulate: a changed cron would otherwise leave the old
    // schedule firing in Redis forever.
    await pruneStaleRepeatables(this.queue, FINANCE_ROLLUP_JOB, [pattern], this.logger);
    await this.queue.add(
      FINANCE_ROLLUP_JOB,
      {},
      { repeat: { pattern }, jobId: FINANCE_ROLLUP_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`Finance rollup scheduled: "${pattern}" (job ${FINANCE_ROLLUP_SCHEDULER_ID}).`);
  }
}
