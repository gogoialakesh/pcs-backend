-- Indexes for lookups that grow with traffic, and one attendance row per student per class.
CREATE INDEX "video_playback_sessions_userId_isActive_idx" ON "video_playback_sessions"("userId", "isActive");
CREATE INDEX "live_classes_status_scheduledEnd_idx" ON "live_classes"("status", "scheduledEnd");
CREATE INDEX "payments_providerOrderId_idx" ON "payments"("providerOrderId");
CREATE INDEX "refresh_tokens_expiresAt_idx" ON "refresh_tokens"("expiresAt");
CREATE UNIQUE INDEX "attendances_liveClassId_userId_key" ON "attendances"("liveClassId", "userId");
