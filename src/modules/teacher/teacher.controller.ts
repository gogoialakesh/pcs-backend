import { Controller, Get, Patch, Post, Body, Param, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { TeacherService } from './teacher.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import {
  IsString, IsUUID, IsOptional, IsDateString, IsBoolean, IsNumber, IsInt, Min, MinLength, MaxLength,
} from 'class-validator';

class UpdateTeacherProfileDto {
  @IsString() @MinLength(1) @MaxLength(100) firstName: string;
  @IsString() @MinLength(1) @MaxLength(100) lastName: string;
  @IsOptional() @IsString() @MaxLength(200) displayName?: string;
  @IsOptional() @IsString() @MaxLength(2000) bio?: string;
  @IsOptional() @IsString() @MaxLength(300) qualification?: string;
  // Accepts an array or a comma-separated string
  @IsOptional() specialization?: string[] | string;
  @IsOptional() @IsInt() @Min(0) experience?: number;
}

class ScheduleLiveClassDto {
  @IsUUID() courseId: string;
  @IsOptional() @IsUUID() subjectId?: string;
  @IsString() @MinLength(3) @MaxLength(200) title: string;
  @IsOptional() @IsString() description?: string;
  @IsDateString() scheduledStart: string;
  @IsDateString() scheduledEnd: string;
  @IsOptional() @IsNumber() maxParticipants?: number;
  @IsOptional() @IsBoolean() isRecorded?: boolean;
}

@Controller('teacher')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.TEACHER)
export class TeacherController {
  constructor(private readonly teacherService: TeacherService) {}

  @Get('dashboard')
  async getDashboard(@CurrentUser('id') userId: string) {
    return this.teacherService.getDashboardOverview(userId);
  }

  @Get('courses')
  async getCourses(@CurrentUser('id') userId: string) {
    return this.teacherService.getMyCourses(userId);
  }

  @Get('courses/:courseId/content')
  async getCourseContent(
    @CurrentUser('id') userId: string,
    @Param('courseId', ParseUUIDPipe) courseId: string,
  ) {
    return this.teacherService.getCourseContent(userId, courseId);
  }

  @Get('students')
  async getStudents(@CurrentUser('id') userId: string) {
    return this.teacherService.getMyStudents(userId);
  }

  @Get('videos')
  async getVideos(@CurrentUser('id') userId: string) {
    return this.teacherService.getMyVideos(userId);
  }

  @Post('live')
  async scheduleLiveClass(
    @CurrentUser('id') userId: string,
    @Body() dto: ScheduleLiveClassDto,
  ) {
    return this.teacherService.scheduleLiveClass(userId, {
      ...dto,
      scheduledStart: new Date(dto.scheduledStart),
      scheduledEnd: new Date(dto.scheduledEnd),
    });
  }

  @Get('live/:id/attendance')
  async getClassAttendance(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.teacherService.getClassAttendance(userId, id);
  }

  @Get('analytics')
  async getAnalytics(@CurrentUser('id') userId: string) {
    return this.teacherService.getAnalytics(userId);
  }

  @Get('profile')
  async getProfile(@CurrentUser('id') userId: string) {
    return this.teacherService.getProfile(userId);
  }

  @Patch('profile')
  async updateProfile(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateTeacherProfileDto,
  ) {
    return this.teacherService.updateProfile(userId, dto);
  }
}
