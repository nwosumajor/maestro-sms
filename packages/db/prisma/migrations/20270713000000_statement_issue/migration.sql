-- A statement of account AS ISSUED — what the downloaded PDF said, so whoever
-- holds the paper (a sponsor, an embassy, a bank, the family) can check it
-- against the school by scanning its QR code.
--
-- ONE ROW PER DISTINCT STATEMENT, not per download: `contentHash` covers the
-- pupil, the period and every printed figure, so downloading the same statement
-- again returns the SAME code, while any change (a new payment, another period)
-- is a new document with its own. Growth is bounded by statements that actually
-- differ, never by clicks.
--
-- APPEND-ONLY (rls/134): a statement somebody holds must not change under them.
CREATE TABLE "statement_issue" (
  "id"          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "schoolId"    UUID NOT NULL,
  "studentId"   UUID NOT NULL,
  "code"        TEXT NOT NULL,
  "periodFrom"  DATE NOT NULL,
  "periodTo"    DATE NOT NULL,
  "summary"     JSONB NOT NULL,
  "contentHash" TEXT NOT NULL,
  "issuedById"  UUID NOT NULL,
  "issuedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- The verification lookup: tenant-leading, because the public URL carries the
-- school's slug — the school is resolved FIRST and the code read under its GUC.
CREATE UNIQUE INDEX "statement_issue_schoolId_code_key" ON "statement_issue" ("schoolId", "code");
-- The same statement downloaded again finds its existing issue.
CREATE UNIQUE INDEX "statement_issue_schoolId_studentId_contentHash_key" ON "statement_issue" ("schoolId", "studentId", "contentHash");
CREATE INDEX "statement_issue_schoolId_idx" ON "statement_issue" ("schoolId");

ALTER TABLE "statement_issue"
  ADD CONSTRAINT "statement_issue_schoolId_fkey"
  FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
