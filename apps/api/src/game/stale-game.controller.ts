import { Controller, Post } from "@nestjs/common";
import { OPERATOR_PERMISSIONS } from "@sms/types";
import { RequirePermission } from "../auth/require-permission.decorator";
import { JobRunsService } from "../maintenance/job-runs.service";
import { StaleGameService, type StaleGameResult } from "./stale-game.service";

/**
 * The operator's "run now" for the stale-game sweep. PLATFORM only: it is one
 * pass over every school's games, and no school-held permission may run the
 * fleet (`a-fleet-sweep-one-school-could-fire`). Always-on, not tagged with
 * MODULES.GAMES: the platform's own org is not a school on a plan, so a gated
 * route would 404 for the one person allowed to press it.
 */
@Controller("operator/games")
export class StaleGameController {
  constructor(
    private readonly stale: StaleGameService,
    private readonly jobRuns: JobRunsService,
  ) {}

  @Post("stale/run")
  @RequirePermission(OPERATOR_PERMISSIONS.PLATFORM_OPERATE)
  run(): Promise<StaleGameResult> {
    return this.jobRuns.record("game.staleSweep", "MANUAL", () => this.stale.sweep("MANUAL"));
  }
}
