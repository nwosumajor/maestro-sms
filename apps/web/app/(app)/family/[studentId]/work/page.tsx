import type { ChildWorkDto, ChildWorkState, Serialized } from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { dateTime, regionOf } from "@/lib/format";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SubmissionFileLink } from "@/components/lms/SubmissionFileLink";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

/** In the words a parent uses — and in the order they need to act on. */
const STATE: Record<ChildWorkState, { label: string; variant: "default" | "secondary" | "outline" | "destructive" }> = {
  OVERDUE: { label: "Overdue — can still be handed in late", variant: "destructive" },
  TO_DO: { label: "To do", variant: "secondary" },
  LOCKED: { label: "Opens after earlier work", variant: "outline" },
  SUBMITTED: { label: "Handed in, awaiting marking", variant: "outline" },
  MISSED: { label: "Missed", variant: "destructive" },
  MARKED: { label: "Marked", variant: "default" },
  DONE: { label: "Done", variant: "default" },
};
const ORDER: ChildWorkState[] = ["OVERDUE", "TO_DO", "LOCKED", "SUBMITTED", "MISSED", "MARKED", "DONE"];

/**
 * ONE CHILD'S SCHOOLWORK, as their parent sees it.
 *
 * Not a to-do list for the parent — the work is the child's — but the answer to
 * "what is my child behind on?", which no screen could give: a parent could
 * open each class's content, and nothing said what had been handed in, what
 * was overdue, or what came back marked. Computed by the same rule the child's
 * own list uses, so a parent is never shown work the child cannot see.
 */
export default async function ChildWorkPage({ params }: { params: { studentId: string } }) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.LMS);
  if (!hasPermission(user.permissions, "lms.content.read")) redirect("/dashboard");
  const region = regionOf(user);
  const data = await apiGet<Serialized<ChildWorkDto>>(`/learning/pupils/${params.studentId}`);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="family" permissions={user.permissions}>
      <div className="space-y-6">
        <Link href="/family" className="text-sm text-primary hover:underline">
          ← My children
        </Link>
        {data === null ? (
          <Alert variant="info">
            <AlertTitle>Not available</AlertTitle>
            <AlertDescription>
              This child&rsquo;s schoolwork could not be shown. It is shown only to the child&rsquo;s own guardians.
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <PageHeader
              title={<>{data.studentName}&rsquo;s schoolwork</>}
              subtitle={<>Homework, quizzes and lessons set for {data.studentName}, with what needs attention first.</>}
            />
            <div className="flex flex-wrap gap-2">
              {ORDER.filter((s) => data.counts[s] > 0).map((s) => (
                <Badge key={s} variant={STATE[s].variant}>
                  {data.counts[s]} {STATE[s].label.toLowerCase()}
                </Badge>
              ))}
            </div>
            {data.truncated && (
              <Alert variant="info">
                <AlertDescription>
                  Showing the {data.items.length} most recent items; older work is not listed here, and the counts above
                  cover only what is shown.
                </AlertDescription>
              </Alert>
            )}
            {data.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing has been set for {data.studentName} yet.</p>
            ) : (
              <div className="space-y-3">
                {data.items.map((i) => (
                  <Card key={i.id}>
                    <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0 pb-2">
                      <CardTitle className="text-base">
                        {i.title}
                        <span className="block text-xs font-normal text-muted-foreground">
                          {i.className} · {i.type.toLowerCase().replace("_", " ")}
                          {i.dueAt && ` · due ${dateTime(i.dueAt, region)}`}
                        </span>
                      </CardTitle>
                      <Badge variant={STATE[i.state].variant}>{STATE[i.state].label}</Badge>
                    </CardHeader>
                    {(i.score !== null || i.feedback || i.locked || i.late || i.submission?.fileName) && (
                      <CardContent className="space-y-1 text-sm">
                        {i.score !== null && (
                          <p>
                            Score: <span className="font-medium">{i.score}</span>
                            {i.outOf !== null && ` / ${i.outOf}`}
                            {i.penaltyPercent > 0 && (
                              <span className="text-xs text-muted-foreground"> (after a {i.penaltyPercent}% late penalty)</span>
                            )}
                          </p>
                        )}
                        {i.late && i.score === null && <p className="text-xs text-muted-foreground">Handed in late.</p>}
                        {i.feedback && <p className="whitespace-pre-wrap text-muted-foreground">Teacher&rsquo;s feedback: {i.feedback}</p>}
                        {i.locked && <p className="text-xs text-muted-foreground">{i.locked}</p>}
                        {i.submission?.fileName && <SubmissionFileLink submissionId={i.submission.id} name={i.submission.fileName} />}
                      </CardContent>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
