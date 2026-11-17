import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { FINANCE_ROLLUP_QUEUE, PlatformFinanceService } from "./platform-finance.service";
import { PlatformFinanceScheduler } from "./platform-finance.scheduler";
import { PlatformFinanceProcessor } from "./platform-finance.processor";

// Its OWN module, imported by OperatorModule (which owns the routes). It needs
// only the globals (privileged client, tenant database, audit, job runs), so it
// adds no edge that could close a module cycle.
@Module({
  imports: [BullModule.registerQueue({ name: FINANCE_ROLLUP_QUEUE })],
  providers: [PlatformFinanceService, PlatformFinanceScheduler, PlatformFinanceProcessor],
  exports: [PlatformFinanceService],
})
export class PlatformFinanceModule {}
