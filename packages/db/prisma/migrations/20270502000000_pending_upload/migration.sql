-- Upload links issued and not yet confirmed. A row older than a day is an
-- abandoned upload; the abandoned-upload sweep deletes its bytes, then the row.
-- Tenant-scoped; RLS in prisma/rls/115_pending_upload_rls.sql.
CREATE TABLE "pending_upload" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "fileKey" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pending_upload_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "pending_upload_fileKey_key" ON "pending_upload"("fileKey");
-- The sweep is cross-tenant and reads the OLDEST first by age.
CREATE INDEX "pending_upload_createdAt_idx" ON "pending_upload"("createdAt");
CREATE INDEX "pending_upload_schoolId_idx" ON "pending_upload"("schoolId");

ALTER TABLE "pending_upload" ADD CONSTRAINT "pending_upload_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Scalar column + DB FK, no Prisma relation (keeps the User model lean).
ALTER TABLE "pending_upload" ADD CONSTRAINT "pending_upload_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
