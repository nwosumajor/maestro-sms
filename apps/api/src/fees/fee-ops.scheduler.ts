import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import {
  DEFAULT_DUE_SOON_CRON,
  DEFAULT_LATE_FEE_CRON,
  DUE_SOON_JOB,
  DUE_SOON_SCHEDULER_ID,
  DEFAULT_REMINDER_CRON,
  FEE_OPS_QUEUE,
  LATE_FEE_JOB,
  LATE_FEE_SCHEDULER_ID,
  REMINDER_JOB,
  REMINDER_SCHEDULER_ID,
} from "./fee-ops.service";
import { pruneStaleRepeatables } from "../common/repeatable";

/** Registers the daily late-fee sweep + weekly overdue-reminder sweep
 *  (idempotent by stable job ids; FEE_LATE_FEE_CRON / FEE_REMINDER_SWEEP_CRON
 *  override). Mirrors the dunning scheduler. */
@Injectable()
export class FeeOpsScheduler implements OnModuleInit {
  private readonly logger = new Logger("FeeOpsScheduler");

  constructor(@InjectQueue(FEE_OPS_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const lateCron = process.env.FEE_LATE_FEE_CRON ?? DEFAULT_LATE_FEE_CRON;
    const remindCron = process.env.FEE_REMINDER_SWEEP_CRON ?? DEFAULT_REMINDER_CRON;
    const dueSoonCron = process.env.FEE_DUE_SOON_CRON ?? DEFAULT_DUE_SOON_CRON;
    // TWO schedules here on purpose — a daily late-fee sweep and a weekly
    // reminder sweep — so each is pruned against its OWN job name.
    await pruneStaleRepeatables(this.queue, LATE_FEE_JOB, [lateCron], this.logger);
    await pruneStaleRepeatables(this.queue, REMINDER_JOB, [remindCron], this.logger);
    await pruneStaleRepeatables(this.queue, DUE_SOON_JOB, [dueSoonCron], this.logger);
    await this.queue.add(LATE_FEE_JOB, {}, { repeat: { pattern: lateCron }, jobId: LATE_FEE_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 });
    await this.queue.add(REMINDER_JOB, {}, { repeat: { pattern: remindCron }, jobId: REMINDER_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 });
    await this.queue.add(DUE_SOON_JOB, {}, { repeat: { pattern: dueSoonCron }, jobId: DUE_SOON_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 });
    this.logger.log(`Fee ops scheduled: late fees "${lateCron}", reminders "${remindCron}", due soon "${dueSoonCron}".`);
  }
}
