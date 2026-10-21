import type { ClassFeeStatusDto, Serialized } from "@sms/types";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { hasPermission } from "@/lib/permissions";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { RosterStudents } from "@/components/lms/RosterStudents";
import { PageHeader } from "@/components/shell/PageHeader";

export const dynamic = "force-dynamic";

type Person = { id: string; name: string; email: string };
type Roster = {
  class: { id: string; name: string; subject: string | null; supervisorId: string | null };
  teachers: Person[];
  students: Person[];
};

export default async function ClassRosterPage({ params }: { params: { id: string } }) {
  const session = await auth();
  const user = session!.user;
  // Same gate as the section index — a detail page is reachable by URL
  // whether or not the list that links to it was.
  if (!hasPermission(user.permissions, "class.read")) redirect("/dashboard");
  // The roster needs enrollment.read, which class.read does not imply: a pupil,
  // a parent or the board asked for it and was refused, and the refusal read as
  // "this class does not exist". The class's info page is what they may see.
  if (!hasPermission(user.permissions, "enrollment.read")) redirect(`/classes/${params.id}/info`);
  // 404-not-403: the API returns 404 (null here) for a class the caller can't see.
  const roster = await apiGet<Roster>(`/classes/${params.id}`);
  if (!roster) notFound();
  const canWrite = hasPermission(user.permissions, "enrollment.write");
  const canRequestExit = hasPermission(user.permissions, "student.exit.request");
  // The fees-overdue marker (D4): the FORM teacher of THIS class only — asked
  // only when the reader is that person, so nobody else makes a read the API
  // would refuse. A failed read shows no markers and says so below.
  const isFormTeacher = roster.class.supervisorId === user.id && hasPermission(user.permissions, "fee.status.read");
  const feeStatus = isFormTeacher ? await apiGet<Serialized<ClassFeeStatusDto>>(`/fees/class/${params.id}/status`) : null;
  const feesOverdue = feeStatus ? feeStatus.pupils.filter((x) => x.feesOverdue).map((x) => x.studentId) : undefined;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="classes" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <PageHeader title={<>{roster.class.name} — roster</>} subtitle={<>{roster.class.subject ?? "General"}</>} />
          <div className="flex items-center gap-3">
            <a href={`/api/sms/classes/${params.id}/roster.csv`} className={buttonVariants({ size: "sm", variant: "outline" })}>
              Export CSV
            </a>
            <Link href="/classes" className="text-sm text-muted-foreground hover:underline">← Classes</Link>
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Teachers ({roster.teachers.length})</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {roster.teachers.length === 0 && <p className="text-sm text-muted-foreground">No teachers assigned.</p>}
            {roster.teachers.map((t) => (
              <Badge key={t.id} variant="secondary">{t.name}</Badge>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Students ({roster.students.length})</CardTitle>
          </CardHeader>
          <CardContent>
            <RosterStudents
              classId={params.id}
              students={roster.students}
              canWrite={canWrite}
              canRequestExit={canRequestExit}
              feesOverdue={feesOverdue}
            />
            {isFormTeacher && feeStatus === null && (
              <p className="mt-3 text-xs text-muted-foreground">
                Fee status could not be loaded, so no &ldquo;fees overdue&rdquo; markers are shown — that is not the same as nobody owing.
              </p>
            )}
            {isFormTeacher && feeStatus && (
              <p className="mt-3 text-xs text-muted-foreground">
                As this class&rsquo;s form teacher you see whether a pupil has fees past their due date — never how much. The finance office holds the details.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </AppShell>
  );
}
