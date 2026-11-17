-- WHAT A SCHOOL COSTS TO SERVE, BESIDE WHAT IT PAYS.
--
-- The operator console showed income on three separate screens and cost on
-- none (bar a storage estimate). Three tables:
--
--   platform_cost_config          the operator's own supplier prices (one row)
--   platform_finance_month        income + usage + cost per school, per month,
--                                 per currency — written by a nightly rollup
--   platform_finance_month_state  which months are computed, and which frozen
--
-- WHY A ROLLUP and not a live report: the inputs are the payment ledger, the
-- credit ledger and every notification delivery on the platform. Aggregated
-- live they cost more every year; rolled up, the page reads at most
-- schools x 12 small rows however old the platform is, and each nightly run
-- scans one month of activity, not the lifetime.
--
-- A CLOSED MONTH IS A SNAPSHOT, like a payslip: its costs are the rates in
-- force when it closed, so changing a rate next year does not rewrite last
-- year's margin.
--
-- All three are DENY-ALL to the app role (rls/133). platform_finance_month has
-- a schoolId with a real FK to school, like every tenant-keyed table.
CREATE TABLE "platform_cost_config" (
    "id" TEXT NOT NULL,
    "smsPer1000Minor" INTEGER NOT NULL DEFAULT 0,
    "whatsappPer1000Minor" INTEGER NOT NULL DEFAULT 0,
    "emailPer1000Minor" INTEGER NOT NULL DEFAULT 0,
    "storagePerGbMonthMinor" INTEGER NOT NULL DEFAULT 0,
    "infraMonthlyMinor" BIGINT NOT NULL DEFAULT 0,
    "gatewayFees" JSONB NOT NULL DEFAULT '[]',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_cost_config_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "platform_finance_month_state" (
    "month" DATE NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),
    "ratesAt" TIMESTAMP(3),
    "schools" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "platform_finance_month_state_pkey" PRIMARY KEY ("month")
);

CREATE TABLE "platform_finance_month" (
    "schoolId" UUID NOT NULL,
    "month" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "pupils" INTEGER NOT NULL DEFAULT 0,
    "subscriptionMinor" BIGINT NOT NULL DEFAULT 0,
    "subscriptionPayments" INTEGER NOT NULL DEFAULT 0,
    "takeRateMinor" BIGINT NOT NULL DEFAULT 0,
    "takeRatePayments" INTEGER NOT NULL DEFAULT 0,
    "creditSalesMinor" BIGINT NOT NULL DEFAULT 0,
    "creditPurchases" INTEGER NOT NULL DEFAULT 0,
    "gatewayFeeMinor" BIGINT NOT NULL DEFAULT 0,
    "commissionMinor" BIGINT NOT NULL DEFAULT 0,
    "smsCount" INTEGER NOT NULL DEFAULT 0,
    "whatsappCount" INTEGER NOT NULL DEFAULT 0,
    "emailCount" INTEGER NOT NULL DEFAULT 0,
    "messagingCostMinor" BIGINT NOT NULL DEFAULT 0,
    "storageBytes" BIGINT NOT NULL DEFAULT 0,
    "storageCostMinor" BIGINT NOT NULL DEFAULT 0,
    "infraCostMinor" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "platform_finance_month_pkey" PRIMARY KEY ("schoolId", "month", "currency")
);

CREATE INDEX "platform_finance_month_month_currency_idx" ON "platform_finance_month"("month", "currency");

ALTER TABLE "platform_finance_month" ADD CONSTRAINT "platform_finance_month_schoolId_fkey"
  FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The rollup asks the credit ledger for one month's PURCHASES across every
-- school. That ledger holds a row per SMS sent, and its only indexes lead with
-- schoolId, so the question was a scan of the ledger's whole lifetime. PARTIAL
-- on the purchases alone (a handful per school per year), which Prisma cannot
-- express; the rollup states `reason = 'PURCHASE'` as a literal so the planner
-- can use it.
CREATE INDEX "message_credit_entry_purchase_createdAt_idx"
  ON "message_credit_entry" ("createdAt") WHERE reason = 'PURCHASE';
