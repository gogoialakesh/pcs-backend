import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { SecurityEventType } from '@prisma/client';

interface LogEventParams {
  userId?: string;
  type: SecurityEventType;
  description?: string;
  ipAddress?: string;
  userAgent?: string;
  deviceId?: string;
  metadata?: Record<string, any>;
  severity?: 'INFO' | 'WARN' | 'CRITICAL';
}

@Injectable()
export class SecurityService {
  private readonly logger = new Logger(SecurityService.name);

  constructor(private prisma: PrismaService) {}

  async logEvent(params: LogEventParams): Promise<void> {
    try {
      await this.prisma.securityEvent.create({
        data: {
          userId: params.userId,
          type: params.type,
          description: params.description,
          ipAddress: params.ipAddress,
          userAgent: params.userAgent?.substring(0, 512), // limit length
          deviceId: params.deviceId,
          metadata: params.metadata || {},
          severity: params.severity || 'INFO',
        },
      });

      // Also log to application logger for high severity events
      if (params.severity === 'CRITICAL') {
        this.logger.warn(
          `[SECURITY:CRITICAL] ${params.type} — userId:${params.userId} — ${params.description}`,
        );
      }
    } catch (error) {
      // Never let security logging failures break the main flow
      this.logger.error('Failed to write security event:', error);
    }
  }

  async getRecentEvents(userId: string, limit = 20) {
    return this.prisma.securityEvent.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        type: true,
        description: true,
        ipAddress: true,
        severity: true,
        createdAt: true,
        // Exclude metadata to prevent exposing sensitive details to client
      },
    });
  }

  async getSuspiciousActivity(since?: Date) {
    return this.prisma.securityEvent.findMany({
      where: {
        severity: { in: ['WARN', 'CRITICAL'] },
        createdAt: since ? { gte: since } : undefined,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        user: {
          select: { id: true, email: true, role: true },
        },
      },
    });
  }

  async getSecurityStats() {
    const [
      totalEvents,
      criticalEvents,
      failedLogins,
      newDevices,
      concurrentViolations,
    ] = await Promise.all([
      this.prisma.securityEvent.count(),
      this.prisma.securityEvent.count({ where: { severity: 'CRITICAL' } }),
      this.prisma.securityEvent.count({ where: { type: SecurityEventType.LOGIN_FAILED } }),
      this.prisma.securityEvent.count({ where: { type: SecurityEventType.NEW_DEVICE_REGISTERED } }),
      this.prisma.securityEvent.count({
        where: {
          type: {
            in: [
              SecurityEventType.CONCURRENT_SESSION_VIOLATION,
              SecurityEventType.CONCURRENT_PLAYBACK_VIOLATION,
            ],
          },
        },
      }),
    ]);

    return {
      totalEvents,
      criticalEvents,
      failedLogins,
      newDevices,
      concurrentViolations,
    };
  }

  // ── Device Management ──

  async getUserDevices(userId: string) {
    return this.prisma.device.findMany({
      where: { userId, isActive: true },
      orderBy: { lastActiveAt: 'desc' },
      select: {
        id: true,
        deviceId: true,
        deviceName: true,
        deviceType: true,
        lastIpAddress: true,
        lastActiveAt: true,
        isBlocked: true,
      },
    });
  }

  /**
   * Signs a device out: it stops counting towards the device limit and every
   * token, session, playback and offline download tied to it is ended.
   * `deviceId` is the device record id.
   */
  async revokeDevice(userId: string, deviceId: string, reason = 'DEVICE_REMOVED') {
    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, userId },
    });

    if (!device) {
      throw new NotFoundException({ message: 'Device not found.', code: 'DEVICE_NOT_FOUND' });
    }

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.device.update({ where: { id: device.id }, data: { isActive: false } }),
      // Refresh tokens reference the device record id
      this.prisma.refreshToken.updateMany({
        where: { userId, deviceId: device.id, isRevoked: false },
        data: { isRevoked: true, revokedAt: now },
      }),
      this.prisma.session.updateMany({
        where: { deviceId: device.id, isActive: true },
        data: { isActive: false, revokedAt: now, revokedReason: reason },
      }),
      this.prisma.videoPlaybackSession.updateMany({
        where: { deviceId: device.id, isActive: true },
        data: { isActive: false, endedAt: now },
      }),
      this.prisma.offlineDownload.updateMany({
        where: { deviceId: device.id, isActive: true },
        data: { isActive: false, deletedAt: now },
      }),
    ]);

    await this.logEvent({
      userId,
      type: SecurityEventType.DEVICE_REMOVED,
      description: `Device signed out: ${device.deviceName || device.deviceId}`,
      deviceId: device.id,
      metadata: { reason },
      severity: 'INFO',
    });

    return { success: true };
  }
}
