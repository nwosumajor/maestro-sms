import { PersonMonthCalendar } from "@/components/attendance/PersonMonthCalendar";
import { ClassMonthGrid } from "@/components/attendance/ClassMonthGrid";
import { SchoolMonthBoard } from "@/components/attendance/SchoolMonthBoard";
import { SchoolDaySettings } from "@/components/attendance/SchoolDaySettings";
import type { AttendanceCalendarDto, ClassAttendanceMonthDto, SchoolAttendanceMonthDto, SchoolDaySettingsDto } from "@sms/types";
import type {
  AttendanceCompiledDto,
  AttendanceRecordDto,
  IdNameDto,
  RegisterStatusDto,
  Serialized,
} from "@sms/types";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { dateTime, regionOf, shortDate, timeOfDay, titleCase } from "@/lib/format";
import { TakeRegister } from "@/components/attendance/TakeRegister";
import { TAKE_REGISTER_ANCHOR } from "@/components/attendance/register-anchor";
import { RegisterBoard } from "@/components/attendance/RegisterBoard";
import { SweepButton } from "@/components/maintenance/SweepButton";
import { ClassAttendanceBoard } from "@/components/attendance/ClassAttendanceBoard";
import { PupilAttendanceCompiled } from "@/components/attendance/PupilAttendanceCompiled";
import { StudentPicker } from "@/components/attendance/StudentPicker";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

type Student = Serialized<IdNameDto>;
type ClassRow = Serialized<IdNameDto>;
type RegisterStatus = Serialized<RegisterStatusDto>;
type Record_ = Serialized<AttendanceRecordDto>;
/** A page of history plus the TRUE total — the total is what makes five years of
 *  records navigable instead of silently ending after the first. */
type History = { records: Record_[]; page: number; pageSize: number; total: number };
const PAGE_SIZE = 100;
type Summary = {
  from: string | null;
  to: string | null;
  present: number;
  absent: number;
  late: number;
  excused: number;
  total: number;
  percent: number | null;
  /** Registers taken for the pupil's class with no mark for them. */
  unrecorded: number;
};

const STATUS_VARIANT: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  PRESENT: "secondary",
  ABSENT: "destructive",
  LATE: "default",
  EXCUSED: "outline",
};

