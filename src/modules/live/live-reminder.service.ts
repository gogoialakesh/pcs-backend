import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LiveClassStatus } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { NotificationEmailService } from '../../common/email/notification-email.service';

const CHECK_EVERY_MS = 60_000;

/**
 * Emails enrolled students shortly before a live class starts.
 *
 * On a long-running server this checks once a minute. Serverless hosts
 * (Vercel) run no background timers, so there the same check is triggered
 * by a scheduled request to GET /live/cron/reminders.
 */
@Injectable()
export class LiveReminderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiveReminderService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private notifications: NotificationEmailService,
  ) {}

  onModuleInit() {
    if (process.env.VERCEL) return;
    this.timer = setInterval(() => {
      this.sendDueReminders().catch((err) => this.logger.error(`Reminder check failed: ${(err as Error).message}`));
    }, CHECK_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** How long before the start the reminder goes out. */
  private get leadMinutes(): number {
    return Number(this.config.get('LIVE_REMINDER_MINUTES')) || 15;
  }

  /** Sends the reminder for every class starting within the lead time. Returns how many classes were handled. */
  async sendDueReminders(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const now = new Date();
      const due = await this.prisma.liveClass.findMany({
        where: {
          status: LiveClassStatus.SCHEDULED,
          reminderSentAt: null,
          scheduledStart: { gt: now, lte: new Date(now.getTime() + this.leadMinutes * 60_000) },
        },
        select: { id: true },
      });

      let handled = 0;
      for (const { id } of due) {
        // Claim the class first, so two instances (or a timer and a cron call) never both send
        const { count } = await this.prisma.liveClass.updateMany({
          where: { id, reminderSentAt: null },
          data: { reminderSentAt: now },
        });
        if (count === 0) continue;
        this.notifications.liveClassStartingSoon(id);
        handled++;
      }
      if (handled > 0) this.logger.log(`Live class reminders queued for ${handled} class(es)`);
      return handled;
    } finally {
      this.running = false;
    }
  }
}
