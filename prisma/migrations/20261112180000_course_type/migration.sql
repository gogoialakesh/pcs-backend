-- A course is either RECORDED (uploaded videos) or LIVE (live classes and their recordings).
-- Existing courses were built from uploaded videos, so they default to RECORDED.
CREATE TYPE "CourseType" AS ENUM ('RECORDED', 'LIVE');
ALTER TABLE "courses" ADD COLUMN "type" "CourseType" NOT NULL DEFAULT 'RECORDED';
CREATE INDEX "courses_type_idx" ON "courses"("type");
