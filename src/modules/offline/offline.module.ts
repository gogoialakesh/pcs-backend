import { Module } from '@nestjs/common';
import { OfflineService } from './offline.service';
import { OfflineController } from './offline.controller';
import { CoursesModule } from '../courses/courses.module';
import { SecurityModule } from '../security/security.module';
import { VideosModule } from '../videos/videos.module';

@Module({
  imports: [CoursesModule, SecurityModule, VideosModule],
  providers: [OfflineService],
  controllers: [OfflineController],
  exports: [OfflineService],
})
export class OfflineModule {}
