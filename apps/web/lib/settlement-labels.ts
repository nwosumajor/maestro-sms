/** What each match status means, in the words on the screen (stage 7c). */
export const SETTLEMENT_STATUS_LABEL: Record<string, { label: string; meaning: string; problem: boolean }> = {
  MATCHED: { label: "Matched", meaning: "A payment we posted, for exactly what was charged.", problem: false },
  AMOUNT_MISMATCH: { label: "Different amount", meaning: "A payment we posted, but the provider settled a different amount.", problem: true },
  NOT_POSTED: { label: "Not posted", meaning: "We hold the payment, but it is awaiting approval or was rejected — and the provider says the money arrived.", problem: true },
  CURRENCY_MISMATCH: { label: "Other currency", meaning: "The reference is ours; the currency is not. Never compared as numbers.", problem: true },
  OTHER: { label: "Ours, not a bill", meaning: "A credit purchase or an admission form fee.", problem: false },
  DUPLICATE: { label: "Settled twice", meaning: "Another settlement line already covered this charge.", problem: true },
  UNMATCHED: { label: "Not ours", meaning: "Nothing we recorded carries this reference.", problem: true },
};
