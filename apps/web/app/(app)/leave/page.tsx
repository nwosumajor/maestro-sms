import { PersonMonthCalendar } from "@/components/attendance/PersonMonthCalendar";
import { regionOf } from "@/lib/format";
import type { AttendanceCalendarDto } from "@sms/types";
import type { AppraisalDto, DutyAssignmentDto, LeaveBalanceDto, LeaveRequestDto, LeaveTypeDto, MyPayslipDto, SelfProfileDto, Serialized, StaffAttendanceDto, StaffLoanDto } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { LeaveSelfService } from "@/components/hr/LeaveSelfService";
import { MyProfile } from "@/components/hr/MyProfile";
import { MyAppraisals } from "@/components/hr/MyAppraisals";
import { MyCompensation } from "@/components/hr/MyCompensation";
import { MyAttendance } from "@/components/hr/MyAttendance";
import { MyDuties } from "@/components/hr/DutyRoster";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

export default async function LeavePage({ searchParams }: { searchParams: { month?: string } }) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.HR);
  // Self-service leave is open to any staff member (hr.self).
  if (!hasPermission(user.permissions, "hr.self")) redirect("/dashboard");

  const [types, balances, requests, profile, appraisals, slips, loans, attendance, duties] = await Promise.all([
    apiGet<Serialized<LeaveTypeDto>[]>("/hr/leave/types"),
    apiGet<Serialized<LeaveBalanceDto>[]>("/hr/leave/balances/me"),
    apiGet<Serialized<LeaveRequestDto>[]>("/hr/leave/requests/me"),
    apiGet<Serialized<SelfProfileDto>>("/hr/me"),
    apiGet<Serialized<AppraisalDto>[]>("/hr/appraisals/me"),
    apiGet<Serialized<MyPayslipDto>[]>("/hr/payroll/me/payslips"),
    apiGet<Serialized<StaffLoanDto>[]>("/hr/loans/me"),
    apiGet<Serialized<StaffAttendanceDto>[]>("/hr/attendance/me"),
    apiGet<Serialized<DutyAssignmentDto>[]>("/hr/duty/me"),
  ]);
  // My month, day by day — the same calendar a pupil has, green to red.
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(searchParams?.month ?? "") ? searchParams.month : undefined;
  const myCalendar = await apiGet<Serialized<AttendanceCalendarDto>>(`/hr/attendance/me/calendar?month=${month ?? ""}`);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="leave" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader title={<>Leave</>} subtitle={<>Apply for leave and track your balance. Requests are approved by your head of
            teaching/administration, then HR, then the principal.</>} />
        <LeaveSelfService types={types ?? []} balances={balances ?? []} requests={requests ?? []} selfUserId={user.id} />
        <MyAttendance initial={attendance ?? []} />
        <PersonMonthCalendar data={myCalendar} region={regionOf(user)} base="/leave" params={{}} title="My attendance by day" />
        <MyDuties initial={duties ?? []} />
        <MyCompensation slips={slips ?? []} loans={loans ?? []} />
        <MyAppraisals appraisals={appraisals ?? []} />
        <MyProfile profile={profile} />
      </div>
    </AppShell>
  );
}
