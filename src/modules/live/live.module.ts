import { Module } from '@nestjs/common';
import { LiveService } from './live.service';
import { LiveController } from './live.controller';
import { LiveCronController } from './live-cron.controller';
import { LiveReminderService } from './live-reminder.service';
import { LiveRecordingService } from './live-recording.service';
import { CoursesModule } from '../courses/courses.module';
import { SecurityModule } from '../security/security.module';

@Module({
  imports: [CoursesModule, SecurityModule],
  providers: [LiveService, LiveReminderService, LiveRecordingService],
  controllers: [LiveCronController, LiveController],
  exports: [LiveService],
})
export class LiveModule {}
