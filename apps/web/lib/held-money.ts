// What a held balance is MADE OF, in words — for the school owed it and the
// operator paying it over. ONE definition for both screens: a breakdown written
// twice is right once.
//
// "3 payments" was true only while bill payments were the only thing held.
// Prepayments, transfers to credit and admission form fees are held too, and a
// family-facing "payments" for an applicant's form fee reads as a bill the
// school never raised.

import { HELD_MONEY_SOURCE_LABELS, type SettlementHeldDto, type Serialized } from "@sms/types";

/** "2 bill payments and 1 admission form fee" — kinds in a fixed order, counts as held. */
export function heldBreakdown(h: Pick<Serialized<SettlementHeldDto>, "sources" | "paymentCount">): string {
  // A FIXED order (the label table's), not the order rows arrived in: bill
  // payments first, the way a school thinks of its money.
  const order = Object.keys(HELD_MONEY_SOURCE_LABELS);
  const parts = [...(h.sources ?? [])]
    .filter((s) => s.count > 0)
    .sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source))
    .map((s) => `${s.count} ${s.count === 1 ? HELD_MONEY_SOURCE_LABELS[s.source].one : HELD_MONEY_SOURCE_LABELS[s.source].many}`);
  if (parts.length === 0) return `${h.paymentCount} ${h.paymentCount === 1 ? "charge" : "charges"}`;
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
