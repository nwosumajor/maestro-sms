-- Files an initiator attaches to an approval request for the approvers to see.
-- Tenant-scoped; RLS lives in prisma/rls/114_workflow_attachment_rls.sql.
-- A row exists only after the server has read the uploaded bytes (arrived,
-- within the size limit, the type they claim), so `contentType` is the SNIFFED
-- type and `sha256` is what an approval records.
CREATE TABLE "workflow_attachment" (
    "id" UUID NOT NULL,
    "schoolId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "uploadedById" UUID NOT NULL,
    "fileKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_attachment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "workflow_attachment_fileKey_key" ON "workflow_attachment"("fileKey");
CREATE INDEX "workflow_attachment_schoolId_requestId_idx" ON "workflow_attachment"("schoolId", "requestId");

ALTER TABLE "workflow_attachment" ADD CONSTRAINT "workflow_attachment_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "school"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "workflow_attachment" ADD CONSTRAINT "workflow_attachment_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "workflow_request"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Scalar column + DB FK, no Prisma relation (keeps the User model lean).
ALTER TABLE "workflow_attachment" ADD CONSTRAINT "workflow_attachment_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
