-- When the "starting soon" reminder email went out, so it is sent once per class.
ALTER TABLE "live_classes" ADD COLUMN "reminderSentAt" TIMESTAMP(3);
