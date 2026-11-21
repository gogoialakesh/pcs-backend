import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  Res,
  NotFoundException,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Response } from 'express';
import { NotificationEmailService } from '../../common/email/notification-email.service';
import { CoursesService } from './courses.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Role } from '@prisma/client';
import {
  IsString, IsOptional, IsNumber, IsBoolean, IsEnum, IsUUID, MinLength, MaxLength, Min, ValidateIf,
} from 'class-validator';
import { CourseType, LessonType } from '@prisma/client';

class CreateCourseDto {
  @IsString() @MinLength(3) @MaxLength(200) title: string;
  // RECORDED (uploaded videos) or LIVE (live classes + their recordings). Fixed once the course exists.
  @IsOptional() @IsEnum(CourseType) type?: CourseType;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() @MaxLength(300) shortDesc?: string;
  @IsOptional() @IsString() targetExam?: string;
  @IsOptional() @IsNumber() targetYear?: number;
  @IsOptional() @IsString() language?: string;
  @IsOptional() @IsString() level?: string;
  @IsOptional() @IsNumber() durationMonths?: number;
  @IsNumber() @Min(0) price: number;
  @IsOptional() @IsNumber() @Min(0) discountPrice?: number;
}

class UpdateCourseDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) title?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() @MaxLength(300) shortDesc?: string;
  @IsOptional() @IsString() thumbnailUrl?: string;
  @IsOptional() @IsString() bannerUrl?: string;
  @IsOptional() @IsBoolean() isPublished?: boolean;
  @IsOptional() @IsBoolean() isFeatured?: boolean;
  @IsOptional() @IsNumber() @Min(0) price?: number;
  // null removes the discount
  @ValidateIf((o) => o.discountPrice !== null && o.discountPrice !== undefined)
  @IsNumber() @Min(0) discountPrice?: number | null;
  @IsOptional() @IsNumber() @Min(1) maxDevices?: number;
  @IsOptional() @IsNumber() @Min(1) maxConcurrent?: number;
  // null removes the preview
  @ValidateIf((o) => o.previewLessonId !== null && o.previewLessonId !== undefined)
  @IsUUID() previewLessonId?: string | null;
}

class ThumbnailUploadDto {
  @IsString() mimeType: string;
  @IsNumber() @Min(1) fileSize: number;
}

class CompleteThumbnailDto {
  @IsString() storageKey: string;
  @IsString() uploadToken: string;
  @IsString() mimeType: string;
}

class CreateSubjectDto {
  @IsString() @MinLength(2) @MaxLength(200) title: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() order?: number;
}

class CreateModuleDto {
  @IsString() @MinLength(2) @MaxLength(200) title: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() order?: number;
}

class CreateLessonDto {
  @IsString() @MinLength(2) @MaxLength(200) title: string;
  @IsOptional() @IsString() description?: string;
  @IsEnum(LessonType) type: LessonType;
  @IsOptional() @IsNumber() order?: number;
  @IsOptional() @IsBoolean() isFree?: boolean;
  @IsOptional() @IsString() teacherId?: string;
}

class UpdateLessonDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) title?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isPublished?: boolean;
  @IsOptional() @IsBoolean() isFree?: boolean;
  @IsOptional() @IsNumber() order?: number;
}

class AssignTeacherDto {
  // User id or TeacherProfile id
  @IsUUID() teacherId: string;
}

@Controller('courses')
export class CoursesController {
  constructor(
    private readonly coursesService: CoursesService,
    private readonly notifications: NotificationEmailService,
  ) {}

  @Public()
  @Get()
  async findPublished(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('search') search?: string,
    @Query('targetExam') targetExam?: string,
    @Query('level') level?: string,
    @Query('language') language?: string,
    @Query('price') price?: 'free' | 'paid',
    @Query('type') type?: string,
    @Query('sort') sort?: 'featured' | 'newest' | 'price_asc' | 'price_desc',
  ) {
    const courseType = type === CourseType.LIVE || type === CourseType.RECORDED ? type : undefined;
    return this.coursesService.findPublished({ page, limit, search, targetExam, level, language, price, type: courseType, sort });
  }

  @Public()
  @Get('filters')
  async getCatalogFilters() {
    return this.coursesService.getCatalogFilters();
  }

