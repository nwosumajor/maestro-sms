import Link from "next/link";
import type { LmsContentDto, Serialized } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { LoadFailure } from "@/components/ui/load-failure";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { ContentManager } from "@/components/lms/ContentManager";
import { ClassProgress } from "@/components/lms/ClassProgress";
import { LmsGradebook } from "@/components/lms/LmsGradebook";
import { SweepButton } from "@/components/maintenance/SweepButton";
import { LiveSessions } from "@/components/lms/LiveSessions";
import { Awards } from "@/components/lms/Awards";
import { PageHeader } from "@/components/shell/PageHeader";
import { ContentFilterBar } from "@/components/lms/ContentFilterBar";
import { SyllabusPanel } from "@/components/lms/SyllabusPanel";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

// Learning content for one class. Reads are relationship-scoped server-side:
// teachers/school_admin see every item (incl. drafts), students/parents see only
// PUBLISHED content (quiz answer keys stripped by the API). Authoring + the
// submit/review approval flow live in the ContentManager client island; the API
// re-checks every permission, relationship and approval transition.
export default async function ClassContentPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams?: { type?: string; status?: string };
}) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.LMS);
  // Same gate as the section index — a detail page is reachable by URL
  // whether or not the list that links to it was.
  if (!hasPermission(user.permissions, "class.read")) redirect("/dashboard");
  // Its reads need lms.content.read, which class.read does not imply (the board
  // and HR hold one and not the other) — so ask before reading, rather than
  // render the refusals as a failure to load.
  if (!hasPermission(user.permissions, "lms.content.read")) redirect("/classes");
  const classId = params.id;

  // Filtering narrows the QUERY, not the browser. A class accumulates a year of
  // content, so asking for just the quizzes should cost less, not the same.
  const qs = new URLSearchParams();
  if (searchParams?.type) qs.set("type", searchParams.type);
  if (searchParams?.status) qs.set("status", searchParams.status);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  // Fetched alongside the content, not after it: the scheme of work is the
  // first thing on the page, and a second round trip to fill it in would show
  // the plan arriving after the items it is supposed to frame.
  // The subject rule applies only to a pupil; nobody else is asked.
  const isPupil = user.roles.includes("student");
  const [content, offerings, sessions, scope] = await Promise.all([
    apiGet<Serialized<LmsContentDto>[]>(`/classes/${classId}/content${suffix}`),
    apiGet<Array<{ subjectId: string; subjectName: string; teacherId: string }>>(`/classes/${classId}/subjects`),
    apiGet<Array<{ isCurrent: boolean; terms: Array<{ id: string; name: string; isCurrent: boolean }> }>>("/academic/sessions"),
    isPupil ? apiGet<{ narrowed: boolean | null }>("/my/subject-scope") : Promise.resolve(null),
  ]);
  const currentTerm = (sessions ?? []).flatMap((x) => x.terms).find((t) => t.isCurrent) ?? null;

  const canAuthor = hasPermission(user.permissions, "lms.content.write");
  const canReview = hasPermission(user.permissions, "lms.content.approve");
  const canGrade = hasPermission(user.permissions, "grade.write");

  return (
    <AppShell
      schoolName={user.schoolName}
      userName={user.name ?? "User"}
      active="classes"
      permissions={user.permissions}
    >
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-3">
          <PageHeader title={<>Learning content</>} subtitle={<>Materials, lessons, quizzes and forum threads for this class.
              Each item goes live after two approvals — the head teacher, then the principal — and
              reaches the pupils who take its subject (untagged items reach the whole class).</>} />
          {canAuthor && (
            <Link href={`/classes/${classId}/analytics`} className={buttonVariants({ size: "sm", variant: "outline" })}>
              Analytics
            </Link>
          )}
        </div>

        {/* The plan for the term, above the items. "What is this term meant to
            cover, and where are we" is the question this page could not answer. */}
        {/* Without this the whole term plan just VANISHES when the subject list
            fails to load, which reads as "this class has no subjects". */}
        {currentTerm && offerings === null && (
          <LoadFailure what="This class&rsquo;s subjects">
            The term plan below is missing because the subject list could not be read.
          </LoadFailure>
        )}
        {currentTerm && (offerings ?? []).length > 0 && (
          <div className="space-y-3">
            {(offerings ?? []).map((o) => (
              <SyllabusPanel
                key={o.subjectId}
                classId={classId}
                subjectId={o.subjectId}
                subjectName={o.subjectName}
                termId={currentTerm.id}
                // The SAME rule the API applies (syllabus.service assertCanWrite):
                // the subject's own teacher, or school_admin/principal. It used to
                // be `canAuthor` — every teacher — so the controls drew for
                // subjects the server then refused to save (and board/junior_admin
                // were let in by the server; F38).
                canWrite={o.teacherId === user.id || user.roles.some((r) => r === "school_admin" || r === "principal")}
              />
            ))}
          </div>
        )}

        {content === null ? (
          <Alert variant="info">
            <AlertTitle>Not available</AlertTitle>
            <AlertDescription>
              This class&rsquo;s content is not available to you — you may not teach or be enrolled in it.
            </AlertDescription>
          </Alert>
        ) : (
          <>
            {/* SAY WHEN THE SUBJECT RULE FAILED OPEN, as My learning and live
                classes do: "you take them all" and "nobody has approved your
                choices yet" otherwise look identical. */}
            {scope?.narrowed === false && (
              <p className="text-xs text-muted-foreground">
                Showing every subject in this class — your subject choices for this term have not been approved yet.
              </p>
            )}
            {canAuthor && <ClassProgress classId={classId} />}
            <Awards classId={classId} canManage={canAuthor} />
            <LiveSessions
              classId={classId}
              canManage={canAuthor}
              // Reuses the offerings already read above for the scheme-of-work
              // panels — the picker needs exactly the same list.
              offerings={offerings ?? []}
              userId={user.id}
              // Who may file a session under ANY of the class's subjects. The
              // server is authoritative (`school_admin` is its school-wide set);
              // this only decides which options are worth rendering, because an
              // option the server will refuse is a form that fails on Save.
              canUseAnySubject={user.roles.includes("school_admin")}
            />
            <ContentFilterBar
              classId={classId}
              type={searchParams?.type}
              status={searchParams?.status}
              showStatus={canAuthor}
            />
            {/* The quarter-hourly notice sweep, on demand — release notices,
                "due within a day" and "overdue" — for THIS school only. */}
            {canAuthor && (
              <SweepButton
                path="lms-reminders/run"
                label="Send due reminders now"
                help="Reminders go out automatically: pupils a day before a deadline, and pupils and their parents once it has passed. This sends any that are due now, for your school."
              />
            )}
            <ContentManager
              classId={classId}
              initial={content}
              canAuthor={canAuthor}
              canReview={canReview}
              // The scheme-of-work picker needs a term: a syllabus is one
              // (class, subject, term). Already resolved above for the panel.
              termId={currentTerm?.id ?? null}
            />
            {canGrade && <LmsGradebook classId={classId} />}
          </>
        )}
      </div>
    </AppShell>
  );
}
