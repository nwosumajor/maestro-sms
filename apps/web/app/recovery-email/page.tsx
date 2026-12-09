import Link from "next/link";
import { ConfirmRecoveryEmail } from "@/components/public/ConfirmRecoveryEmail";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ThemeToggle } from "@/components/shell/ThemeToggle";

export const dynamic = "force-dynamic";

// PUBLIC page — opened from the confirmation link emailed to a NEW recovery
// address, often on a phone with no session. The signed link is the proof.
// Confirming is a button press, not a page load: mail scanners open links to
// check them, and a GET that changed an account would be confirmed by them.
export default function RecoveryEmailPage({ searchParams }: { searchParams: { token?: string } }) {
  const token = searchParams.token ?? "";
  return (
    <main className="relative grid min-h-screen place-items-center bg-background p-6">
      <ThemeToggle className="absolute right-4 top-4 z-20" />
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Confirm your email address</CardTitle>
          <CardDescription>
            School notices and password-reset links for your MAESTRO-SMS account will be sent to this address.{" "}
            <Link href="/login" className="text-primary hover:underline">Go to sign in</Link>
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ConfirmRecoveryEmail token={token} />
        </CardContent>
      </Card>
    </main>
  );
}
