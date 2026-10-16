import type { EmployeeDto, LeavePageDto, LeaveRequestDto, LeaveTypeDto, OrgNodeDto, SalaryChangeDto, Serialized } from "@sms/types";
import Link from "next/link";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { LoadFailure } from "@/components/ui/load-failure";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { ElapsedExitsCard } from "@/components/hr/ElapsedExitsCard";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { money, shortDate, titleCase } from "@/lib/format";
import { EmployeeForm } from "@/components/hr/EmployeeForm";
import { OrgChart } from "@/components/hr/OrgChart";
import { EmployeeRow } from "@/components/hr/EmployeeRow";
import { SalaryChanges } from "@/components/hr/SalaryChanges";
import { LeaveAdmin } from "@/components/hr/LeaveAdmin";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

type Employee = Serialized<EmployeeDto>;

/** Only the filters actually set — an empty query string keeps the endpoint's
 *  default, which is what it always returned. */
function leaveQs(sp: { status?: string; q?: string; from?: string; to?: string; page?: string }) {
  const params = new URLSearchParams();
  for (const key of ["status", "q", "from", "to", "page"] as const) {
    const v = sp[key];
    if (v) params.set(key, v);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export default async function HrPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string; from?: string; to?: string; page?: string }>;
}) {
  const sp = await searchParams;
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.HR);
  if (!hasPermission(user.permissions, "hr.read")) redirect("/dashboard");
  const canWrite = hasPermission(user.permissions, "hr.write");
  const canSalaryRequest = hasPermission(user.permissions, "hr.salary.request");
  const canSalaryApprove = hasPermission(user.permissions, "hr.salary.approve");
  const canLeaveManage = hasPermission(user.permissions, "hr.leave.manage");
  const [employees, users, changes, leaveTypes, leaveRequests, coverage, org] = await Promise.all([
    apiGet<Employee[]>("/hr/employees"),
    hasPermission(user.permissions, "directory.people.read") ? apiGet<{ id: string; name: string; roles: string[] }[]>("/directory/people?kind=staff") : Promise.resolve(null),
    apiGet<Serialized<SalaryChangeDto>[]>("/hr/salary/changes"),
    canLeaveManage ? apiGet<Serialized<LeaveTypeDto>[]>("/hr/leave/types") : Promise.resolve(null),
    canLeaveManage ? apiGet<Serialized<LeavePageDto>>(`/hr/leave/requests${leaveQs(sp)}`) : Promise.resolve(null),
    canLeaveManage ? apiGet<Serialized<LeaveRequestDto>[]>("/hr/leave/calendar") : Promise.resolve(null),
    apiGet<Serialized<OrgNodeDto>[]>("/hr/org"),
  ]);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="hr" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-3">
          <PageHeader title={<>HR — staff records</>} subtitle={<>Employment records. Salaries are encrypted at rest and shown only to HR readers.</>} />
          <div className="flex shrink-0 gap-2">
            <Link href="/hr/analytics" className="inline-flex h-9 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-accent">Analytics</Link>
            {hasPermission(user.permissions, "hr.recruit.manage") && (
              <Link href="/hr/recruitment" className="inline-flex h-9 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-accent">Recruitment</Link>
            )}
            <Link href="/hr/payroll" className="inline-flex h-9 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-accent">Payroll →</Link>
            <Link href="/hr/attendance" className="inline-flex h-9 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-accent">Attendance →</Link>
          </div>
        </div>

        {/* Staff ACCOUNTS with no employment record yet — the bridge between
            "create profile" (account + role) and HR (employment record). Without
            this, freshly created staff are invisible here until someone knows to
            use the form below. The list is already staff-only (?kind=staff). */}
        {canWrite && users && (() => {
          const recorded = new Set((employees ?? []).map((e) => e.userId));
          const awaiting = users.filter((u) => !recorded.has(u.id));
          if (awaiting.length === 0) return null;
          return (
            <Alert variant="info">
              <AlertTitle>
                {awaiting.length} staff account{awaiting.length === 1 ? "" : "s"} awaiting an employment record
              </AlertTitle>
              <AlertDescription>
                {awaiting.map((u) => u.name).join(", ")} — created as accounts but not yet on the HR
                register. Complete each one with the form below (pick the person, then job title, start
                date and salary).
              </AlertDescription>
            </Alert>
          );
        })()}

        {/* Not yourself: the API refuses an employment record written by its own subject (F69). */}
        {canWrite && users && (
          <EmployeeForm users={users.filter((u) => u.id !== user.id)} managers={org ?? []} />
        )}

        {employees === null || employees.length === 0 ? (
          <Alert variant="info"><AlertTitle>No records</AlertTitle><AlertDescription>No employee records yet.</AlertDescription></Alert>
        ) : (
          <Card>
            <CardContent className="p-0">
              <table className="w-full text-sm">
                <thead className="border-b border-border text-left text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Name</th>
                    <th className="px-4 py-2.5 font-medium">Job title</th>
                    <th className="px-4 py-2.5 font-medium">Type</th>
                    <th className="px-4 py-2.5 font-medium">Start</th>
                    <th className="px-4 py-2.5 font-medium">Salary</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    {canWrite && <th className="px-4 py-2.5 font-medium"></th>}
                  </tr>
                </thead>
                <tbody>
                  {employees.map((e) => (
                    <EmployeeRow key={e.id} e={e} canWrite={canWrite} currentUserId={user.id} />
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}

        <OrgChart nodes={org ?? []} />
        {/* Both of these are MAKER-CHECKER queues: a salary change and a leave
            request each wait on a second person. Rendering a failed read as an
            empty queue is how a request sits unapproved for a month. */}
        {changes === null && (
          <LoadFailure what="Salary change requests">
            Requests awaiting a second approver are not shown.
          </LoadFailure>
        )}
        <SalaryChanges
          employees={employees ?? []}
          changes={changes ?? []}
          canRequest={canSalaryRequest}
          canApprove={canSalaryApprove}
          userId={user.id}
        />

        {canLeaveManage && leaveRequests === null && (
          <LoadFailure what="Leave requests">
            Staff waiting on a leave decision would not appear below.
          </LoadFailure>
        )}
        {canLeaveManage && (
          <LeaveAdmin
            types={leaveTypes ?? []}
            requests={leaveRequests?.items ?? []}
            total={leaveRequests?.total ?? 0}
            page={leaveRequests?.page ?? 1}
            pageSize={leaveRequests?.pageSize ?? 50}
            filters={{ status: sp.status ?? "", q: sp.q ?? "", from: sp.from ?? "", to: sp.to ?? "" }}
            coverage={coverage ?? []}
          />
        )}
        {/* School-wide, so it lives here rather than on one person's page. */}
        {canWrite && <ElapsedExitsCard />}
      </div>
    </AppShell>
  );
}
