import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Param,
  Req,
  Headers,
  UseGuards,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Request } from 'express';
import { OfflineService } from './offline.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import { IsUUID } from 'class-validator';

class AuthorizeDownloadDto {
  @IsUUID()
  videoId: string;
}

@Controller('offline')
@UseGuards(JwtAuthGuard)
export class OfflineController {
  constructor(private readonly offlineService: OfflineService) {}

  /**
   * Authorize offline download. Mobile app only.
   * Returns DRM license metadata — never raw provider credentials.
   */
  @Post('authorize-download')
  async authorizeDownload(
    @Body() dto: AuthorizeDownloadDto,
    @CurrentUser('id') userId: string,
    @Headers('x-device-id') deviceId: string,
    @Req() req: Request,
  ) {
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      'unknown';

    return this.offlineService.authorizeDownload(userId, dto.videoId, deviceId, ipAddress);
  }

  /**
   * Heartbeat — validates offline license is still valid.
   * Mobile app calls this every 24h.
   */
  @Post(':downloadId/heartbeat')
  @HttpCode(HttpStatus.OK)
  async heartbeat(
    @Param('downloadId', ParseUUIDPipe) downloadId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.offlineService.heartbeat(userId, downloadId);
  }

  /**
   * List all offline downloads for this user.
   */
  @Get('my-downloads')
  async getMyDownloads(
    @CurrentUser('id') userId: string,
    @Headers('x-device-id') deviceId?: string,
  ) {
    return this.offlineService.getMyDownloads(userId, deviceId);
  }

  /**
   * Which device holds this student's offline downloads (one device only).
   */
  @Get('device')
  async getOfflineDevice(
    @CurrentUser('id') userId: string,
    @Headers('x-device-id') deviceId?: string,
  ) {
    return this.offlineService.getOfflineDeviceStatus(userId, deviceId);
  }

  /**
   * Make this device the offline device; revokes downloads on the old one.
   */
  @Post('device/switch')
  @HttpCode(HttpStatus.OK)
  async switchOfflineDevice(
    @CurrentUser('id') userId: string,
    @Headers('x-device-id') deviceId: string,
    @Req() req: Request,
  ) {
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      'unknown';
    return this.offlineService.switchOfflineDevice(userId, deviceId, ipAddress);
  }

  /**
   * Delete a download (student removes it from their device).
   */
  @Delete(':downloadId')
  async deleteDownload(
    @Param('downloadId', ParseUUIDPipe) downloadId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.offlineService.deleteDownload(userId, downloadId);
  }

  // ── Admin routes ───────────────────────────────────────────

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  @Delete('admin/user/:userId/revoke-all')
  async adminRevokeAll(@Param('userId', ParseUUIDPipe) targetUserId: string) {
    return this.offlineService.adminRevokeAllForUser(targetUserId);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  @Delete('admin/:downloadId')
  async adminRevoke(
    @Param('downloadId', ParseUUIDPipe) downloadId: string,
    @CurrentUser('id') adminId: string,
  ) {
    return this.offlineService.deleteDownload(adminId, downloadId, true);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/stats')
  async getStats() {
    return this.offlineService.getStats();
  }
}
