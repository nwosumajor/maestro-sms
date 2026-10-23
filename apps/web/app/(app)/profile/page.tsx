import type { MyProfileDto, Serialized } from "@sms/types";
import { MODULES } from "@sms/types";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { requireModule } from "@/lib/module-gate";
import { AppShell } from "@/components/shell/AppShell";
import { PageHeader } from "@/components/shell/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { MyProfileCard } from "@/components/sis/MyProfileCard";

export const dynamic = "force-dynamic";

/**
 * The family's own school profile — the pupil's, or each of a parent's children.
 * Filled in here, submitted to the class supervisor, then approved by the school
 * office. Reachable from "School profile" in the menu, from each child on My
 * children, and from a pupil's own record; the nightly reminder names it.
 */
export default async function SchoolProfilePage() {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.SIS);
  // The same permission as the nav entry and the API route.
  if (!hasPermission(user.permissions, "student.profile.self")) redirect("/dashboard");
  // NULL IS NOT EMPTY: null means the API declined to answer, never "no pupils".
  const mine = await apiGet<Serialized<MyProfileDto>[]>("/students/my-profiles");
  const isPupil = user.roles?.includes("student") ?? false;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="profile" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader
          title={<>School profile</>}
          subtitle={
            <>
              {isPupil ? "Your details as the school holds them." : "Each of your children's details as the school holds them."} Fill in what
              is missing and press Submit: it goes to the class supervisor to check, then to the school office to approve.
            </>
          }
        />
        {mine === null ? (
          <Alert variant="destructive">
            <AlertTitle>The profile could not be loaded</AlertTitle>
            <AlertDescription>Nothing was changed. Refresh the page; if it keeps happening, tell the school office.</AlertDescription>
          </Alert>
        ) : mine.length === 0 ? (
          <Alert>
            <AlertTitle>No profile to fill in</AlertTitle>
            <AlertDescription>
              {isPupil ? "Your account is not set up as a pupil's yet." : "Your account is not linked to a child at this school yet."} Ask the
              school office to link it.
            </AlertDescription>
          </Alert>
        ) : (
          mine.map((m) => <MyProfileCard key={m.studentId} initial={m} isSelf={m.studentId === user.id} />)
        )}
      </div>
    </AppShell>
  );
}
