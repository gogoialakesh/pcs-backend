import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SecurityEventType } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';

const DAY = 24 * 60 * 60 * 1000;

/** Routine, high-volume events: useful for a few weeks, then just bulk. */
const ROUTINE_EVENTS = [SecurityEventType.TOKEN_REFRESH, SecurityEventType.PLAYBACK_AUTHORIZED];

/**
 * Keeps tables that grow with every request from growing forever:
 * expired or used tokens, playback sessions whose player vanished without
 * saying goodbye, and routine security events.
 *
 * Runs hourly on a long-running server, and daily on Vercel through
 * GET /cron/maintenance (see vercel.json).
 */
@Injectable()
export class MaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaintenanceService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  onModuleInit() {
    // Serverless instances freeze between requests; the Vercel cron covers them.
    if (process.env.VERCEL || process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => {
      this.run().catch((err) => this.logger.warn(`Maintenance failed: ${err.message}`));
    }, 60 * 60 * 1000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async run() {
    const now = Date.now();
    const routineDays = Number(this.config.get('ROUTINE_EVENT_RETENTION_DAYS', 30));
    // Unset = keep every other security event (login failures, lockouts, payments …) forever
    const allEventsDays = Number(this.config.get('SECURITY_EVENT_RETENTION_DAYS', 0));

    const [refreshTokens, resetTokens, verifications, staleSessions, routineEvents, oldEvents] = await Promise.all([
      this.prisma.refreshToken.deleteMany({
        where: {
          OR: [
            { expiresAt: { lt: new Date(now - DAY) } },
            { isRevoked: true, revokedAt: { lt: new Date(now - 30 * DAY) } },
          ],
        },
      }),
      this.prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lt: new Date(now - 7 * DAY) } } }),
      this.prisma.emailVerification.deleteMany({ where: { expiresAt: { lt: new Date(now - 7 * DAY) } } }),
      // A closed tab never sends "end"; after 2 hours without a heartbeat the session is over.
      // Ended sessions are kept: they record which videos a student has watched.
      this.prisma.videoPlaybackSession.updateMany({
        where: { isActive: true, lastHeartbeatAt: { lt: new Date(now - 2 * 60 * 60 * 1000) } },
        data: { isActive: false, endedAt: new Date() },
      }),
      routineDays > 0
        ? this.prisma.securityEvent.deleteMany({
            where: { type: { in: ROUTINE_EVENTS }, createdAt: { lt: new Date(now - routineDays * DAY) } },
          })
        : Promise.resolve({ count: 0 }),
      allEventsDays > 0
        ? this.prisma.securityEvent.deleteMany({ where: { createdAt: { lt: new Date(now - allEventsDays * DAY) } } })
        : Promise.resolve({ count: 0 }),
    ]);

    const summary = {
      refreshTokensDeleted: refreshTokens.count,
      resetTokensDeleted: resetTokens.count,
      emailVerificationsDeleted: verifications.count,
      playbackSessionsClosed: staleSessions.count,
      routineEventsDeleted: routineEvents.count,
      securityEventsDeleted: oldEvents.count,
    };
    this.logger.log(`Maintenance: ${JSON.stringify(summary)}`);
    return summary;
  }
}
