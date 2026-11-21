import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  ParseUUIDPipe,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import { IsArray, IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

class CreateTeacherDto {
  @IsEmail({}, { message: 'Please enter a valid email address.' }) @MaxLength(255) email: string;
  @IsString() @MinLength(2) @MaxLength(50) firstName: string;
  @IsString() @MinLength(1) @MaxLength(50) lastName: string;
  @IsOptional()
  @Matches(/^[6-9]\d{9}$/, { message: 'Please enter a valid 10-digit Indian phone number.' })
  phone?: string;
  @IsOptional() @IsString() @MaxLength(200) qualification?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) specialization?: string[];
}

class UpdateProfileDto {
  @IsOptional() @IsString() @MaxLength(50) firstName?: string;
  @IsOptional() @IsString() @MaxLength(50) lastName?: string;
  @IsOptional() @IsString() @MaxLength(100) displayName?: string;
  @IsOptional() @IsString() @MaxLength(100) city?: string;
  @IsOptional() @IsString() @MaxLength(100) state?: string;
  @IsOptional() @IsString() @MaxLength(500) bio?: string;
  @IsOptional() @IsString() targetExam?: string;
  @IsOptional() targetYear?: number;
}

@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get('profile')
  async getMyProfile(@CurrentUser('id') userId: string) {
    return this.usersService.findById(userId);
  }

  @Patch('profile')
  async updateMyProfile(
    @CurrentUser('id') userId: string,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.usersService.updateStudentProfile(userId, dto);
  }

  @Get('dashboard/stats')
  async getDashboardStats(@CurrentUser('id') userId: string) {
    return this.usersService.getStudentDashboardStats(userId);
  }

  // ── Admin routes ────────────────────────────────────────────
  @Get()
  @Roles(Role.ADMIN, Role.STAFF)
  async findAll(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('role') role?: Role,
    @Query('search') search?: string,
    @Query('isActive') isActive?: string,
  ) {
    return this.usersService.findAll({
      page,
      limit,
      role,
      search,
      isActive: isActive !== undefined ? isActive === 'true' : undefined,
    });
  }

  @Get(':id')
  @Roles(Role.ADMIN, Role.STAFF)
  async findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.usersService.findById(id);
  }

  @Post('teachers')
  @Roles(Role.ADMIN)
  async createTeacher(@Body() dto: CreateTeacherDto) {
    return this.usersService.createTeacher(dto);
  }

  @Patch(':id/status')
  @Roles(Role.ADMIN)
  async updateUserStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { isActive?: boolean; role?: Role },
  ) {
    return this.usersService.adminUpdateUser(id, body);
  }
}
