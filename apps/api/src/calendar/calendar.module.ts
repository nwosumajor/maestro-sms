import { Module } from "@nestjs/common";
import { CommunicationModule } from "../communication/communication.module";
import { ExamModule } from "../exam/exam.module";
import { MeetingModule } from "../meeting/meeting.module";
import { CbtModule } from "../cbt/cbt.module";
import { CalendarController } from "./calendar.controller";
import { CalendarMonthService } from "./calendar-month.service";

/**
 * The calendar's month view. A LEAF: it imports the modules whose records it
 * shows and nothing imports it, so it cannot close a cycle in the module graph.
 */
@Module({
  imports: [CommunicationModule, ExamModule, MeetingModule, CbtModule],
  controllers: [CalendarController],
  providers: [CalendarMonthService],
})
export class CalendarModule {}
