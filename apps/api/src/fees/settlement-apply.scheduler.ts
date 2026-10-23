import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { pruneStaleRepeatables } from "../common/repeatable";

export const SETTLEMENT_APPLY_QUEUE = "settlement-apply";
export const SETTLEMENT_APPLY_JOB = "settlement-apply-sweep";
const SETTLEMENT_APPLY_SCHEDULER_ID = "settlement-apply-sweep-repeat";
export const DEFAULT_SETTLEMENT_APPLY_CRON = "7 * * * *";

/** Registers the settlement-account apply sweep (idempotent by stable job id;
 *  overridable via SETTLEMENT_APPLY_CRON). Mirrors the refund-recovery scheduler. */
@Injectable()
export class SettlementApplyScheduler implements OnModuleInit {
  private readonly logger = new Logger("SettlementApplyScheduler");
  constructor(@InjectQueue(SETTLEMENT_APPLY_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.SETTLEMENT_APPLY_CRON ?? DEFAULT_SETTLEMENT_APPLY_CRON;
    await pruneStaleRepeatables(this.queue, SETTLEMENT_APPLY_JOB, [pattern], this.logger);
    await this.queue.add(
      SETTLEMENT_APPLY_JOB,
      {},
      { repeat: { pattern }, jobId: SETTLEMENT_APPLY_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`Settlement-account apply scheduled: "${pattern}" (job ${SETTLEMENT_APPLY_SCHEDULER_ID}).`);
  }
}
