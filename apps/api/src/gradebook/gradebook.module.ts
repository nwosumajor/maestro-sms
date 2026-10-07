import { Module } from "@nestjs/common";
import { WorkflowModule } from "../workflow/workflow.module";
import { NotificationModule } from "../notifications/notification.module";
import { GradebookController } from "./gradebook.controller";
import { GradebookService } from "./gradebook.service";
import { TermResultService } from "./term-result.service";
import { SubjectSelectionService } from "./subject-selection.service";

// WorkflowModule: grade publishing is maker-checker — TermResultService raises a
// GRADE_PUBLISH request (head teacher → principal) and reacts to its approval
// via WorkflowHooksService (one-way dep, same pattern as hostel/transport fees).
@Module({
  // NotificationModule: families are told when a results batch is approved.
  // WorkflowModule already imports it, so this adds no new edge to the graph.
  imports: [WorkflowModule, NotificationModule],
  controllers: [GradebookController],
  providers: [GradebookService, TermResultService, SubjectSelectionService],
  exports: [GradebookService, TermResultService, SubjectSelectionService],
})
export class GradebookModule {}
