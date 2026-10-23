import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import type { Queue } from "bullmq";
import { pruneStaleRepeatables } from "../common/repeatable";
import { DEFAULT_STALE_GAME_CRON, STALE_GAME_JOB, STALE_GAME_QUEUE, STALE_GAME_SCHEDULER_ID } from "./stale-game.constants";

@Injectable()
export class StaleGameScheduler implements OnModuleInit {
  private readonly logger = new Logger("StaleGameScheduler");

  constructor(@InjectQueue(STALE_GAME_QUEUE) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    const pattern = process.env.STALE_GAME_CRON ?? DEFAULT_STALE_GAME_CRON;
    await pruneStaleRepeatables(this.queue, STALE_GAME_JOB, [pattern], this.logger);
    await this.queue.add(
      STALE_GAME_JOB,
      {},
      { repeat: { pattern }, jobId: STALE_GAME_SCHEDULER_ID, removeOnComplete: true, removeOnFail: 50 },
    );
    this.logger.log(`Stale-game sweep scheduled: "${pattern}".`);
  }
}
