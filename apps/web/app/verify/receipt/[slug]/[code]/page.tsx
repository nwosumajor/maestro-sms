import { ThemeToggle } from "@/components/shell/ThemeToggle";
import { formatMoney, type ReceiptVerificationDto, type Serialized } from "@sms/types";
import { dateTime, shortDate } from "@/lib/format";
import { apiBaseUrl } from "@/lib/env";

export const dynamic = "force-dynamic";

// PUBLIC page — no authentication, because the audience is whoever is HOLDING
// the receipt and was not party to issuing it: a sponsor, an employer
// reimbursing fees, a parent sent a PDF by someone else.
//
// It shows what the receipt itself carries — number, amount, date, pupil,
// invoice — so the holder can COMPARE a forwarded copy against the school's own
// record. Nothing the receipt does not carry: no balance, no other payments. The
// code is printed on the receipt and nowhere else.

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-border/60 py-1.5 text-sm last:border-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-medium">{value}</span>
    </div>
  );
}

const titleCase = (s: string) => s.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

export default async function VerifyReceiptPage({ params }: { params: { slug: string; code: string } }) {
  let data: Serialized<ReceiptVerificationDto> | null = null;
  try {
    const res = await fetch(`${apiBaseUrl()}/public/receipt/verify/${encodeURIComponent(params.slug)}/${encodeURIComponent(params.code)}`, { cache: "no-store" });
    if (res.ok) data = await res.json();
  } catch {
    /* API unreachable — render the not-found state, which says the same thing */
  }

  // THE ISSUING SCHOOL'S CLOCK, off the payload: a public page has no session to
  // read a region from, and the reader's clock would date a Lagos evening
  // payment a day early for anyone west of UTC.
  const region = data ? { locale: data.schoolLocale, timezone: data.schoolTimezone, currency: data.currency } : undefined;

  return (
    <main className="relative mx-auto min-h-screen max-w-2xl bg-background p-6">
      <ThemeToggle className="absolute right-4 top-4 z-20" />
      <h1 className="pr-14 text-2xl font-semibold tracking-tight">Receipt check</h1>

      {!data ? (
        <div className="mt-6 rounded-lg border border-border bg-card p-5">
          <p className="text-sm font-medium">No receipt matches that code.</p>
          <p className="mt-2 text-sm text-muted-foreground">
            Check the code on the receipt and try again — it is twelve characters, in three groups of four. If it still
            does not match, the receipt was not issued by this school.
          </p>
        </div>
      ) : (
        <>
          {data.status === "VOID" ? (
            <div className="mt-6 rounded-lg border border-destructive/50 bg-destructive/5 p-5">
              <p className="text-sm font-semibold text-destructive">This receipt has been VOIDED by {data.schoolName}.</p>
              <p className="mt-2 text-sm">
                It was issued on {shortDate(data.issuedAt, region)} and voided on{" "}
                {data.voidedAt ? shortDate(data.voidedAt, region) : "—"}. Do not rely on it; ask the school for the
                receipt that replaced it.
              </p>
            </div>
          ) : (
            <div className="mt-6 rounded-lg border border-emerald-600/40 bg-emerald-600/5 p-5">
              <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
                This is a genuine receipt issued by {data.schoolName}.
              </p>
              <p className="mt-2 text-sm">Issued on {shortDate(data.issuedAt, region)}.</p>
            </div>
          )}

          <div className="mt-5 rounded-lg border border-border bg-card p-5">
            <h2 className="text-sm font-semibold">Compare against the receipt you are holding</h2>
            <div className="mt-3">
              <Row label="Receipt number" value={data.receiptNumber} />
              <Row label="Amount received" value={formatMoney(data.amountMinor, data.currency)} />
              <Row label="Paid" value={dateTime(data.paidAt, region)} />
              <Row label="Method" value={titleCase(data.method)} />
              <Row label="Student" value={data.studentName} />
              <Row label="Invoice" value={data.invoiceReference} />
            </div>
            <p className="mt-4 text-xs text-muted-foreground">
              If any of these differ from your copy, the copy has been altered. This page shows the school&rsquo;s own
              record of this one receipt; it does not show balances or other payments.
            </p>
          </div>
        </>
      )}
    </main>
  );
}
