import type {
  IdNameDto,
  Serialized,
  UltimateCompetitionDto,
  UltimateEntryDto,
  UltimateLeaderboardDto,
} from "@sms/types";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet } from "@/lib/api";
import { hasPermission } from "@/lib/permissions";
import { AppShell } from "@/components/shell/AppShell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { UltimatePlay } from "@/components/game/UltimatePlay";
import { CancelUltimateButton, ConsentForm, EnrollSchoolButton } from "@/components/game/UltimateAdmin";

export const dynamic = "force-dynamic";

export default async function UltimateDetailPage({ params }: { params: { id: string } }) {
  const session = await auth();
  const user = session!.user;
  // The Games section is gated on game.leaderboard.read — the same permission
  // the AppShell nav uses. Without this the nav merely HID the link: all 18
  // pages stayed reachable by URL and fetched anyway, so the 14 roles that
  // hold no game permission generated ~200 refused API calls per pass.
  if (!hasPermission(user.permissions, "game.leaderboard.read")) redirect("/dashboard");
  const canEnter = hasPermission(user.permissions, "game.play");
  const canEnroll = hasPermission(user.permissions, "game.ultimate.enroll");
  const canConsent = hasPermission(user.permissions, "game.ultimate.consent");

  const [comps, board, entry, students, guardians] = await Promise.all([
    apiGet<Serialized<UltimateCompetitionDto>[]>("/ultimate/competitions"),
    apiGet<Serialized<UltimateLeaderboardDto>>(`/ultimate/competitions/${params.id}/leaderboard`),
    // The caller's own entry needs game.play — the platform owner watches the
    // arena without playing, and asking anyway was a refused read every visit.
    canEnter ? apiGet<Serialized<UltimateEntryDto>>(`/ultimate/competitions/${params.id}/me`) : Promise.resolve(null),
    canConsent ? apiGet<Serialized<IdNameDto>[]>("/students") : Promise.resolve(null),
    // Guardians, so consent names the person who gave it rather than only the
    // admin who recorded it. The server still verifies the pick really is a
    // guardian of the chosen pupil.
    canConsent ? apiGet<Serialized<IdNameDto>[]>("/users?kind=parent") : Promise.resolve(null),
  ]);
  const comp = (comps ?? []).find((c) => c.id === params.id) ?? null;

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="games" permissions={user.permissions}>
      <div className="space-y-6">
        <div>
          <Link href="/games/ultimate" className="text-sm text-muted-foreground hover:text-foreground">
            ← Ultimate
          </Link>
        </div>

        {!comp || !board ? (
          <Alert variant="info">
            <AlertTitle>Not found</AlertTitle>
            <AlertDescription>This competition doesn&apos;t exist or you can&apos;t access it.</AlertDescription>
          </Alert>
        ) : (
          <>
            {(canEnroll || canConsent) && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">School administration</CardTitle>
                  <CardDescription>Opt your school in, then record per-student guardian consent.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {canEnroll && <EnrollSchoolButton competitionId={comp.id} enrolled={comp.schoolEnrolled} />}
                  {canConsent && students && (
                    <div className="border-t border-border pt-4">
                      <p className="mb-3 text-sm font-medium">Guardian consent</p>
                      <ConsentForm students={students} guardians={guardians ?? []} />
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            {hasPermission(user.permissions, "game.ultimate.admin") && comp.status !== "CANCELLED" && comp.status !== "FINISHED" && (
              <CancelUltimateButton competitionId={comp.id} />
            )}
            <UltimatePlay comp={comp} initialEntry={entry} initialBoard={board} canEnter={canEnter} />
          </>
        )}
      </div>
    </AppShell>
  );
}
