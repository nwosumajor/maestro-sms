import type { AcademicSessionDto, ClassDto, ClassOverviewDto, PromotionBatchDto, SchoolHolidayDto, SubjectDto, Serialized, CalendarFinding } from "@sms/types";
import Link from "next/link";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { ClassAdmin } from "@/components/lms/ClassAdmin";
import { BulkEnrol } from "@/components/lms/BulkEnrol";
import { BulkClassSubjects } from "@/components/lms/BulkClassSubjects";
import { ClassGrid } from "@/components/lms/ClassGrid";
import { ClassSubjectsAdmin } from "@/components/lms/ClassSubjectsAdmin";
import { PromotionManager } from "@/components/lms/PromotionManager";
import { AcademicCalendar, type CalendarShape } from "@/components/lms/AcademicCalendar";
import { SubjectCatalogue } from "@/components/lms/SubjectCatalogue";
import { GradingPolicyCard } from "@/components/lms/GradingPolicyCard";
import { LatePolicyCard } from "@/components/lms/LatePolicyCard";
import { TermPlansCard } from "@/components/lms/TermPlansCard";
import { CalendarHealth } from "@/components/lms/CalendarHealth";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES, isStaffRoles } from "@sms/types";

export const dynamic = "force-dynamic";


export default async function ClassesPage() {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.LMS);
  // Gate matches this section's AppShell nav entry ("class.read"), so the page
  // cannot be reached by URL by someone the nav hides it from.
  if (!hasPermission(user.permissions, "class.read")) redirect("/dashboard");
  const canWrite = hasPermission(user.permissions, "class.write");
  const canManageSubjects = hasPermission(user.permissions, "subject.manage");
  // Rooms belong to the timetable. Fetched only when the caller may read them,
  // so the base-room picker is absent rather than empty-and-broken.
  const canReadRooms = hasPermission(user.permissions, "timetable.read");
  const canPromote = hasPermission(user.permissions, "class.promote");
  const canApprovePromotion = hasPermission(user.permissions, "class.promote.approve");
  const canManageAcademic = hasPermission(user.permissions, "academic.manage");
  const canReview = hasPermission(user.permissions, "lms.content.approve");
  // Server-side kind filtering: staff for teacher/supervisor pickers, parents for
  // guardian linking — students never pollute a staff picker (and the payload
  // stays small in a large school).
  const [overview, students, staff, subjects, promotions, sessions, rooms, holidays, calendarFindings, shape] = await Promise.all([
    // ONE request carries the class list AND the figures it is managed by; the
    // counts are grouped server-side, so this costs the same at sixty classes.
    apiGet<Serialized<ClassOverviewDto>[]>("/classes/overview"),
    // Roster no longer prefetched: the enrol/link controls search on demand.
    Promise.resolve(null),
    hasPermission(user.permissions, "directory.people.read") ? apiGet<{ id: string; name: string; roles: string[] }[]>("/directory/people?kind=staff") : Promise.resolve(null),
    // The guardian directory is no longer fetched at all. It existed to fill one
    // dropdown, and in a large school that is thousands of rows shipped on every
    // visit; the picker searches the server instead.
    canManageSubjects ? apiGet<SubjectDto[]>("/subjects") : Promise.resolve(null),
    canPromote ? apiGet<Serialized<PromotionBatchDto>[]>("/promotions") : Promise.resolve(null),
    canManageAcademic ? apiGet<Serialized<AcademicSessionDto>[]>("/academic/sessions") : Promise.resolve(null),
    // Offering fixed-room picker (CSP input); null (no timetable.read) hides it.
    // Rooms serve TWO controls now — the subject-offering room and a class's
    // BASE room — so the condition is "may either of them be used", and it asks
    // for `timetable.read` because that is the permission the route actually
    // requires. Gating a fetch on a different permission than the endpoint
    // checks is how a picker comes to be empty for somebody who may use it.
    (canManageSubjects || canWrite) && canReadRooms
      ? apiGet<{ id: string; name: string }[]>("/timetable/rooms")
      : Promise.resolve(null),
    canManageAcademic ? apiGet<Serialized<SchoolHolidayDto>[]>("/academic/holidays") : Promise.resolve(null),
    // What an incomplete calendar has switched off. Same source as the sessions
    // above, so the panel cannot disagree with the editor beside it.
    canManageAcademic ? apiGet<CalendarFinding[]>("/academic/health") : Promise.resolve(null),
      // The school's year shape, so the term-name choices and the quick-create
    // describe the year this school actually runs.
    canManageAcademic ? apiGet<CalendarShape>("/academic/shape") : Promise.resolve(null),
]);

  // The admin panels only need id/name/level/nextClassId/supervisorId — all of which
  // the overview already carries, so the page no longer fetches the class list twice.
  const classes: Serialized<ClassDto>[] | null =
    overview?.map((c) => ({
      id: c.id,
      name: c.name,
      level: c.level,
      nextClassId: c.nextClassId,
      supervisorId: c.supervisorId,
    })) ?? null;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="classes" permissions={user.permissions}>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-3">
          <PageHeader title={<>My classes</>} subtitle={<>Scoped to you: teachers see classes they teach, students see classes
              they are enrolled in. Enforced server-side by relationship checks on
              top of Row-Level Security.</>} />
          {canReview && (
            <Link href="/content/approvals" className={buttonVariants({ size: "sm", variant: "outline" })}>
              Content approvals
            </Link>
          )}
        </div>

        {/* THE CREATE-A-CLASS CARD, WHICH NOBODY COULD SEE.
            The condition required `students`, and `students` was hard-coded to
            null when the roster stopped being prefetched ("the enrol/link
            controls search on demand"). So the render condition kept a
            dependency the optimisation had removed, and the only place in the
            product where a class can be created has not appeared for anyone
            since — silently, because a card that does not render looks exactly
            like a card that is not meant to be there.

            `students` is optional in the component (it defaults to []), so the
            condition is now the two things actually needed: may this person
            write, and did the class list load. */}
        {canWrite && classes && staff && (
          <ClassAdmin classes={classes} students={students ?? []} users={staff} rooms={rooms ?? []} />
        )}

        {/* The bulk form sits beside its single-row sibling rather than
            replacing it: enrolling one pupil is still one control, and a class
            of thirty is no longer thirty round trips. */}
        {canWrite && classes && <BulkEnrol classes={classes} students={students ?? []} />}

        {/* The catalogue sits ABOVE the per-class assignment: you pick the
            school's subjects first, then attach them to classes. Ordering the
            page the other way round is why people typed them by hand. */}
        {/* STAFF ONLY. The server returns a pupil or a parent no plans — right,
            they teach nothing — and the card then told them "no scheme of work
            has been written for this term", which is untrue of a school that
            has written sixty. Absent, rather than asserting it. */}
        {isStaffRoles(user.roles) && <TermPlansCard />}
        {canManageSubjects && <SubjectCatalogue />}
        {/* Grading policy sits with the academic setup, beside the calendar and
            the subject list — the three things a school configures once a year. */}
        {canManageSubjects && <GradingPolicyCard canManage={canManageAcademic} />}
        {canManageSubjects && hasPermission(user.permissions, "lms.content.read") && (!user.modules || user.modules.includes(MODULES.LMS)) && (
          <LatePolicyCard canManage={canManageAcademic} />
        )}
        {canManageSubjects && classes && staff && subjects && (
          <ClassSubjectsAdmin classes={classes} subjects={subjects} users={staff} rooms={rooms ?? []} />
        )}
        {/* Setting a class up: nine subjects in one all-or-nothing write rather
            than nine submissions of the form above. */}
        {canManageSubjects && classes && staff && subjects && (
          <BulkClassSubjects classes={classes} subjects={subjects} users={staff} rooms={rooms ?? []} />
        )}

        {canManageAcademic && <CalendarHealth findings={calendarFindings ?? []} />}
        {canManageAcademic && sessions && <AcademicCalendar sessions={sessions} holidays={holidays ?? []} shape={shape} />}

        {canPromote && classes && promotions && (
          <PromotionManager
            classes={classes}
            batches={promotions}
            currentUserId={user.id}
            canApprove={canApprovePromotion}
          />
        )}

        {overview === null ? (
          <Alert variant="info">
            <AlertTitle>No access</AlertTitle>
            <AlertDescription>
              Your role does not include <code>class.read</code>, or the session
              expired.
            </AlertDescription>
          </Alert>
        ) : overview.length === 0 ? (
          <Alert variant="info">
            <AlertTitle>No classes yet</AlertTitle>
            <AlertDescription>
              You are not linked to any classes in this school.
            </AlertDescription>
          </Alert>
        ) : (
          <ClassGrid
            classes={overview}
            canEnrol={hasPermission(user.permissions, "enrollment.read")}
            // Offered only to a reader the content API will answer: the board
            // and HR hold class.read without lms.content.read, and the button
            // led them to a page whose every read was refused — shown as
            // "could not load", which is not true.
            canContent={hasPermission(user.permissions, "lms.content.read")}
            // So each card can say what the READER is to that class: the
            // register belongs to the form teacher, a subject does not.
            viewerId={user.id}
          />
        )}
      </div>
    </AppShell>
  );
}
