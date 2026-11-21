import { Controller, Get, Delete, Param, Query, UseGuards } from '@nestjs/common';
import { SecurityService } from './security.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';

@Controller('security')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SecurityController {
  constructor(private readonly securityService: SecurityService) {}

  @Get('devices')
  async getMyDevices(@CurrentUser('id') userId: string) {
    return this.securityService.getUserDevices(userId);
  }

  @Delete('devices/:id')
  async revokeDevice(
    @CurrentUser('id') userId: string,
    @Param('id') deviceId: string,
  ) {
    return this.securityService.revokeDevice(userId, deviceId);
  }

  @Get('my-activity')
  async myActivity(@CurrentUser('id') userId: string) {
    return this.securityService.getRecentEvents(userId);
  }

  @Get('events')
  @Roles(Role.ADMIN)
  async getEvents(@Query('since') since?: string) {
    return this.securityService.getSuspiciousActivity(since ? new Date(since) : undefined);
  }

  @Get('stats')
  @Roles(Role.ADMIN)
  async getStats() {
    return this.securityService.getSecurityStats();
  }
}
