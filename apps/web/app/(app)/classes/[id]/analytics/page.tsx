import Link from "next/link";
import type { LmsAnalyticsDto, Serialized, XapiStatementPageDto } from "@sms/types";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { AppShell } from "@/components/shell/AppShell";
import { LoadFailure } from "@/components/ui/load-failure";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { LmsAnalytics } from "@/components/lms/LmsAnalytics";
import { XapiActivity } from "@/components/lms/XapiActivity";
import { MasteryReport } from "@/components/lms/MasteryReport";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/shell/PageHeader";

export const dynamic = "force-dynamic";

// Per-class learning analytics (staff-of-class only — the API 404s otherwise).
// Read-only aggregation over completion, quizzes, assignments and live
// attendance; figures are signals for the teacher, never automated judgements.
export default async function ClassAnalyticsPage({ params }: { params: { id: string } }) {
  const session = await auth();
  const user = session!.user;
  // Same gate as the section index — a detail page is reachable by URL
  // whether or not the list that links to it was.
  if (!hasPermission(user.permissions, "class.read")) redirect("/dashboard");
  // Its reads need lms.content.read, which class.read does not imply (the board
  // and HR hold one and not the other) — so ask before reading, rather than
  // render the refusals as a failure to load.
  if (!hasPermission(user.permissions, "lms.content.read")) redirect("/classes");
  const classId = params.id;

  const [data, statements] = await Promise.all([
    apiGet<Serialized<LmsAnalyticsDto>>(`/classes/${classId}/analytics`),
    apiGet<Serialized<XapiStatementPageDto>>(`/xapi/statements?classId=${classId}`),
  ]);

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="classes" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-3">
          <PageHeader title={<>Learning analytics</>} subtitle={<>Engagement and performance across this class’s content. Signals for your review — never an
              automated judgement of a student.</>} />
          <Link href={`/classes/${classId}/content`} className={buttonVariants({ size: "sm", variant: "outline" })}>
            Back to content
          </Link>
        </div>

        {data === null ? (
          <Alert variant="info">
            <AlertTitle>No access</AlertTitle>
            <AlertDescription>Analytics are available to teachers of this class only.</AlertDescription>
          </Alert>
        ) : (
          <>
            <LmsAnalytics data={data} />
            {/* Read with the gradebook's own scope (the subject's teacher, or
                leadership) — the same people who push LMS marks to the card. */}
            {hasPermission(user.permissions, "grade.write") && <MasteryReport classId={classId} />}
            {statements === null ? (
              <LoadFailure what="Recent activity">
                An empty feed here would read as &ldquo;nobody has engaged with this content&rdquo;.
              </LoadFailure>
            ) : (
              <XapiActivity statements={statements.items} total={statements.total} />
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
