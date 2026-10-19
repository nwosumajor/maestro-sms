-- Finance stage 7c, part 2: settlements pulled from Paystack daily, and the
-- platform-level record of the ones the pull refused.

ALTER TABLE "settlement" ADD COLUMN "providerStatus" TEXT;
ALTER TABLE "settlement" ADD COLUMN "reportedTotalMinor" INTEGER;
-- "Do we hold this settlement anywhere?" — asked fleet-wide, so not
-- tenant-leading.
CREATE INDEX "settlement_provider_providerSettlementId_idx" ON "settlement"("provider", "providerSettlementId");

CREATE TABLE "settlement_hold" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "providerSettlementId" TEXT NOT NULL,
    "paidToSchoolId" UUID,
    "reason" TEXT NOT NULL,
    "detail" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" UUID,
    CONSTRAINT "settlement_hold_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "settlement_hold_reason_known" CHECK ("reason" IN ('FOREIGN_LINES', 'UNKNOWN_SUBACCOUNT', 'MIXED_CURRENCY'))
);
CREATE INDEX "settlement_hold_provider_providerSettlementId_idx" ON "settlement_hold"("provider", "providerSettlementId");
CREATE INDEX "settlement_hold_createdAt_idx" ON "settlement_hold"("createdAt");
-- At most one OPEN hold per provider settlement: a re-run does not pile them up.
CREATE UNIQUE INDEX "settlement_hold_open_key" ON "settlement_hold"("provider", "providerSettlementId") WHERE "resolvedAt" IS NULL;
-- NOT a tenant key: a platform table recording which school a settlement was
-- PAID TO, when that resolved to one. Named so the tenant-key rule (every
-- `schoolId` non-null, one named exception) is not stretched to cover it.
ALTER TABLE "settlement_hold" ADD CONSTRAINT "settlement_hold_paidToSchoolId_fkey" FOREIGN KEY ("paidToSchoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "settlement_hold_paidToSchoolId_idx" ON "settlement_hold"("paidToSchoolId") WHERE "paidToSchoolId" IS NOT NULL;
ALTER TABLE "settlement_hold" ADD CONSTRAINT "settlement_hold_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "settlement_hold_resolvedById_idx" ON "settlement_hold"("resolvedById") WHERE "resolvedById" IS NOT NULL;
