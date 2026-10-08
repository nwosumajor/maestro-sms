-- The size of an uploaded lesson file (PDF material or MP4 video), read at
-- confirm, so the per-school storage report can count it. Older rows stay NULL
-- and are reported as "size not recorded", never as zero.
ALTER TABLE "lms_content" ADD COLUMN "fileSizeBytes" INTEGER;
