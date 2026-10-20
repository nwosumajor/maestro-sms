// =============================================================================
// A pupil's fees at a glance (finance stage 8a) — the pure rule, written once
// =============================================================================
// What a family needs to know about one child's money: what is owed, how much
// of it is late, what is waiting on the school, what has been paid lately, the
// credit held, and the next bill due. PER CURRENCY — a school can bill in more
// than one, and a total across currencies is a number that means nothing.
//
// "Paid" is the sum of an invoice's ALLOCATIONS (stage 5), never of the
// payments that name it: since one payment can pay several bills, a payment's
// own invoice is only the first of them.
// =============================================================================

export interface PupilFeeInvoiceFacts {
  id: string;
  reference: string;
  currency: string;
  /** ISSUED | PARTIALLY_PAID (open) — closed invoices are not passed. */
  status: string;
  /** A calendar day, YYYY-MM-DD. */
  dueOn: string;
  totalMinor: number;
  /** Net allocations to the invoice (signed). */
  paidMinor: number;
  /** Money recorded against it, awaiting approval (signed; a refund is negative). */
  pendingMinor: number;
}

export interface PupilFeeCurrencySummary {
  currency: string;
  /** Owed on open bills, less what is already recorded and awaiting approval. */
  outstandingMinor: number;
  /** Of that, on bills past their due day. */
  overdueMinor: number;
  /** Of that, on bills not yet due. */
  notYetDueMinor: number;
  /** Recorded and awaiting the school's approval — not yet paid, not owed. */
  pendingMinor: number;
  /** Money that reached the pupil's bills in the period given (signed: a refund subtracts). */
  paidRecentlyMinor: number;
  /** The pupil's credit balance in this currency. */
  creditMinor: number;
  openInvoices: number;
  overdueInvoices: number;
  /** The open bill due soonest that is not yet late, with what is left on it. */
  nextDue: { invoiceId: string; reference: string; dueOn: string; outstandingMinor: number } | null;
}

/** What is left on one open bill — the same definition the pay-across form uses. */
export function invoiceOutstandingMinor(i: Pick<PupilFeeInvoiceFacts, "totalMinor" | "paidMinor" | "pendingMinor">): number {
  return Math.max(0, i.totalMinor - i.paidMinor - Math.max(0, i.pendingMinor));
}

/**
 * The ONE rule. `today` is the SCHOOL's calendar day (YYYY-MM-DD): a bill is
 * late from the day after its due day. A currency appears when anything is open
 * in it, any credit is held in it, or anything was paid in it recently.
 */
export function summarisePupilFees(
  invoices: readonly PupilFeeInvoiceFacts[],
  credits: ReadonlyArray<{ currency: string; balanceMinor: number }>,
  paidRecently: ReadonlyArray<{ currency: string; minor: number }>,
  today: string,
): PupilFeeCurrencySummary[] {
  const by = new Map<string, PupilFeeCurrencySummary>();
  const get = (currency: string) => {
    let s = by.get(currency);
    if (!s) {
      s = { currency, outstandingMinor: 0, overdueMinor: 0, notYetDueMinor: 0, pendingMinor: 0, paidRecentlyMinor: 0, creditMinor: 0, openInvoices: 0, overdueInvoices: 0, nextDue: null };
      by.set(currency, s);
    }
    return s;
  };
  for (const i of invoices) {
    const s = get(i.currency);
    const left = invoiceOutstandingMinor(i);
    s.openInvoices += 1;
    s.outstandingMinor += left;
    s.pendingMinor += i.pendingMinor;
    if (left > 0 && i.dueOn < today) {
      s.overdueMinor += left;
      s.overdueInvoices += 1;
    } else {
      s.notYetDueMinor += left;
      if (left > 0 && (!s.nextDue || i.dueOn < s.nextDue.dueOn || (i.dueOn === s.nextDue.dueOn && i.reference < s.nextDue.reference))) {
        s.nextDue = { invoiceId: i.id, reference: i.reference, dueOn: i.dueOn, outstandingMinor: left };
      }
    }
  }
  for (const c of credits) if (c.balanceMinor !== 0) get(c.currency).creditMinor += c.balanceMinor;
  for (const p of paidRecently) if (p.minor !== 0) get(p.currency).paidRecentlyMinor += p.minor;
  return [...by.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}
