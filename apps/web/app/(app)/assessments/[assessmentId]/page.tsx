import type { AssessmentPageDto, AssessmentSubmissionDto, Serialized } from "@sms/types";
import Link from "next/link";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { regionOf, shortDate } from "@/lib/format";
import { SubmissionFileLink } from "@/components/assessment/SubmissionFileLink";
import { PageHeader } from "@/components/shell/PageHeader";

export const dynamic = "force-dynamic";

export default async function AssessmentSubmissionsPage({ params }: { params: { assessmentId: string } }) {
  const session = await auth();
  const user = session!.user;
  // Dates follow the SCHOOL's timezone, not the platform's.
  const region = regionOf(user);
  if (!hasPermission(user.permissions, "integrity.report.read")) redirect("/dashboard");
  const { assessmentId } = params;
  const [submissions, list] = await Promise.all([
    apiGet<Serialized<AssessmentSubmissionDto>[]>(`/assessments/${assessmentId}/submissions`),
    // A PAGE, not an array. This is only used to put a title on the header, so
    // the first page is enough and a miss falls back to "Assessment" — there is
    // no get-one endpoint, and adding one to render a heading would be a route
    // for nobody.
    apiGet<Serialized<AssessmentPageDto>>("/assessments"),
  ]);
  const title = list?.items.find((a) => a.id === assessmentId)?.title ?? "Assessment";

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="assessments" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader eyebrow={<><Link href="/assessments" className="text-sm text-muted-foreground hover:underline">← Back to assessments</Link></>} title={<>{title}</>} subtitle={<>Submissions. Open one to review its integrity signals.</>} />

        {submissions === null ? (
          <Alert variant="info"><AlertTitle>Not available</AlertTitle><AlertDescription>This assessment isn&apos;t accessible to you.</AlertDescription></Alert>
        ) : submissions.length === 0 ? (
          <Alert variant="info"><AlertTitle>No submissions</AlertTitle><AlertDescription>No one has submitted yet.</AlertDescription></Alert>
        ) : (
          <Card>
            <CardContent className="p-0">
              <table className="w-full text-sm">
                <thead className="border-b border-border text-left text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Student</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-4 py-2.5 font-medium">Submitted</th>
                    <th className="px-4 py-2.5 font-medium">Signals</th>
                    <th className="px-4 py-2.5 font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {submissions.map((s) => (
                    <tr key={s.id} className="border-b border-border last:border-0">
                      <td className="px-4 py-2.5 font-medium">{s.studentName ?? "—"}</td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {s.status.replace(/_/g, " ").toLowerCase()}
                        {/* The server handed this in when the pupil's time ran
                            out: it may stop mid-sentence, and the marker should
                            know that before reading it as a finished answer. */}
                        {s.closedAtDeadline && <span className="ml-1 text-xs">· time ran out</span>}
                        {s.extraTimePercent > 0 && <span className="ml-1 text-xs">· {s.extraTimePercent}% extra time</span>}
                      </td>
                      <td className="px-4 py-2.5 text-muted-foreground">{s.submittedAt ? shortDate(s.submittedAt, region) : "—"}</td>
                      <td className="px-4 py-2.5">
                        {s.signalCount > 0 ? <Badge variant="destructive">{s.signalCount}</Badge> : <span className="text-muted-foreground">0</span>}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="flex items-center justify-end gap-3">
                          {s.hasFile && (
                            <SubmissionFileLink assessmentId={assessmentId} submissionId={s.id} fileName={s.fileName} />
                          )}
                          <Link href={`/assessments/${assessmentId}/submissions/${s.id}/integrity`} className="text-primary hover:underline">
                            Integrity report →
                          </Link>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
        )}
      </div>
    </AppShell>
  );
}
