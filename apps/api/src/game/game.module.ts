import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { MaintenanceModule } from "../maintenance/maintenance.module";
import { StaleGameController } from "./stale-game.controller";
import { StaleGameService } from "./stale-game.service";
import { StaleGameProcessor } from "./stale-game.processor";
import { StaleGameScheduler } from "./stale-game.scheduler";
import { STALE_GAME_QUEUE } from "./stale-game.constants";
import { GameController } from "./game.controller";
import { GameService } from "./game.service";
import { CompetitionController } from "./competition.controller";
import { CompetitionService } from "./competition.service";
import { RaceController } from "./race.controller";
import { RaceService } from "./race.service";
import { RingController } from "./ring.controller";
import { RingService } from "./ring.service";
import { GameSettingsController } from "./game-settings.controller";
import { GameSettingsService } from "./game-settings.service";
import { UltimateController } from "./ultimate.controller";
import { UltimateService } from "./ultimate.service";
import { LiveQuizController } from "./live-quiz.controller";
import { LiveQuizService } from "./live-quiz.service";
import { HangmanController } from "./hangman.controller";
import { HangmanService } from "./hangman.service";
import { TypingRaceController } from "./typing-race.controller";
import { TypingRaceService } from "./typing-race.service";
import { CheckersController } from "./checkers.controller";
import { CheckersService } from "./checkers.service";
import { ChessController } from "./chess.controller";
import { ChessService } from "./chess.service";
import { GameEventsService } from "./game-events.service";

// Depends on the global FoundationModule (TENANT_DATABASE, AUDIT_LOG_SERVICE,
// auth guard) — no re-import needed. Reuses @sms/game-engine for the pure
// scoring/validation/bracket/standings logic; persistence + tenancy + audit live
// in the services.
//
// Dependency direction is one-way (no cycle): GameService depends on
// CompetitionService for the post-match hook (a competition match resolving →
// standings/bracket update). CompetitionService does NOT depend on GameService —
// it writes its own forfeit finishes for the overdue-match sweep.
// RaceService (Class Race, spec §5) is independent of GameService — a RACE has
// no turns/opponents and never routes through the duel service.
@Module({
  // MaintenanceModule is a leaf (JobRunsService), so this adds no cycle.
  imports: [MaintenanceModule, BullModule.registerQueue({ name: STALE_GAME_QUEUE })],
  controllers: [
    StaleGameController,
    GameController,
    CompetitionController,
    RaceController,
    RingController,
    GameSettingsController,
    UltimateController,
    LiveQuizController,
    HangmanController,
    TypingRaceController,
    CheckersController,
    ChessController,
  ],
  providers: [
    GameService,
    CompetitionService,
    RaceService,
    RingService,
    GameSettingsService,
    UltimateService,
    LiveQuizService,
    HangmanService,
    TypingRaceService,
    CheckersService,
    ChessService,
    GameEventsService,
    StaleGameService,
    StaleGameProcessor,
    StaleGameScheduler,
  ],
  exports: [
    GameService,
    CompetitionService,
    RaceService,
    RingService,
    GameSettingsService,
    UltimateService,
    LiveQuizService,
    HangmanService,
    TypingRaceService,
    CheckersService,
    ChessService,
    GameEventsService,
  ],
})
export class GameModule {}
