import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  ParseUUIDPipe,
} from '@nestjs/common';
import { AnnouncementsService } from './announcements.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import { IsString, IsOptional, IsBoolean, IsUUID, IsDateString, MaxLength, MinLength, ValidateIf } from 'class-validator';

class CreateAnnouncementDto {
  @IsOptional() @IsUUID() courseId?: string;
  @IsString() @MinLength(3) @MaxLength(200) title: string;
  @IsString() @MinLength(5) content: string;
  @IsOptional() @IsBoolean() isPinned?: boolean;
  @IsOptional() @IsDateString() expiresAt?: string;
  /** Set false to publish without emailing students. Defaults to true. */
  @IsOptional() @IsBoolean() sendEmail?: boolean;
}

class UpdateAnnouncementDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MinLength(5) content?: string;
  @IsOptional() @IsBoolean() isPinned?: boolean;
  @IsOptional() @IsBoolean() isPublished?: boolean;
  // null removes the expiry
  @ValidateIf((o) => o.expiresAt !== null && o.expiresAt !== undefined)
  @IsDateString() expiresAt?: string | null;
}

@Controller('announcements')
export class AnnouncementsController {
  constructor(private readonly service: AnnouncementsService) {}

  @UseGuards(JwtAuthGuard)
  @Get('my')
  async getMyAnnouncements(@CurrentUser('id') userId: string) {
    return this.service.getForStudent(userId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Get()
  async getAll() {
    return this.service.getAll();
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Post()
  async create(@Body() dto: CreateAnnouncementDto) {
    return this.service.create({
      ...dto,
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : undefined,
    });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateAnnouncementDto) {
    const { expiresAt, ...rest } = dto;
    return this.service.update(id, {
      ...rest,
      ...(expiresAt !== undefined && { expiresAt: expiresAt === null ? null : new Date(expiresAt) }),
    });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Delete(':id')
  async delete(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.delete(id);
  }
}
