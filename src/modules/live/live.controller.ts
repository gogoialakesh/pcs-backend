import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  Headers,
} from '@nestjs/common';
import { LiveService } from './live.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import {
  IsString, IsUUID, IsOptional, IsDateString, IsBoolean, IsNumber, MinLength, MaxLength,
} from 'class-validator';

class CreateLiveClassDto {
  @IsUUID() courseId: string;
  @IsOptional() @IsUUID() subjectId?: string;
  @IsOptional() @IsUUID() teacherId?: string;
  @IsString() @MinLength(3) @MaxLength(200) title: string;
  @IsOptional() @IsString() description?: string;
  @IsDateString() scheduledStart: string;
  @IsDateString() scheduledEnd: string;
  @IsOptional() @IsNumber() maxParticipants?: number;
  @IsOptional() @IsBoolean() isRecorded?: boolean;
}

@Controller('live')
@UseGuards(JwtAuthGuard)
export class LiveController {
  constructor(private readonly liveService: LiveService) {}

  // Every course's classes — staff only. Students use student/upcoming (their own courses).
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Get('upcoming')
  async getUpcoming(@Query('courseId') courseId?: string, @Query('limit') limit?: number) {
    return this.liveService.getUpcomingClasses({ courseId, limit });
  }

  @Get('my-classes')
  async getMyClasses(@CurrentUser('id') userId: string) {
    return this.liveService.getClassesForStudent(userId);
  }

  @Get('student/upcoming')
  async getStudentUpcoming(@CurrentUser('id') userId: string) {
    return this.liveService.getClassesForStudent(userId);
  }

  // ── Student: Join ─────────────────────────────────────────
  @Post(':id/join')
  async join(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @Headers('x-device-id') deviceId?: string,
  ) {
    return this.liveService.joinClass(id, userId, deviceId);
  }

  // ── Teacher routes ────────────────────────────────────────
  @UseGuards(RolesGuard)
  @Roles(Role.TEACHER, Role.ADMIN)
  @Post()
  async create(
    @Body() dto: CreateLiveClassDto,
    @CurrentUser('id') userId: string,
  ) {
    // Admin may schedule on behalf of a teacher (User id or TeacherProfile id)
    const teacherId = await this.liveService.getTeacherProfileId(dto.teacherId || userId);
    return this.liveService.createLiveClass(teacherId, {
      ...dto,
      scheduledStart: new Date(dto.scheduledStart),
      scheduledEnd: new Date(dto.scheduledEnd),
    });
  }

  @UseGuards(RolesGuard)
  @Roles(Role.TEACHER, Role.ADMIN)
  @Post(':id/start')
  async start(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: string,
  ) {
    const teacherId = userRole === Role.ADMIN ? userId : await this.liveService.getTeacherProfileId(userId);
    return this.liveService.startClass(id, teacherId, userRole);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.TEACHER, Role.ADMIN)
  @Post(':id/end')
  async end(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: string,
  ) {
    const teacherId = userRole === Role.ADMIN ? userId : await this.liveService.getTeacherProfileId(userId);
    return this.liveService.endClass(id, teacherId, userRole);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.TEACHER, Role.ADMIN, Role.STAFF)
  @Get('teacher/my-classes')
  async getTeacherClasses(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: string,
  ) {
    // Admin/staff see every class; teachers only their own
    if (userRole !== Role.TEACHER) return this.liveService.getTeacherClasses();
    const teacherId = await this.liveService.getTeacherProfileId(userId);
    return this.liveService.getTeacherClasses(teacherId);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.TEACHER, Role.ADMIN, Role.STAFF)
  @Get(':id/attendance')
  async getAttendance(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') userRole: string,
  ) {
    // Attendance lists students' names and emails: a teacher sees only their own classes
    if (userRole === Role.TEACHER) {
      await this.liveService.assertClassTeacher(id, await this.liveService.getTeacherProfileId(userId));
    }
    return this.liveService.getAttendance(id);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/stats')
  async getStats() {
    return this.liveService.getAdminStats();
  }
}
