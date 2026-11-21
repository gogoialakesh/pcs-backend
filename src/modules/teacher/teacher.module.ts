import { Module } from '@nestjs/common';
import { TeacherController } from './teacher.controller';
import { TeacherService } from './teacher.service';
import { CoursesModule } from '../courses/courses.module';
import { LiveModule } from '../live/live.module';

@Module({
  imports: [CoursesModule, LiveModule],
  controllers: [TeacherController],
  providers: [TeacherService],
})
export class TeacherModule {}