  @Public()
  @Get(':slug/details')
  async findBySlug(@Param('slug') slug: string, @CurrentUser('id') userId?: string) {
    return this.coursesService.findBySlug(slug, userId);
  }

  @Public()
  @Get('public/:id')
  async findByIdPublic(@Param('id', ParseUUIDPipe) id: string) {
    return this.coursesService.findPublicById(id);
  }

  /** Uploaded thumbnail — redirects to a short-lived signed storage URL. */
  @Public()
  @SkipThrottle()
  @Get(':id/thumbnail')
  async thumbnail(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const url = await this.coursesService.getThumbnailUrl(id);
    if (!url) throw new NotFoundException({ message: 'Thumbnail not found.', code: 'NOT_FOUND' });
    res.setHeader('Cache-Control', 'public, max-age=600');
    // Loaded by <img> on the frontend origin; Helmet's default (same-origin) blocks that.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.redirect(302, url);
  }

  @UseGuards(JwtAuthGuard)
  @Get('my/enrolled')
  async getMyEnrolled(@CurrentUser('id') userId: string) {
    return this.coursesService.getStudentCourses(userId);
  }

  // ── Admin / Teacher routes ───────────────────────────────────
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Post()
  async create(@Body() dto: CreateCourseDto) {
    return this.coursesService.create(dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() data: UpdateCourseDto) {
    return this.coursesService.update(id, data);
  }

  // Thumbnail: 1) get a presigned URL  2) browser PUTs the image to storage  3) complete

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Post(':id/thumbnail/upload-url')
  async requestThumbnailUpload(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ThumbnailUploadDto) {
    return this.coursesService.createThumbnailUploadUrl(id, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Post(':id/thumbnail')
  async completeThumbnailUpload(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CompleteThumbnailDto) {
    return this.coursesService.completeThumbnailUpload(id, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post(':courseId/subjects')
  async createSubject(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() dto: CreateSubjectDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.coursesService.assertCanEditCourse(user, courseId);
    return this.coursesService.createSubject(courseId, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post('subjects/:subjectId/modules')
  async createModule(
    @Param('subjectId', ParseUUIDPipe) subjectId: string,
    @Body() dto: CreateModuleDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForSubject(subjectId));
    return this.coursesService.createModule(subjectId, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post('modules/:moduleId/lessons')
  async createLesson(
    @Param('moduleId', ParseUUIDPipe) moduleId: string,
    @Body() dto: CreateLessonDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    if (user.role === Role.TEACHER) {
      await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForModule(moduleId));
      // Teachers always author lessons as themselves
      dto.teacherId = await this.coursesService.getTeacherProfileId(user.id);
    }
    return this.coursesService.createLesson(moduleId, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Post('subjects/:subjectId/teachers')
  async assignTeacher(
    @Param('subjectId', ParseUUIDPipe) subjectId: string,
    @Body() dto: AssignTeacherDto,
  ) {
    return this.coursesService.assignTeacher(subjectId, dto.teacherId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Delete('subjects/:subjectId/teachers/:teacherProfileId')
  async unassignTeacher(
    @Param('subjectId', ParseUUIDPipe) subjectId: string,
    @Param('teacherProfileId', ParseUUIDPipe) teacherProfileId: string,
  ) {
    return this.coursesService.unassignTeacher(subjectId, teacherProfileId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Patch('lessons/:lessonId')
  async updateLesson(
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: UpdateLessonDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForLesson(lessonId));
    return this.coursesService.updateLesson(lessonId, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Post(':courseId/enroll/:userId')
  async enroll(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() body: { expiresAt?: string; source?: string },
  ) {
    const enrollment = await this.coursesService.enrollStudent(
      userId,
      courseId,
      body.expiresAt ? new Date(body.expiresAt) : undefined,
      body.source,
    );
    this.notifications.enrolledByAdmin(userId, courseId);
    return enrollment;
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Get('admin/stats')
  async getStats() {
    return this.coursesService.getAdminStats();
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/list')
  async findAllAdmin(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('search') search?: string,
  ) {
    return this.coursesService.findAllAdmin({ page, limit, search });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Get(':id/admin')
  async findByIdAdmin(@Param('id', ParseUUIDPipe) id: string) {
    return this.coursesService.findById(id);
  }
}
