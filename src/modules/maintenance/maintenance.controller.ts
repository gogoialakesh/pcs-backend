import { Controller, Get, Headers, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { MaintenanceService } from './maintenance.service';

/**
 * Scheduler entry point (Vercel Cron sends "Authorization: Bearer <CRON_SECRET>").
 * Disabled unless CRON_SECRET is set.
 */
@Controller('cron')
export class MaintenanceController {
  constructor(
    private maintenance: MaintenanceService,
    private config: ConfigService,
  ) {}

  @Public()
  @SkipThrottle()
  @Get('maintenance')
  async run(@Headers('authorization') authorization?: string) {
    const secret = this.config.get<string>('CRON_SECRET');
    if (!secret || authorization !== `Bearer ${secret}`) {
      // Same answer as an unknown route, so the endpoint is not discoverable
      throw new NotFoundException({ message: 'Not found.', code: 'NOT_FOUND' });
    }
    return this.maintenance.run();
  }
}
