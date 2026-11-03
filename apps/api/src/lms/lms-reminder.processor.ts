import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import type { Job } from "bullmq";
import { JobRunsService } from "../maintenance/job-runs.service";
import { LmsReminderService, type LmsReminderResult } from "./lms-reminder.service";
import { LMS_REMINDER_JOB, LMS_REMINDER_QUEUE } from "./lms-reminder.constants";

/** BullMQ worker for the LMS notice sweep (release, due soon, overdue). */
@Processor(LMS_REMINDER_QUEUE)
export class LmsReminderProcessor extends WorkerHost {
  private readonly logger = new Logger(LmsReminderProcessor.name);

  constructor(
    private readonly reminders: LmsReminderService,
    private readonly runs: JobRunsService,
  ) {
    super();
  }

  async process(job: Job): Promise<LmsReminderResult> {
    return this.runs.record("lms.reminders", "SCHEDULE", async () => {
      if (job.name !== LMS_REMINDER_JOB) return { released: 0, dueSoon: 0, overdue: 0, told: 0, failed: 0, backlog: 0 };
      const r = await this.reminders.run();
      this.logger.log(
        r.skipped
          ? "LMS notices: SKIPPED (no privileged DB)."
          : `LMS notices: released=${r.released} dueSoon=${r.dueSoon} overdue=${r.overdue} told=${r.told} failed=${r.failed} backlog=${r.backlog}`,
      );
      return r;
    });
  }
}
