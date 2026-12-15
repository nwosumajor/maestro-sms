import { ThemeToggle } from "@/components/shell/ThemeToggle";
import { formatMoney, type Serialized, type StatementVerificationDto } from "@sms/types";
import { shortDate } from "@/lib/format";
import { apiBaseUrl } from "@/lib/env";

export const dynamic = "force-dynamic";

// PUBLIC page — no authentication, because the audience is whoever is HOLDING
// the statement and was not party to issuing it: a sponsor, an embassy or a
// bank asked to rely on it, a relative paying the fees.
//
// It shows the FIGURES THE STATEMENT PRINTED — period, opening, charged, paid,
// closing, per currency — so the holder can COMPARE their copy against the
// school's own record. Not the account as it stands today: that may have moved
// since, and would make a genuine older statement look forged.

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-border/60 py-1.5 text-sm last:border-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-medium tabular-nums">{value}</span>
    </div>
  );
}

export default async function VerifyStatementPage({ params }: { params: { slug: string; code: string } }) {
  let data: Serialized<StatementVerificationDto> | null = null;
  try {
    const res = await fetch(
      `${apiBaseUrl()}/public/statement/verify/${encodeURIComponent(params.slug)}/${encodeURIComponent(params.code)}`,
      { cache: "no-store" },
    );
    if (res.ok) data = await res.json();
  } catch {
    /* API unreachable — render the not-found state, which says the same thing */
  }

  // THE ISSUING SCHOOL'S CLOCK, off the payload: a public page has no session.
  const region = data ? { locale: data.schoolLocale, timezone: data.schoolTimezone, currency: data.currencies[0]?.currency ?? "NGN" } : undefined;

  return (
    <main className="relative mx-auto min-h-screen max-w-2xl bg-background p-6">
      <ThemeToggle className="absolute right-4 top-4 z-20" />
      <h1 className="pr-14 text-2xl font-semibold tracking-tight">Statement of account check</h1>

      {!data ? (
        <div className="mt-6 rounded-lg border border-border bg-card p-5">
          <p className="text-sm font-medium">No statement matches that code.</p>
          <p className="mt-2 text-sm text-muted-foreground">
            Check the code printed under the QR on the statement and try again — it is twelve characters, in three
            groups of four. If it still does not match, the statement was not issued by this school.
          </p>
        </div>
      ) : (
        <>
          <div className="mt-6 rounded-lg border border-emerald-600/40 bg-emerald-600/5 p-5">
            <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
              This is a genuine statement of account issued by {data.schoolName}.
            </p>
            <p className="mt-2 text-sm">
              For {data.studentName}, covering {data.from} to {data.to}. Issued on {shortDate(data.issuedAt, region)}.
            </p>
          </div>

          <div className="mt-5 rounded-lg border border-border bg-card p-5">
            <h2 className="text-sm font-semibold">Compare against the statement you are holding</h2>
            {data.currencies.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">The statement showed nothing billed in this period.</p>
            ) : (
              data.currencies.map((c) => (
                <div key={c.currency} className="mt-3">
                  {data!.currencies.length > 1 && <p className="text-xs font-semibold text-muted-foreground">{c.currency}</p>}
                  <Row label="Opening balance" value={formatMoney(c.openingMinor, c.currency)} />
                  <Row label="Charged in the period" value={formatMoney(c.debitsMinor, c.currency)} />
                  <Row label="Paid in the period" value={formatMoney(c.creditsMinor, c.currency)} />
                  <Row label="Closing balance (owed)" value={formatMoney(c.closingMinor, c.currency)} />
                </div>
              ))
            )}
            <p className="mt-4 text-xs text-muted-foreground">
              If any of these differ from your copy, the copy has been altered. These are the figures as the statement was
              issued; the account may have changed since. For today&rsquo;s position, ask the school.
            </p>
          </div>
        </>
      )}
    </main>
  );
}
