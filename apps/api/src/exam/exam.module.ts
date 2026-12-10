import { Module } from "@nestjs/common";
import { ExamController } from "./exam.controller";
import { ExamService } from "./exam.service";
import { NotificationModule } from "../notifications/notification.module";
import { WorkflowModule } from "../workflow/workflow.module";

@Module({
  imports: [NotificationModule, WorkflowModule],
  controllers: [ExamController],
  providers: [ExamService],
  // The calendar's month view reads sittings through ExamService's own scoped
  // reads, so who sees which exam is decided in exactly one place.
  exports: [ExamService],
})
export class ExamModule {}
