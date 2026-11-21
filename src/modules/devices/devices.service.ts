import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { SecurityService } from '../security/security.service';
import { SecurityEventType } from '@prisma/client';

@Injectable()
export class DevicesService {
  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private securityService: SecurityService,
  ) {}

  async getMyDevices(userId: string) {
    return this.prisma.device.findMany({
      where: { userId, isActive: true },
      orderBy: { lastActiveAt: 'desc' },
      select: {
        id: true,
        deviceId: true,
        deviceName: true,
        deviceType: true,
        osName: true,
        osVersion: true,
        lastIpAddress: true,
        lastActiveAt: true,
        isBlocked: true,
        registeredAt: true,
      },
    });
  }

  async removeDevice(userId: string, deviceId: string, requesterId: string, requesterRole: string) {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId } });
    if (!device) {
      throw new NotFoundException({ message: 'Device not found.', code: 'DEVICE_NOT_FOUND' });
    }

    // Student can only remove their own devices; admin can remove any
    if (requesterRole !== 'ADMIN' && device.userId !== userId) {
      throw new ForbiddenException({
        message: 'You can only remove your own devices.',
        code: 'ACCESS_DENIED',
      });
    }

    await this.securityService.revokeDevice(device.userId, device.id);

    return { message: 'Device removed successfully.' };
  }

  async blockDevice(deviceId: string, reason?: string) {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId } });
    if (!device) {
      throw new NotFoundException({ message: 'Device not found.', code: 'DEVICE_NOT_FOUND' });
    }

    await this.prisma.device.update({
      where: { id: deviceId },
      data: { isBlocked: true, blockedReason: reason || 'Blocked by admin' },
    });

    // Terminate active playback sessions
    await this.prisma.videoPlaybackSession.updateMany({
      where: { deviceId, isActive: true },
      data: { isActive: false, endedAt: new Date() },
    });

    await this.prisma.offlineDownload.updateMany({
      where: { deviceId, isActive: true },
      data: { isActive: false, deletedAt: new Date() },
    });

    await this.securityService.logEvent({
      userId: device.userId,
      type: SecurityEventType.DEVICE_BLOCKED,
      description: `Device blocked: ${reason || 'No reason specified'}`,
      deviceId,
      severity: 'CRITICAL',
    });

    return { message: 'Device blocked successfully.' };
  }

  async unblockDevice(deviceId: string) {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId } });
    if (!device) {
      throw new NotFoundException({ message: 'Device not found.', code: 'DEVICE_NOT_FOUND' });
    }
    return this.prisma.device.update({
      where: { id: deviceId },
      data: { isBlocked: false, blockedReason: null },
    });
  }

  async getUserDevices(userId: string) {
    return this.prisma.device.findMany({
      where: { userId },
      orderBy: { lastActiveAt: 'desc' },
    });
  }

  async getDeviceStats() {
    const [total, blocked, activeToday] = await Promise.all([
      this.prisma.device.count({ where: { isActive: true } }),
      this.prisma.device.count({ where: { isBlocked: true } }),
      this.prisma.device.count({
        where: {
          lastActiveAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
      }),
    ]);
    return { total, blocked, activeToday };
  }
}
