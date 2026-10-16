-- Retag admission documents ALREADY promoted into the vault (finding F26).
-- Promotion filed them as OTHER, pointing at the SAME storage object as the
-- admission submission — so that shared key is what identifies them. As OTHER
-- they were readable by any teacher of the pupil; before promotion only
-- student.profile.write holders could open them.
UPDATE "document" d
SET "type" = 'ADMISSION'
FROM "document_submission" s
WHERE s."subjectKind" = 'ADMISSION_APPLICATION'
  AND s."storageKey" = d."storageKey"
  AND d."type" = 'OTHER';
