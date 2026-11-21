import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  ForbiddenException,
} from '@nestjs/common';
import { MaterialsService } from './materials.service';
import { CoursesService } from '../courses/courses.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { MaterialType, Role } from '@prisma/client';
import { IsString, IsOptional, IsEnum, IsInt, Min, MaxLength } from 'class-validator';

class RequestUploadDto {
  @IsString() @MaxLength(255) fileName: string;
  @IsString() @MaxLength(150) mimeType: string;
  @IsInt() @Min(1) fileSize: number;
}

class CompleteUploadDto {
  @IsString() @MaxLength(100) storageKey: string;
  @IsString() @MaxLength(128) uploadToken: string;
  @IsString() @MaxLength(150) mimeType: string;
  @IsString() @MaxLength(200) title: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsEnum(MaterialType) type?: MaterialType;
}

@Controller('materials')
@UseGuards(JwtAuthGuard, RolesGuard)
export class MaterialsController {
  constructor(
    private readonly materialsService: MaterialsService,
    private readonly coursesService: CoursesService,
  ) {}

  @Get('my')
  async getMyMaterials(@CurrentUser('id') userId: string) {
    return this.materialsService.getMyMaterials(userId);
  }

  @Get('lesson/:lessonId')
  async getForLesson(
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    return this.materialsService.getMaterialsForLesson(lessonId, user.id, user.role);
  }

  @Get(':id/signed-url')
  async getSignedUrl(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    return this.materialsService.getSignedUrl(id, user.id, user.role);
  }

  // Upload: 1) get a presigned URL  2) browser PUTs the file to R2  3) complete

  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post('lesson/:lessonId/upload-url')
  async requestUpload(
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: RequestUploadDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForLesson(lessonId));
    return this.materialsService.createUploadUrl(lessonId, dto);
  }

  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post('lesson/:lessonId/complete')
  async completeUpload(
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: CompleteUploadDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForLesson(lessonId));
    return this.materialsService.completeUpload(lessonId, dto);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/list')
  async listAll(@Query('search') search?: string) {
    return this.materialsService.listAll(search);
  }

  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Delete(':id')
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    const courseId = await this.materialsService.getCourseIdForMaterial(id);
    if (user.role === Role.TEACHER) {
      if (!courseId) throw new ForbiddenException({ message: 'Not authorized.', code: 'NOT_AUTHORIZED' });
      await this.coursesService.assertCanEditCourse(user, courseId);
    }
    return this.materialsService.deleteMaterial(id);
  }
}
