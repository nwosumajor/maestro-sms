// =============================================================================
// A family's question about a bill or a payment (finance stage 8c)
// =============================================================================
// "Report a problem": a guardian or pupil raises a question about one of their
// bills or payments, the finance office answers it, either side can reply, and
// it is closed with the thread kept. The thread is append-only — what was said
// to a family about their money is never edited afterwards.
// =============================================================================

export const FEE_QUERY_CATEGORIES = ["WRONG_AMOUNT", "PAID_NOT_SHOWN", "CHARGED_TWICE", "REFUND", "OTHER"] as const;
export type FeeQueryCategory = (typeof FEE_QUERY_CATEGORIES)[number];

export const FEE_QUERY_CATEGORY_LABELS: Record<FeeQueryCategory, string> = {
  WRONG_AMOUNT: "The amount looks wrong",
  PAID_NOT_SHOWN: "I paid, and it does not show",
  CHARGED_TWICE: "I was charged twice",
  REFUND: "I need money back",
  OTHER: "Something else",
};

/** OPEN: waiting on the school. ANSWERED: the school replied, waiting on the
 *  family. CLOSED: done — by either side, the thread kept. */
export const FEE_QUERY_STATUSES = ["OPEN", "ANSWERED", "CLOSED"] as const;
export type FeeQueryStatus = (typeof FEE_QUERY_STATUSES)[number];

/** A family may have at most this many questions open at once. */
export const MAX_OPEN_FEE_QUERIES = 20;
export const FEE_QUERY_MESSAGE_MAX = 2000;
