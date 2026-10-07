import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { pruneStaleRepeatables } from "../common/repeatable";
import {
  ABANDONED_UPLOAD_JOB,
  ABANDONED_UPLOAD_QUEUE,
  ABANDONED_UPLOAD_SCHEDULER_ID,
  DEFAULT_ABANDONED_UPLOAD_CRON,
} from "./abandoned-upload.constants";

@Injectable()
export class AbandonedUploadScheduler implements OnModuleInit {
  private readonly logger = new Logger("AbandonedUploadScheduler");

  constructor(@InjectQueue(ABANDONED_UPLOAD_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.ABANDONED_UPLOAD_CRON ?? DEFAULT_ABANDONED_UPLOAD_CRON;
    await pruneStaleRepeatables(this.queue, ABANDONED_UPLOAD_JOB, [pattern], this.logger);
    await this.queue.add(
      ABANDONED_UPLOAD_JOB,
      {},
      { repeat: { pattern }, jobId: ABANDONED_UPLOAD_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`Abandoned-upload sweep scheduled: "${pattern}".`);
  }
}
