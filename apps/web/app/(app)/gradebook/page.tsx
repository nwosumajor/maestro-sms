import type { AcademicSessionDto, IdNameDto, StudentSessionReportDto, Serialized } from "@sms/types";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { MyMarks } from "@/components/gradebook/MyMarks";
import { AppShell } from "@/components/shell/AppShell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { GradingConsole } from "@/components/gradebook/GradingConsole";
import { ClassBroadsheet } from "@/components/gradebook/ClassBroadsheet";
import { SubjectAnalytics } from "@/components/gradebook/SubjectAnalytics";
import { TraitProgress } from "@/components/gradebook/TraitProgress";
import { ReportCard } from "@/components/gradebook/ReportCard";
import { SubjectPicker } from "@/components/gradebook/SubjectPicker";
import { SelectionReview } from "@/components/gradebook/SelectionReview";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

type Session = Serialized<AcademicSessionDto>;
type Named = Serialized<IdNameDto>;
type Report = Serialized<StudentSessionReportDto>;

export default async function GradebookPage() {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.GRADEBOOK);
  // Gate matches this section's AppShell nav entry ("grade.read"), so the page
  // cannot be reached by URL by someone the nav hides it from.
  if (!hasPermission(user.permissions, "grade.read")) redirect("/dashboard");
  const canGrade = hasPermission(user.permissions, "grade.write");
  const canPickSubjects = hasPermission(user.permissions, "subject.select");
  const canApproveSelections = hasPermission(user.permissions, "subject.selection.approve");
  // The whole-class score sheet is staff-facing (class supervisor / teachers /
  // leadership). Students and parents read their own report card instead; the
  // server also 404s a staff member who picks a class they don't supervise/teach.
  const isStaff = !user.roles.includes("student") && !user.roles.includes("parent");
  const canViewBroadsheet = hasPermission(user.permissions, "grade.read") && isStaff;
  // Any staff member might be a class supervisor (that's a relationship, not a
  // role), so staff always get the review panel — it renders nothing when the
  // server-scoped list is empty.
  const showReviewPanel = canGrade || canApproveSelections;

  const sessions = (await apiGet<Session[]>("/academic/sessions")) ?? [];
  const currentSession = sessions.find((s) => s.isCurrent) ?? sessions[0];

  // Teachers/admins grade; students & parents read their own / children's cards.
  // The class list also feeds the supervisor/teacher broadsheet.
  const classes = canGrade || canViewBroadsheet ? ((await apiGet<Named[]>("/classes/mine")) ?? []) : [];

  let reports: Report[] = [];
  // NULL IS NOT EMPTY: a report that failed to load must not read as "no
  // results yet" — that tells a parent their child has nothing published.
  let unloaded: string[] = [];
  if (!canGrade && currentSession) {
    // /students is relationship-scoped: a student sees themselves, a parent their children.
    const students = (await apiGet<Named[]>("/students")) ?? [];
    const fetched = await Promise.all(
      students.map((s) =>
        apiGet<Report>(`/term-results/report/${s.id}/${currentSession.id}`).catch(() => null),
      ),
    );
    reports = fetched.filter((r): r is Report => r !== null);
    unloaded = students.filter((_, i) => fetched[i] === null).map((s) => s.name);
  }

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="gradebook" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader title={<>Grades</>} subtitle={<>{canGrade
              ? "Enter each student's exam, midterm, assignment and class-note scores for a subject and term; the weighted total is calculated automatically using your school's weighting. Submitting for publication routes through head-teacher and principal approval; families see the grades, and are told, once the principal approves."
              : "Your published results for each subject, term by term, across the session."}</>} />

        {/* A pupil's own marks, assessment by assessment. The report card is
            term-WEIGHTED and shows a total; this is the detail behind it, and
            /grades/mine had no page fetching it. */}
        {!isStaff && <MyMarks />}

        {canPickSubjects && <SubjectPicker />}
        {showReviewPanel && <SelectionReview userId={user.id} canApproveFinal={canApproveSelections} />}

        {canGrade && <GradingConsole classes={classes} sessions={sessions} />}
        {canGrade && <TraitProgress classes={classes} sessions={sessions} />}
        {canViewBroadsheet && <ClassBroadsheet classes={classes} sessions={sessions} />}
        {/* Subject performance. Same staff gate as the score sheet — the SERVER
            decides whether that means "the subjects I teach" or "the school's",
            so this does not need to know the caller's role. */}
        {canViewBroadsheet && <SubjectAnalytics sessions={sessions} />}

        {unloaded.length > 0 && (
          <Alert variant="info">
            <AlertTitle>Some results did not load</AlertTitle>
            <AlertDescription>
              Could not load results for {unloaded.join(", ")}. Refresh the page to try again.
            </AlertDescription>
          </Alert>
        )}
        {/* Student / parent report cards (their own / children's). */}
        {!canGrade && reports.length > 0 && (
          <div className="space-y-6">
            {reports.map((r) => <ReportCard key={r.studentId} report={r} />)}
          </div>
        )}
        {/* Empty state only for a pure family viewer — staff have the grading /
            broadsheet panels above and shouldn't see a "no results" notice. */}
        {!canGrade && !canViewBroadsheet && reports.length === 0 && unloaded.length === 0 && (
          <Alert variant="info">
            <AlertTitle>No results yet</AlertTitle>
            <AlertDescription>
              {currentSession
                ? "No published grades to show for the current session yet. Each subject appears here once it is approved for publication — you'll get a notification when it is."
                : "The school hasn't set up an academic session yet."}
            </AlertDescription>
          </Alert>
        )}
      </div>
    </AppShell>
  );
}
