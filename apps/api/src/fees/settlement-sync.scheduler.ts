import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { DEFAULT_SETTLEMENT_SYNC_CRON, SETTLEMENT_SYNC_JOB, SETTLEMENT_SYNC_QUEUE, SETTLEMENT_SYNC_SCHEDULER_ID } from "./settlement-sync.service";
import { pruneStaleRepeatables } from "../common/repeatable";

/** Registers the daily settlement pull (idempotent by stable job id; overridable
 *  via SETTLEMENT_SYNC_CRON). The job itself does nothing unless
 *  PAYSTACK_SETTLEMENT_SYNC=on (or rehearses, writing nothing, under =dry-run)
 *  — scheduled either way, so switching it on needs
 *  no redeploy of the schedule. */
@Injectable()
export class SettlementSyncScheduler implements OnModuleInit {
  private readonly logger = new Logger("SettlementSyncScheduler");

  constructor(@InjectQueue(SETTLEMENT_SYNC_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.SETTLEMENT_SYNC_CRON ?? DEFAULT_SETTLEMENT_SYNC_CRON;
    await pruneStaleRepeatables(this.queue, SETTLEMENT_SYNC_JOB, [pattern], this.logger);
    await this.queue.add(SETTLEMENT_SYNC_JOB, {}, { repeat: { pattern }, jobId: SETTLEMENT_SYNC_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 });
    this.logger.log(`Settlement pull scheduled: "${pattern}" (job ${SETTLEMENT_SYNC_SCHEDULER_ID}).`);
  }
}
