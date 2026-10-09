-- The school day: when pupils and staff are expected, and how much grace a
-- late arrival gets, on the school's own clock. And, on a pupil's attendance
-- record, the moment they were seen arriving (a gate scan) — null for a
-- teacher's register mark, which carries no time.
ALTER TABLE "school" ADD COLUMN "pupilResumptionTime" TEXT;
ALTER TABLE "school" ADD COLUMN "staffResumptionTime" TEXT;
ALTER TABLE "school" ADD COLUMN "lateGraceMinutes" INTEGER;

-- attendance_record is partitioned by date; a column added to the parent
-- reaches every partition, present and future.
ALTER TABLE "attendance_record" ADD COLUMN "arrivedAt" TIMESTAMP(3);

-- STAFF RESUMPTION MOVES TO THE SCHOOL DAY. It used to live on the clock-in
-- kiosk (`lateAfter`, default 08:00). Carry each school's existing value across
-- so nobody's staff are judged against a different time tomorrow.
UPDATE "school" s SET "staffResumptionTime" = k."lateAfter"
  FROM "attendance_kiosk" k WHERE k."schoolId" = s.id;
