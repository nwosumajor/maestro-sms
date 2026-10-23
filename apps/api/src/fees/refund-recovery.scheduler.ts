import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { DEFAULT_REFUND_RECOVERY_CRON, REFUND_RECOVERY_JOB, REFUND_RECOVERY_QUEUE, REFUND_RECOVERY_SCHEDULER_ID } from "./refund.service";
import { pruneStaleRepeatables } from "../common/repeatable";

/** Registers the hourly card-refund recovery sweep (idempotent by stable job id;
 *  overridable via REFUND_RECOVERY_CRON). Mirrors the mobile-money scheduler. */
@Injectable()
export class RefundRecoveryScheduler implements OnModuleInit {
  private readonly logger = new Logger("RefundRecoveryScheduler");

  constructor(@InjectQueue(REFUND_RECOVERY_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.REFUND_RECOVERY_CRON ?? DEFAULT_REFUND_RECOVERY_CRON;
    await pruneStaleRepeatables(this.queue, REFUND_RECOVERY_JOB, [pattern], this.logger);
    await this.queue.add(
      REFUND_RECOVERY_JOB,
      {},
      { repeat: { pattern }, jobId: REFUND_RECOVERY_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`Refund recovery scheduled: "${pattern}" (job ${REFUND_RECOVERY_SCHEDULER_ID}).`);
  }
}
