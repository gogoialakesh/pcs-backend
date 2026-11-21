import {
  Controller,
  Get,
  Delete,
  Post,
  Param,
  Body,
  UseGuards,
  ParseUUIDPipe,
} from '@nestjs/common';
import { DevicesService } from './devices.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';

@Controller('devices')
@UseGuards(JwtAuthGuard)
export class DevicesController {
  constructor(private readonly devicesService: DevicesService) {}

  @Get('my')
  async getMyDevices(@CurrentUser('id') userId: string) {
    return this.devicesService.getMyDevices(userId);
  }

  @Delete('my/:deviceId')
  async removeMyDevice(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: string,
  ) {
    return this.devicesService.removeDevice(userId, deviceId, userId, role);
  }

  // ── Admin routes ───────────────────────────────────────────
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Get('user/:userId')
  async getUserDevices(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.devicesService.getUserDevices(userId);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  @Post(':deviceId/block')
  async blockDevice(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @Body() body: { reason?: string },
  ) {
    return this.devicesService.blockDevice(deviceId, body.reason);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  @Post(':deviceId/unblock')
  async unblockDevice(@Param('deviceId', ParseUUIDPipe) deviceId: string) {
    return this.devicesService.unblockDevice(deviceId);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Delete('admin/:userId/:deviceId')
  async adminRemoveDevice(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @CurrentUser('id') requesterId: string,
    @CurrentUser('role') requesterRole: string,
  ) {
    return this.devicesService.removeDevice(userId, deviceId, requesterId, requesterRole);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/stats')
  async getStats() {
    return this.devicesService.getDeviceStats();
  }
}
