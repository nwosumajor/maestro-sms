import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { StaleGameService, type StaleGameResult } from "./stale-game.service";
import { STALE_GAME_JOB, STALE_GAME_QUEUE } from "./stale-game.constants";

@Processor(STALE_GAME_QUEUE)
export class StaleGameProcessor extends WorkerHost {
  private readonly logger = new Logger(StaleGameProcessor.name);

  constructor(
    private readonly stale: StaleGameService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<StaleGameResult> {
    return this.runs.record("game.staleSweep", "SCHEDULE", async () => {
      if (job.name !== STALE_GAME_JOB) {
        return {
          lobbiesClosed: 0, racesFinished: 0, racesAbandoned: 0, duelsForfeited: 0, ringTurnsForfeited: 0,
          changedMeanwhile: 0, failed: 0, backlog: 0,
        };
      }
      // RETURN the whole summary: `record` files what it is given, and the
      // console reads `failed` and `backlog` off it.
      const result = await this.stale.sweep("SCHEDULED");
      if (result.skipped) this.logger.warn("Stale games: SKIPPED (no privileged DB).");
      return result;
    });
  }
}