export default async function AttendancePage({
  searchParams,
}: {
  searchParams: { studentId?: string; page?: string; classId?: string; month?: string; gridClass?: string };
}) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.ATTENDANCE);
  // Dates follow the SCHOOL's timezone, not the platform's.
  const region = regionOf(user);
  // Gate matches this section's AppShell nav entry ("attendance.read"), so the page
  // cannot be reached by URL by someone the nav hides it from.
  if (!hasPermission(user.permissions, "attendance.read")) redirect("/dashboard");
  const canWrite = hasPermission(user.permissions, "attendance.write");
  // WHO CHASES A MISSING REGISTER. Not only the people who take one: a head
  // teacher approves the maker-checker amendment once the 7-day window has
  // closed, so they are precisely the person who needs to see the gap while it
  // can still be fixed without one. The board was gated on `attendance.write`,
  // which they do not hold.
  const canChase = canWrite || hasPermission(user.permissions, "attendance.amend.review");

  const page = Math.max(Number(searchParams.page ?? 1) || 1, 1);

  // ONE round of fetches, not two. The history and summary used to wait for the
  // student list purely to learn which student to ask about — but on every
  // navigation after the first, the URL already says. Waiting anyway cost a full
  // extra round trip on the heaviest page in the app, which on a real connection
  // is felt rather than measured. Only a first visit with no studentId still
  // needs the list first, and that case falls through to the second fetch below.
  const known = searchParams.studentId;
  const historyFor = (id: string) =>
    Promise.all([
      apiGet<History>(`/students/${id}/attendance?page=${page}&pageSize=${PAGE_SIZE}`),
      apiGet<Summary>(`/students/${id}/attendance/summary`),
      // COMPILED for audit — months by default; the card switches grain itself.
      // Same route gate and the same `assertCanAccessStudent`, so a teacher sees
      // this only for pupils they teach, exactly as the day list behaves.
      apiGet<Serialized<AttendanceCompiledDto>>(`/students/${id}/attendance/compiled?grain=month`),
    ]);

  const [students, count, registerStatus, termLock, preloaded] = await Promise.all([
    // A PAGE of the register (bounded), plus the true total so the picker can say
    // what it is not showing and search the server for the rest.
    apiGet<Student[]>("/students"),
    apiGet<{ students: number }>("/students/count"),
    // THE CLASSES THIS PERSON MAY ACTUALLY TAKE A REGISTER FOR — the server's
    // own decision, not a re-derivation of it.
    //
    // This was `/classes/mine`, gated on the `attendance.write` PERMISSION. A
    // principal holds that permission and `/classes/mine` returns all 31, so the
    // register form rendered for them; the row-scope then refused every class on
    // SAVE. They could pick a class, mark every pupil, press Save and be told
    // "Only History 101's class teacher takes its register" — the whole job
    // done, then refused. That is the dead-grant shape: a permission whose row
    // scope denies it, showing up as a form that fails rather than a control
    // that is absent.
    //
    // `canTake` is the same function the API enforces with, so the form can no
    // longer offer what the server will refuse.
    // `canChase`, NOT `canWrite` — the head teacher holds `attendance.amend.review`
    // and NOT `attendance.write`, so gating this read on the write permission
    // left them with `schoolWide` false and no boards at all: the approver of a
    // stale correction, unable to see the registers the decision turns on. That
    // is the dead grant this module has already met once, reintroduced by the
    // page shaping itself from a response it never asked for. The endpoint
    // itself requires only `attendance.read`.
    canChase ? apiGet<RegisterStatus>("/attendance/registers") : Promise.resolve(null),
    canWrite ? apiGet<{ lockBeforeDate: string | null }>("/attendance/term-lock") : Promise.resolve(null),
    known ? historyFor(known) : Promise.resolve(null),
  ]);

  // Only the classes the server says this person may take. A principal keeps
  // every register in SIGHT — the board above, the history below — and is asked
  // to CHASE an outstanding one rather than sign for a room they did not see.
  const takeable: ClassRow[] = (registerStatus?.classes ?? [])
    .filter((c) => c.canTake)
    .map((c) => ({ id: c.classId, name: c.className }) as ClassRow);

  // WHOSE PAGE IS THIS? The server's own answer, not a re-derivation.
  //
  // A class teacher who also teaches a subject elsewhere saw FOUR sections: the
  // outstanding-register board, a board of every class they teach, their own
  // register, and a pupil picker spanning every pupil they teach across all of
  // those classes. Two of the four are oversight tools for heads and
  // administrators, and together they made the page read as though the register
  // might mix classes. It never did — `canTake` is false for a class you merely
  // teach, and the roster is that CLASS's enrolment — but a screen that has to
  // be explained is a screen that will be misread, and this one is the record of
  // where a child was.
  //
  // So the page takes the shape of the reader's duty: school-wide readers keep
  // the oversight boards, and a class teacher gets their own class, first, alone.
  const schoolWide = registerStatus?.schoolWide ?? false;
  const ownRegisterOnly = takeable.length > 0 && !schoolWide;

  // The pupils this page is ABOUT. For a school-wide reader that is everyone
  // they can see; for a class teacher it is their own class, because mixing in
  // the pupils they teach elsewhere is the confusion this page is being shaped
  // to remove. One request per class they are responsible for — in practice one.
  const ownPupils = ownRegisterOnly
    ? (
        await Promise.all(
          takeable.map((c) => apiGet<{ students: Student[] }>(`/classes/${c.id}`)),
        )
      ).flatMap((r) => r?.students ?? [])
    : null;
  const list = ownPupils ?? students ?? [];
  const selectedId = known ?? list[0]?.id;
  const [history, summary, compiled] = preloaded ?? (selectedId ? await historyFor(selectedId) : [null, null, null]);
  const records = history?.records ?? (history === null && selectedId ? null : []);
  const total = history?.total ?? 0;
  const pages = Math.max(Math.ceil(total / PAGE_SIZE), 1);

  // --- THE CALENDAR VIEWS — one month, one cell per day -----------------------
  // `?month=YYYY-MM` moves every calendar on the page together; absent, each is
  // the school's current month (the server decides "current" on the school's
  // clock). The class grid's choices are the classes this reader can already
  // see on the register board — the server's list, not a re-derivation.
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(searchParams.month ?? "") ? searchParams.month : undefined;
  const gridOptions = (registerStatus?.classes ?? []).map((c) => ({ id: c.classId, name: c.className }));
  const gridClass =
    searchParams.gridClass && gridOptions.some((o) => o.id === searchParams.gridClass)
      ? searchParams.gridClass
      : ownRegisterOnly
        ? takeable[0]?.id
        : undefined;
  const [pupilCalendar, classMonth, schoolMonth, schoolDay] = await Promise.all([
    selectedId ? apiGet<Serialized<AttendanceCalendarDto>>(`/students/${selectedId}/attendance/calendar?month=${month ?? ""}`) : Promise.resolve(undefined),
    gridClass ? apiGet<Serialized<ClassAttendanceMonthDto>>(`/classes/${gridClass}/attendance/month?month=${month ?? ""}`) : Promise.resolve(undefined),
    canChase && schoolWide ? apiGet<Serialized<SchoolAttendanceMonthDto>>(`/attendance/school-month?month=${month ?? ""}`) : Promise.resolve(undefined),
    canChase ? apiGet<Serialized<SchoolDaySettingsDto>>("/attendance/school-day") : Promise.resolve(undefined),
  ]);
  const calParams = { studentId: selectedId, gridClass };
  // A handful of classes is a row of chips; more than that and the school board's
  // class names are the chooser (each links here with its grid open).
  const gridPicker =
    gridOptions.length > 1 && gridOptions.length <= 8 ? (
      <div className="flex flex-wrap gap-1.5 text-xs">
        {gridOptions.map((o) => (
          <Link
            key={o.id}
            href={`/attendance?${new URLSearchParams({ ...(selectedId ? { studentId: selectedId } : {}), gridClass: o.id, ...(month ? { month } : {}) })}`}
            scroll={false}
            className={`rounded-full border px-2 py-0.5 ${o.id === gridClass ? "border-primary bg-primary/10 font-medium" : "border-border hover:bg-muted"}`}
          >
            {o.name}
          </Link>
        ))}
      </div>
    ) : null;

  // Written once and placed twice, because WHERE it goes is the whole change and
  // a second copy of the form is how the two placements would drift apart.
  const registerCard =
    canWrite && takeable.length > 0 ? (
      // The id both boards' Take-register controls scroll to. Without it a
      // click that only changes a search parameter looks like nothing.
      <Card id={TAKE_REGISTER_ANCHOR}>
        <CardHeader>
          <CardTitle className="text-base">
            {ownRegisterOnly && takeable.length === 1 ? `Register — ${takeable[0].name}` : "Register"}
          </CardTitle>
          <CardDescription>
            {ownRegisterOnly && takeable.length === 1
              ? "Everyone starts Present — mark the exceptions and save. Pick a past date to view or correct any day's register."
              : "Pick a class and date. Today defaults everyone Present — mark the exceptions and save. Pick a past date (or a register below) to view or correct any day's register."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <TakeRegister classes={takeable} lockBeforeDate={termLock?.lockBeforeDate ?? null} initialClassId={searchParams.classId} />
        </CardContent>
      </Card>
    ) : null;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="attendance" permissions={user.permissions}>
      <div className="space-y-6">
        {/* THE HEADING FOLLOWS WHAT THIS READER CAN ACTUALLY DO. It said "Take a
            class register" to anyone holding `attendance.write` — including a
            principal, who holds it and may take none, so the page promised an
            action it does not offer. Three readings, because there are three
            jobs: take one, chase one, or read your own. */}
        <PageHeader
          title={<>Attendance</>}
          subtitle={
            <>
              {ownRegisterOnly
                ? `Your class${takeable.length === 1 ? ` — ${takeable[0].name}` : ""}. Mark today's register and review a pupil's attendance. Classes you teach a subject to are on Classes.`
                : takeable.length > 0
                  ? "Take a class register, and review a student's attendance history."
                  : canChase
                    ? "Every class's register, and which are still outstanding. A register is taken by the class teacher — a school administrator can cover one."
                    : "Your attendance history. Guardians are alerted automatically on an absence."}
            </>
          }
        />

        {/* THE REGISTER FIRST, for the person whose only duty here is their own.
            It used to sit below two oversight boards — measured at y=1426 in a
            757px viewport, four screens down for an administrator — so the one
            thing a class teacher comes to this page to do was the last thing on
            it. Oversight readers still get the boards first: they come here to
            CHECK registers, not to take one. */}
        {ownRegisterOnly && registerCard}

        {/* Missing registers first: it is the only thing on this page that is
            time-critical, and the 7-day correction window is why. */}
        {canChase && schoolWide && <RegisterBoard canConfigure={hasPermission(user.permissions, "rbac.manage")} />}

        {/* EVERY CLASS'S REGISTERS FOR THE MONTH — leadership's view of whose
            registers are not being taken, which an average hides. */}
        {schoolMonth !== undefined && <SchoolMonthBoard data={schoolMonth} region={region} base="/attendance" params={calParams} />}

        {/* THE CLASS'S MONTH — the register sheet, pupils by days. */}
        {classMonth !== undefined && (
          <ClassMonthGrid data={classMonth} region={region} base="/attendance" params={calParams} picker={gridPicker} />
        )}
        {classMonth === undefined && gridOptions.length > 0 && gridOptions.length <= 8 && (canChase || ownRegisterOnly) && (
          <Card>
            <CardContent className="flex flex-wrap items-center gap-3 py-4 text-sm">
              <span className="text-muted-foreground">See a class&rsquo;s month, day by day:</span>
              {gridPicker ?? (
                <Link href={`/attendance?gridClass=${gridOptions[0].id}`} className="hover:underline">
                  {gridOptions[0].name}
                </Link>
              )}
            </CardContent>
          </Card>
        )}

        {/* When pupils and staff are expected — what "late" is judged against. */}
        {schoolDay !== undefined && <SchoolDaySettings initial={schoolDay} canEdit={hasPermission(user.permissions, "rbac.manage")} />}

        {/* The reminder runs on its own each afternoon in the school's own time.
            The button is for the morning a head of year wants to chase now —
            and it is SCHOOL-scoped, so it reaches this school's teachers only. */}
        {canWrite && (
          <SweepButton
            path="attendance/register-reminder/run"
            label="Remind teachers now"
            help="Tells each class teacher whose register is still outstanding today. Runs on its own every afternoon."
          />
        )}

        {/* Class-by-class attendance for senior staff. Each row carries the server's
            own canTake decision, so a supervisor sees a Take-register button only for
            their class and an administrator sees one everywhere. Not drawn for a
            class teacher: every row but one would be a class they may not take,
            which is exactly what made this page look like it mixed them. */}
        {canWrite && schoolWide && <ClassAttendanceBoard />}

        {!ownRegisterOnly && registerCard}

        <div className="space-y-3">
          <StudentPicker students={list} selectedId={selectedId} total={count?.students} />

          {/* THE COMPILED RECORD, above the day log: an investigation asks how
              many days were missed in each month, term and year — not which
              Tuesday. Counting that off the log by hand is how a wrong number
              reaches a meeting. */}
          {/* THE PUPIL'S MONTH, day by day: green present, yellow late, red
              absent, grey for a school day nobody recorded. */}
          {selectedId && pupilCalendar !== undefined && (
            <PersonMonthCalendar data={pupilCalendar} region={region} base="/attendance" params={calParams} />
          )}

          {selectedId && <PupilAttendanceCompiled studentId={selectedId} initial={compiled} />}

          {/* Totals before the log. Nobody reads 200 rows to work out whether a
              child is attending, and this figure is term-scoped the same way the
              report card is, so the two cannot disagree. */}
          {/* Shown when anything is known — including a pupil the registers
              were taken WITHOUT, who has no marks at all and used to get no card. */}
          {summary && (summary.total > 0 || summary.unrecorded > 0) && (
            <Card>
              <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-2 py-4 text-sm">
                <span>
                  <span className="text-2xl font-semibold tabular-nums">{summary.percent === null ? "—" : `${summary.percent}%`}</span>{" "}
                  <span className="text-muted-foreground">attended</span>
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {summary.present} present · {summary.absent} absent · {summary.late} late
                  {summary.excused > 0 ? ` · ${summary.excused} excused` : ""}
                </span>
                <span className="text-xs text-muted-foreground">
                  {summary.from && summary.to ? `this term (${shortDate(summary.from, region)} – ${shortDate(summary.to, region)})` : "all recorded days"}
                  {" · "}
                  {summary.total} day{summary.total === 1 ? "" : "s"} recorded
                </span>
                {/* THE DAYS NOBODY RECORDED, beside the rate and never in it: the
                    rate is over the recorded days, and without this a rate over
                    part of the term reads exactly like one over all of it. */}
                {summary.unrecorded > 0 && (
                  <span className="text-xs font-medium text-amber-700 dark:text-amber-400">
                    {summary.unrecorded} day{summary.unrecorded === 1 ? "" : "s"} not recorded — a register was taken for
                    the class with no mark for this pupil
                  </span>
                )}
              </CardContent>
            </Card>
          )}

          {records === null ? (
            <Alert variant="info">
              <AlertTitle>No access</AlertTitle>
              <AlertDescription>You cannot view this student&rsquo;s attendance.</AlertDescription>
            </Alert>
          ) : records.length === 0 ? (
            <Alert variant="info">
              <AlertTitle>No records</AlertTitle>
              <AlertDescription>No attendance has been recorded yet.</AlertDescription>
            </Alert>
          ) : (
            <Card>
              <CardContent className="p-0">
                <table className="w-full text-sm">
                  {/* WHO SIGNED FOR THIS DAY, on the row. An investigation asks
                      "who marked that, and was it changed afterwards" — both were
                      one screen away and only for a reader who knew to look. */}
                  <thead className="border-b border-border text-xs text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium">Date</th>
                      <th className="px-4 py-2 text-left font-medium">Mark</th>
                      <th className="px-4 py-2 text-left font-medium">Class</th>
                      <th className="px-4 py-2 text-left font-medium">Marked</th>
                      <th className="px-4 py-2 text-left font-medium">Taken by</th>
                      <th className="px-4 py-2 text-left font-medium">Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {records.map((r) => (
                      <tr key={r.id} className="border-b border-border last:border-0">
                        <td className="px-4 py-2.5 text-muted-foreground">{shortDate(r.session.date, region)}</td>
                        <td className="px-4 py-2.5">
                          <Badge variant={STATUS_VARIANT[r.status] ?? "outline"}>{titleCase(r.status)}</Badge>
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">{r.session.className ?? "—"}</td>
                        {/* THE MINUTE, in the school's own zone. A register saved
                            at 08:05 and a gate scan at 08:41 are different facts
                            about a child, and "8 Aug" cannot tell them apart.
                            An amendment is named rather than left for the reader
                            to spot by comparing two timestamps. */}
                        <td className="px-4 py-2.5 text-muted-foreground tabular-nums">
                          {timeOfDay(r.markedAt, region)}
                          {r.amendedAt && (
                            <span className="ml-1.5 text-xs text-amber-700 dark:text-amber-500">
                              amended {dateTime(r.amendedAt, region)}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-muted-foreground">{r.session.takenBy?.name ?? "—"}</td>
                        <td className="px-4 py-2.5 text-muted-foreground">{r.note || ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {/* The history used to stop at 200 rows — about one school year —
                    with nothing to say the rest existed. The total is stated, and
                    every page of it is reachable. */}
                {total > PAGE_SIZE && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-sm">
                    <span className="text-muted-foreground tabular-nums">
                      Days {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total}
                    </span>
                    <div className="flex gap-2">
                      <Link
                        href={`/attendance?studentId=${selectedId}&page=${page - 1}`}
                        // The history table is at the foot of a long page;
                        // scrolling to the top would hide the page just turned.
                        scroll={false}
                        aria-disabled={page <= 1}
                        className={buttonVariants({
                          size: "sm",
                          variant: "outline",
                          className: page <= 1 ? "pointer-events-none opacity-50" : "",
                        })}
                      >
                        Newer
                      </Link>
                      <Link
                        href={`/attendance?studentId=${selectedId}&page=${page + 1}`}
                        // The history table is at the foot of a long page;
                        // scrolling to the top would hide the page just turned.
                        scroll={false}
                        aria-disabled={page >= pages}
                        className={buttonVariants({
                          size: "sm",
                          variant: "outline",
                          className: page >= pages ? "pointer-events-none opacity-50" : "",
                        })}
                      >
                        Older
                      </Link>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>

        {canWrite && (
          // The rollup refresh. Nightly, and it had no control — the catalogue
          // named this page and there was nothing here. It touches only ENDED
          // terms, so a register taken today is unaffected.
          <section className="rounded-lg border border-border bg-card p-4">
            <h2 className="mb-2 text-sm font-semibold">Attendance totals for finished terms</h2>
            <SweepButton
              path="attendance/rollup/refresh"
              label="Rebuild term totals"
              help="Recomputes the stored attendance percentages for terms that have ended. Runs nightly; press it after correcting an old register."
            />
          </section>
        )}
      </div>
    </AppShell>
  );
}
