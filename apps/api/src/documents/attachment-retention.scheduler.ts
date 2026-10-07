import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { pruneStaleRepeatables } from "../common/repeatable";
import {
  ATTACHMENT_RETENTION_JOB,
  ATTACHMENT_RETENTION_QUEUE,
  ATTACHMENT_RETENTION_SCHEDULER_ID,
  DEFAULT_ATTACHMENT_RETENTION_CRON,
} from "./attachment-retention.constants";

@Injectable()
export class AttachmentRetentionScheduler implements OnModuleInit {
  private readonly logger = new Logger("AttachmentRetentionScheduler");

  constructor(@InjectQueue(ATTACHMENT_RETENTION_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.ATTACHMENT_RETENTION_CRON ?? DEFAULT_ATTACHMENT_RETENTION_CRON;
    await pruneStaleRepeatables(this.queue, ATTACHMENT_RETENTION_JOB, [pattern], this.logger);
    await this.queue.add(
      ATTACHMENT_RETENTION_JOB,
      {},
      { repeat: { pattern }, jobId: ATTACHMENT_RETENTION_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`Approval-attachment retention scheduled: "${pattern}".`);
  }
}
