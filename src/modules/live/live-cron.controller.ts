import { Controller, Get, Headers, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { LiveReminderService } from './live-reminder.service';
import { LiveRecordingService } from './live-recording.service';

/**
 * Entry point for a scheduler (for example Vercel Cron) on hosts that cannot
 * run background timers. Disabled unless CRON_SECRET is set; the caller must
 * send it as "Authorization: Bearer <CRON_SECRET>".
 */
@Controller('live/cron')
export class LiveCronController {
  constructor(
    private reminders: LiveReminderService,
    private recording: LiveRecordingService,
    private config: ConfigService,
  ) {}

  @Public()
  @SkipThrottle()
  @Get('reminders')
  async sendReminders(@Headers('authorization') authorization?: string) {
    const secret = this.config.get<string>('CRON_SECRET');
    if (!secret || authorization !== `Bearer ${secret}`) {
      // Same answer as an unknown route, so the endpoint is not discoverable
      throw new NotFoundException({ message: 'Not found.', code: 'NOT_FOUND' });
    }
    await this.recording.finalizePending().catch(() => {});
    return { classesReminded: await this.reminders.sendDueReminders() };
  }
}
