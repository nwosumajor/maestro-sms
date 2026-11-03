import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { pruneStaleRepeatables } from "../common/repeatable";
import { DEFAULT_LMS_REMINDER_CRON, LMS_REMINDER_JOB, LMS_REMINDER_QUEUE, LMS_REMINDER_SCHEDULER_ID } from "./lms-reminder.constants";

/** Registers the LMS notice sweep as a BullMQ repeatable, keyed by a stable id
 *  so a redeploy replaces the schedule rather than stacking another.
 *  Overridable via LMS_REMINDER_CRON. */
@Injectable()
export class LmsReminderScheduler implements OnModuleInit {
  private readonly logger = new Logger("LmsReminderScheduler");

  constructor(@InjectQueue(LMS_REMINDER_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.LMS_REMINDER_CRON ?? DEFAULT_LMS_REMINDER_CRON;
    await pruneStaleRepeatables(this.queue, LMS_REMINDER_JOB, [pattern], this.logger);
    await this.queue.add(
      LMS_REMINDER_JOB,
      {},
      { repeat: { pattern }, jobId: LMS_REMINDER_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`LMS notices scheduled: "${pattern}".`);
  }
}
