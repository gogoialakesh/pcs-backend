import { Controller, Get, Put, Body, Query, UseGuards } from '@nestjs/common';
import { AdminService } from './admin.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { IsObject } from 'class-validator';

class UpdateSettingsDto {
  @IsObject() settings: Record<string, string>;
}

@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.STAFF)
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('dashboard')
  async getDashboard() {
    return this.adminService.getDashboardOverview();
  }

  @Get('analytics/registrations')
  async getRegistrations(@Query('days') days?: number) {
    return this.adminService.getRegistrationTrend(days || 30);
  }

  @Get('analytics/revenue')
  async getRevenue(@Query('days') days?: number) {
    return this.adminService.getRevenueTrend(days || 30);
  }

  @Get('analytics/top-courses')
  async getTopCourses(@Query('limit') limit?: number) {
    return this.adminService.getTopCourses(limit || 10);
  }

  @Get('sessions')
  async getSessions() {
    return this.adminService.getActiveSessions();
  }

  @Get('devices')
  async getDevices(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('search') search?: string,
    @Query('blocked') blocked?: string,
  ) {
    return this.adminService.getDevices({
      page,
      limit,
      search,
      blocked: blocked === undefined ? undefined : blocked === 'true',
    });
  }

  @Get('settings')
  @Roles(Role.ADMIN)
  async getSettings() {
    return this.adminService.getSettings();
  }

  @Put('settings')
  @Roles(Role.ADMIN)
  async updateSettings(@Body() dto: UpdateSettingsDto, @CurrentUser('id') userId: string) {
    return this.adminService.updateSettings(dto.settings, userId);
  }

  @Get('health')
  @Roles(Role.ADMIN)
  async getHealth() {
    return this.adminService.getSystemHealth();
  }

  /**
   * Public health check — no auth required.
   * Used by load balancers and monitoring systems.
   * Returns minimal information to avoid information leakage.
   */
  @Public()
  @Get('ping')
  ping() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }
}
