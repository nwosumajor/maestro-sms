-- Finance stage 7c: settlements — what providers actually paid into the
-- school's bank — and how each settled charge matched the ledger.
-- Policies + grants are in prisma/rls/124_settlement_rls.sql.

CREATE TABLE "settlement_import" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "importHash" TEXT NOT NULL,
    "fileName" TEXT,
    "rowCount" INTEGER NOT NULL,
    "settlementsCreated" INTEGER NOT NULL,
    "importedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "settlement_import_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "settlement_import_schoolId_importHash_key" ON "settlement_import"("schoolId", "importHash");
CREATE INDEX "settlement_import_schoolId_createdAt_idx" ON "settlement_import"("schoolId", "createdAt");
ALTER TABLE "settlement_import" ADD CONSTRAINT "settlement_import_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "settlement_import" ADD CONSTRAINT "settlement_import_importedById_fkey" FOREIGN KEY ("importedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "settlement_import_importedById_idx" ON "settlement_import"("importedById");

CREATE TABLE "settlement" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "importId" UUID,
    "provider" TEXT NOT NULL,
    "providerSettlementId" TEXT NOT NULL,
    "settledOn" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "grossMinor" INTEGER NOT NULL,
    "feeMinor" INTEGER NOT NULL,
    "netMinor" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "settlement_pkey" PRIMARY KEY ("id"),
    -- The totals say what the lines say, at the database too.
    CONSTRAINT "settlement_net_is_gross_less_fee" CHECK ("netMinor" = "grossMinor" - "feeMinor"),
    CONSTRAINT "settlement_source_known" CHECK ("source" IN ('API', 'CSV'))
);
CREATE UNIQUE INDEX "settlement_schoolId_provider_providerSettlementId_key" ON "settlement"("schoolId", "provider", "providerSettlementId");
CREATE INDEX "settlement_schoolId_settledOn_idx" ON "settlement"("schoolId", "settledOn");
CREATE INDEX "settlement_importId_idx" ON "settlement"("importId");
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "settlement" ADD CONSTRAINT "settlement_importId_fkey" FOREIGN KEY ("importId") REFERENCES "settlement_import"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "settlement_transaction" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "settlementId" UUID NOT NULL,
    "providerReference" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "feeMinor" INTEGER NOT NULL,
    "netMinor" INTEGER NOT NULL,
    "matchStatus" TEXT NOT NULL,
    "matchedPaymentId" UUID,
    "expectedMinor" INTEGER,
    "matchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "settlement_transaction_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "settlement_transaction_amount_positive" CHECK ("amountMinor" > 0 AND "feeMinor" >= 0 AND "feeMinor" <= "amountMinor"),
    CONSTRAINT "settlement_transaction_net_is_amount_less_fee" CHECK ("netMinor" = "amountMinor" - "feeMinor"),
    CONSTRAINT "settlement_transaction_status_known" CHECK ("matchStatus" IN ('MATCHED','AMOUNT_MISMATCH','NOT_POSTED','CURRENCY_MISMATCH','OTHER','DUPLICATE','UNMATCHED'))
);
CREATE UNIQUE INDEX "settlement_transaction_settlementId_providerReference_key" ON "settlement_transaction"("settlementId", "providerReference");
CREATE INDEX "settlement_transaction_schoolId_providerReference_idx" ON "settlement_transaction"("schoolId", "providerReference");
CREATE INDEX "settlement_transaction_schoolId_matchStatus_idx" ON "settlement_transaction"("schoolId", "matchStatus");
CREATE INDEX "settlement_transaction_matchedPaymentId_idx" ON "settlement_transaction"("matchedPaymentId");
ALTER TABLE "settlement_transaction" ADD CONSTRAINT "settlement_transaction_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "settlement_transaction" ADD CONSTRAINT "settlement_transaction_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "settlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "settlement_transaction" ADD CONSTRAINT "settlement_transaction_matchedPaymentId_fkey" FOREIGN KEY ("matchedPaymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
