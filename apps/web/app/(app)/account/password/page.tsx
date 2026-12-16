import { auth } from "@/lib/auth";
import { HeaderSignOut } from "@/components/shell/HeaderSignOut";
import { PasswordChangeCard } from "@/components/auth/PasswordChangeCard";

export const dynamic = "force-dynamic";

// Standalone (no AppShell) so a password-expired user — held here by middleware —
// has a clean, focused screen with only "change password" or "sign out".
export default async function ChangePasswordPage({ searchParams }: { searchParams: { expired?: string } }) {
  const session = await auth();
  const expired = searchParams.expired === "1" || session?.user.passwordExpired;

  return (
    <main className="grid min-h-screen place-items-center bg-background bg-brand-wash p-6">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-2.5">
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-primary text-sm font-bold text-primary-foreground">
            {(session?.user.schoolName ?? "S").slice(0, 1).toUpperCase()}
          </span>
          <span className="text-sm font-semibold tracking-tight">{session?.user.schoolName ?? "Account"}</span>
        </div>
        <PasswordChangeCard reason={session?.user.firstSignIn ? "FIRST_SIGN_IN" : expired ? "EXPIRED" : "CHOSEN"} />
        {/* A client sign-out, not a Server Action: the app now has NO Server
            Actions, which takes a class of Next.js advisories (Server Action
            DoS / SSRF) off the table, and it forgets this device's offline
            lists the way every other sign-out does. */}
        <div className="mt-6">
          <HeaderSignOut label="Sign out instead" variant="link" />
        </div>
      </div>
    </main>
  );
}
