-- AlterTable
ALTER TABLE "courses" ADD COLUMN "thumbnailKey" TEXT,
ADD COLUMN "previewLessonId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "courses_previewLessonId_key" ON "courses"("previewLessonId");

-- AddForeignKey
ALTER TABLE "courses" ADD CONSTRAINT "courses_previewLessonId_fkey" FOREIGN KEY ("previewLessonId") REFERENCES "lessons"("id") ON DELETE SET NULL ON UPDATE CASCADE;
