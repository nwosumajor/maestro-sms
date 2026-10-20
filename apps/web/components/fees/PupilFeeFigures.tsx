import type { PupilFeeSummaryDto, Serialized } from "@sms/types";
import Link from "next/link";
import { money, shortDate, type DisplayRegion } from "@/lib/format";

type Currencies = Serialized<PupilFeeSummaryDto>["currencies"];

/**
 * One child's fees, PER CURRENCY (finance stage 8a) — the family page and the
 * parent's fees page both render this, from the one rule
 * (`summarisePupilFees`), so a guardian reads the same figure in both places.
 * Pending money is shown as pending, never as paid; credit is shown beside the
 * balance, never taken off it.
 */
export function PupilFeeFigures({ currencies, region, compact = false }: { currencies: Currencies; region: DisplayRegion; compact?: boolean }) {
  if (currencies.length === 0) return <p className="text-sm text-muted-foreground">No fees owed, and nothing paid lately.</p>;
  return (
    <div className="space-y-2">
      {currencies.map((c) => {
        const m = (minor: number) => money(minor, c.currency, region.locale);
        return (
          <div key={c.currency} className="text-sm">
            {currencies.length > 1 && <p className="text-xs font-medium text-muted-foreground">{c.currency}</p>}
            {c.outstandingMinor > 0 ? (
              <p>
                <span className={`font-medium ${c.overdueMinor > 0 ? "text-destructive" : ""}`}>{m(c.outstandingMinor)}</span>
                <span className="text-muted-foreground"> owed on {c.openInvoices} bill{c.openInvoices === 1 ? "" : "s"}</span>
                {c.overdueMinor > 0 && (
                  <span className="text-destructive"> · {m(c.overdueMinor)} overdue{c.overdueInvoices > 1 ? ` on ${c.overdueInvoices} bills` : ""}</span>
                )}
              </p>
            ) : (
              <p className="text-muted-foreground">Nothing owed.</p>
            )}
            {c.nextDue && (
              <p className="text-xs text-muted-foreground">
                Next due{" "}
                <Link href={`/fees/${c.nextDue.invoiceId}`} className="hover:underline">{c.nextDue.reference}</Link>
                {" "}— {m(c.nextDue.outstandingMinor)} by {shortDate(c.nextDue.dueOn, region)}
              </p>
            )}
            {!compact && (c.pendingMinor !== 0 || c.paidRecentlyMinor !== 0 || c.creditMinor !== 0) && (
              <p className="text-xs text-muted-foreground">
                {[
                  c.pendingMinor !== 0 ? `${m(c.pendingMinor)} awaiting the school's approval` : null,
                  c.paidRecentlyMinor !== 0 ? `${m(c.paidRecentlyMinor)} paid lately` : null,
                  c.creditMinor !== 0 ? `${m(c.creditMinor)} in credit` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
