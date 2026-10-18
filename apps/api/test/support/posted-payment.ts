// =============================================================================
// A raw payment INSERT that also applies the money (finance stage 5)
// =============================================================================
// A deferred constraint trigger refuses the COMMIT of a POSTED payment whose
// allocations do not sum to its signed amount. A fixture that inserts a
// payment with raw SQL therefore has to write the allocation in the SAME
// statement — each `pool.query` is its own transaction. This wraps the INSERT
// in a data-modifying CTE that does exactly what `allocatePayment` does for a
// whole payment: one allocation to the invoice it names, a REFUND negative,
// and nothing for a payment that is not POSTED (pending moves no money).
// =============================================================================

export function withAllocation(insertPaymentSql: string): string {
  return `WITH p AS (${insertPaymentSql.trim()} RETURNING id, "schoolId", "invoiceId", "amountMinor", kind, status, "recordedById")
INSERT INTO payment_allocation (id, "schoolId", "paymentId", "invoiceId", "amountMinor", "allocatedById")
SELECT gen_random_uuid(), "schoolId", id, "invoiceId",
       CASE WHEN kind = 'REFUND' THEN -"amountMinor" ELSE "amountMinor" END, "recordedById"
  FROM p WHERE status = 'POSTED' AND "amountMinor" <> 0`;
}
