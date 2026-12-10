import { Controller, Get, Query } from "@nestjs/common";
import { COMMUNICATION_PERMISSIONS, MODULES, type CalendarMonthDto } from "@sms/types";
import { RequireModule } from "../auth/require-module.decorator";
import { RequirePermission } from "../auth/require-permission.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../integrity/integrity.foundation";
import { CalendarMonthService } from "./calendar-month.service";

@RequireModule(MODULES.CALENDAR)
@Controller("calendar")
export class CalendarController {
  constructor(private readonly months: CalendarMonthService) {}

  /**
   * One month of the calendar (`?month=YYYY-MM`, default the school's current
   * month): events, holidays, vacations, term dates, exams, meetings and tests
   * this reader may see, each read through its own module's scope.
   */
  @Get("month")
  @RequirePermission(COMMUNICATION_PERMISSIONS.EVENT_READ)
  month(@CurrentPrincipal() p: Principal, @Query("month") month?: string): Promise<CalendarMonthDto> {
    return this.months.month(p, month);
  }
}
