import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { pruneStaleRepeatables } from "../common/repeatable";
import {
  CV_RETENTION_JOB,
  CV_RETENTION_QUEUE,
  CV_RETENTION_SCHEDULER_ID,
  DEFAULT_CV_RETENTION_CRON,
} from "./cv-retention.constants";

@Injectable()
export class CvRetentionScheduler implements OnModuleInit {
  private readonly logger = new Logger("CvRetentionScheduler");

  constructor(@InjectQueue(CV_RETENTION_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.CV_RETENTION_CRON ?? DEFAULT_CV_RETENTION_CRON;
    await pruneStaleRepeatables(this.queue, CV_RETENTION_JOB, [pattern], this.logger);
    await this.queue.add(
      CV_RETENTION_JOB,
      {},
      { repeat: { pattern }, jobId: CV_RETENTION_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`CV retention scheduled: "${pattern}".`);
  }
}
