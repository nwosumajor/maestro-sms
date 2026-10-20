-- Finance stage 8c: a family's question about a bill or a payment, and the
-- thread that answers it. Policies + grants: prisma/rls/127_fee_query_rls.sql.

CREATE TABLE "fee_query" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "studentId" UUID NOT NULL,
    "invoiceId" UUID,
    "paymentId" UUID,
    "raisedById" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "assignedToId" UUID,
    "lastMessageAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),
    "closedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fee_query_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fee_query_category_known" CHECK ("category" IN ('WRONG_AMOUNT','PAID_NOT_SHOWN','CHARGED_TWICE','REFUND','OTHER')),
    CONSTRAINT "fee_query_status_known" CHECK ("status" IN ('OPEN','ANSWERED','CLOSED')),
    CONSTRAINT "fee_query_closed_has_closer" CHECK ("status" <> 'CLOSED' OR ("closedAt" IS NOT NULL AND "closedById" IS NOT NULL))
);

CREATE TABLE "fee_query_message" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "queryId" UUID NOT NULL,
    "authorId" UUID NOT NULL,
    "fromFamily" BOOLEAN NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "fee_query_message_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fee_query_message_body_sized" CHECK (length("body") BETWEEN 1 AND 2000)
);

CREATE UNIQUE INDEX "fee_query_schoolId_number_key" ON "fee_query"("schoolId", "number");
CREATE INDEX "fee_query_studentId_idx" ON "fee_query"("studentId");
CREATE INDEX "fee_query_raisedById_idx" ON "fee_query"("raisedById");
CREATE INDEX "fee_query_invoiceId_idx" ON "fee_query"("invoiceId") WHERE "invoiceId" IS NOT NULL;
CREATE INDEX "fee_query_paymentId_idx" ON "fee_query"("paymentId") WHERE "paymentId" IS NOT NULL;
-- The office's queue (open, oldest first) and the closed record (newest
-- closed first), each holding only its own rows.
CREATE INDEX "fee_query_open_idx" ON "fee_query"("schoolId", "createdAt", "id") WHERE "status" IN ('OPEN','ANSWERED');
CREATE INDEX "fee_query_closed_idx" ON "fee_query"("schoolId", "closedAt" DESC, "id" DESC) WHERE "status" = 'CLOSED';
CREATE INDEX "fee_query_message_queryId_createdAt_idx" ON "fee_query_message"("queryId", "createdAt");

ALTER TABLE "fee_query" ADD CONSTRAINT "fee_query_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query" ADD CONSTRAINT "fee_query_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query" ADD CONSTRAINT "fee_query_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query" ADD CONSTRAINT "fee_query_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query" ADD CONSTRAINT "fee_query_raisedById_fkey" FOREIGN KEY ("raisedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query" ADD CONSTRAINT "fee_query_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query" ADD CONSTRAINT "fee_query_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "fee_query_assignedToId_idx" ON "fee_query"("assignedToId") WHERE "assignedToId" IS NOT NULL;
CREATE INDEX "fee_query_closedById_idx" ON "fee_query"("closedById") WHERE "closedById" IS NOT NULL;
ALTER TABLE "fee_query_message" ADD CONSTRAINT "fee_query_message_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query_message" ADD CONSTRAINT "fee_query_message_queryId_fkey" FOREIGN KEY ("queryId") REFERENCES "fee_query"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fee_query_message" ADD CONSTRAINT "fee_query_message_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "fee_query_message_authorId_idx" ON "fee_query_message"("authorId");

-- A closed question stays closed; a message cannot be added to one.
CREATE OR REPLACE FUNCTION fee_query_transition() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'CLOSED' THEN
    RAISE EXCEPTION 'fee question % is closed and cannot change', OLD.number USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER fee_query_transition BEFORE UPDATE ON "fee_query" FOR EACH ROW EXECUTE FUNCTION fee_query_transition();

CREATE OR REPLACE FUNCTION fee_query_message_open() RETURNS trigger AS $$
BEGIN
  IF (SELECT status FROM fee_query WHERE id = NEW."queryId") = 'CLOSED' THEN
    RAISE EXCEPTION 'fee question % is closed — raise a new one', NEW."queryId" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER fee_query_message_open BEFORE INSERT ON "fee_query_message" FOR EACH ROW EXECUTE FUNCTION fee_query_message_open();
