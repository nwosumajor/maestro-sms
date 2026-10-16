-- One PURCHASE per gateway reference, one REFUND per provider message
-- (security finding F29). Both idempotency checks were a findFirst then a
-- separate create at READ COMMITTED, so concurrent verify calls for one paid
-- reference each passed the check and each credited the bundle. A partial
-- UNIQUE index makes the second insert fail; the service maps that P2002 to the
-- same "already credited" answer the check gives.
--
-- If an environment already holds duplicates this fails loudly rather than
-- silently keeping them: dedupe by hand first (keep the earliest row).
CREATE UNIQUE INDEX "message_credit_entry_purchase_reference_key"
  ON "message_credit_entry" ("reference")
  WHERE "reason" = 'PURCHASE' AND "reference" IS NOT NULL;

CREATE UNIQUE INDEX "message_credit_entry_refund_provider_ref_key"
  ON "message_credit_entry" ("providerRef")
  WHERE "reason" = 'REFUND' AND "providerRef" IS NOT NULL;
