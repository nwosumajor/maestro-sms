import { Module } from "@nestjs/common";
import { SecurityController } from "./security.controller";
import { SecurityService } from "./security.service";
import { RecoveryEmailService } from "./recovery-email.service";
import { NotificationModule } from "../notifications/notification.module";

// Depends on the global FoundationModule (TENANT_DATABASE, AUDIT_LOG_SERVICE,
// auth guard). The guard consults active elevation grants directly via
// TENANT_DATABASE, so it needs no provider from here.
// NotificationModule: the recovery-email confirmation is a DIRECT email, and a
// member is told in-app when an administrator proposes one (one-way dep).
@Module({
  imports: [NotificationModule],
  controllers: [SecurityController],
  providers: [SecurityService, RecoveryEmailService],
  exports: [SecurityService, RecoveryEmailService],
})
export class SecurityModule {}
