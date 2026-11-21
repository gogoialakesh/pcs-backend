import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { Role, SecurityEventType, SubscriptionStatus, PaymentStatus } from '@prisma/client';
import { getPaginationParams, buildPaginatedResult } from '../../common/utils/pagination.util';

/** Analytics ranges: whole days, at most a year. */
const clampDays = (days: number) => Math.min(Math.max(Math.floor(Number(days) || 30), 1), 365);

// Editable platform settings and their defaults. Only these keys may be written.
export const PLATFORM_SETTING_DEFAULTS: Record<string, { value: string; description: string }> = {
  platformName: { value: 'Pragjyotish Civil Services Academy (PCS Academy)', description: 'Display name of the platform' },
  supportEmail: { value: 'pragjyotishcivilserviceacademy@gmail.com', description: 'Contact address shown to users' },
  supportPhone: { value: '+91 60010 70796', description: 'Contact phone number shown to users' },
  maxDevicesPerStudent: { value: '2', description: 'Maximum registered devices per student' },
  offlineExpiryDays: { value: '7', description: 'Days an offline download stays valid' },
  playbackTokenTtlMinutes: { value: '10', description: 'Lifetime of a video playback token' },
  allowRegistrations: { value: 'true', description: 'Whether new students can sign up' },
  maintenanceMode: { value: 'false', description: 'Show a maintenance notice to non-admin users' },
};

@Injectable()
export class AdminService {
  constructor(private prisma: PrismaService) {}

  async getDashboardOverview() {
    const now = new Date();
    const todayStart = new Date(now.setHours(0, 0, 0, 0));
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [
      totalStudents,
      activeStudents,
      totalTeachers,
      totalCourses,
      publishedCourses,
      activeSubscriptions,
      todayLiveClasses,
      activeLiveClasses,
      totalVideos,
      recentRegistrations,
      activeSessions,
      revenueStats,
      securityStats,
    ] = await Promise.all([
      this.prisma.user.count({ where: { role: Role.STUDENT } }),
      this.prisma.user.count({ where: { role: Role.STUDENT, isActive: true } }),
      this.prisma.user.count({ where: { role: Role.TEACHER } }),
      this.prisma.course.count(),
      this.prisma.course.count({ where: { isPublished: true } }),
      this.prisma.subscription.count({ where: { status: SubscriptionStatus.ACTIVE } }),
      this.prisma.liveClass.count({
        where: {
          scheduledStart: { gte: todayStart },
          status: { in: ['SCHEDULED', 'LIVE'] },
        },
      }),
      this.prisma.liveClass.count({ where: { status: 'LIVE' } }),
      this.prisma.video.count({ where: { status: 'READY' } }),
      this.prisma.user.findMany({
        where: { createdAt: { gte: sevenDaysAgo }, role: Role.STUDENT },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: {
          id: true,
          email: true,
          createdAt: true,
          studentProfile: { select: { firstName: true, lastName: true } },
        },
      }),
      this.prisma.videoPlaybackSession.count({
        where: {
          isActive: true,
          lastHeartbeatAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
        },
      }),
      this.prisma.payment.aggregate({
        where: { status: PaymentStatus.SUCCESS },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.securityEvent.count({
        where: {
          severity: { in: ['WARN', 'CRITICAL'] },
          createdAt: { gte: sevenDaysAgo },
        },
      }),
    ]);

    return {
      students: {
        total: totalStudents,
        active: activeStudents,
        recentRegistrations,
      },
      teachers: { total: totalTeachers },
      courses: { total: totalCourses, published: publishedCourses },
      subscriptions: { active: activeSubscriptions },
      liveClasses: { today: todayLiveClasses, live: activeLiveClasses },
      videos: { ready: totalVideos },
      sessions: { active: activeSessions },
      revenue: {
        total: revenueStats._sum.amount || 0,
        paymentsCount: revenueStats._count,
      },
      security: { suspiciousEvents: securityStats },
    };
  }

  // Trends are counted by the database, one row per day, instead of loading every
  // user or payment in the range into memory.
  async getRegistrationTrend(days = 30) {
    const since = new Date(Date.now() - clampDays(days) * 24 * 60 * 60 * 1000);
    const rows = await this.prisma.$queryRaw<{ date: string; count: bigint }[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS date, count(*) AS count
      FROM "users"
      WHERE "role" = 'STUDENT' AND "createdAt" >= ${since}
      GROUP BY 1 ORDER BY 1`;
    return rows.map((r) => ({ date: r.date, count: Number(r.count) }));
  }

  async getRevenueTrend(days = 30) {
    const since = new Date(Date.now() - clampDays(days) * 24 * 60 * 60 * 1000);
    const rows = await this.prisma.$queryRaw<{ date: string; revenue: unknown }[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS date, sum("amount") AS revenue
      FROM "payments"
      WHERE "status" = 'SUCCESS' AND "createdAt" >= ${since}
      GROUP BY 1 ORDER BY 1`;
    return rows.map((r) => ({ date: r.date, revenue: Number(r.revenue) }));
  }

  async getTopCourses(limit = 10) {
    return this.prisma.course.findMany({
      orderBy: { enrollments: { _count: 'desc' } },
      take: Math.min(Math.max(Number(limit) || 10, 1), 50),
      select: {
        id: true,
        title: true,
        thumbnailUrl: true,
        price: true,
        isPublished: true,
        _count: { select: { enrollments: true, liveClasses: true } },
      },
    });
  }

  async getSystemHealth() {
    const [dbCheck, activePlayback, blockedDevices] = await Promise.all([
      this.prisma.$queryRaw`SELECT 1`.then(() => 'healthy').catch(() => 'error'),
      this.prisma.videoPlaybackSession.count({ where: { isActive: true } }),
      this.prisma.device.count({ where: { isBlocked: true } }),
    ]);

    return {
      database: dbCheck,
      activePlaybackSessions: activePlayback,
      blockedDevices,
      timestamp: new Date().toISOString(),
    };
  }

  // ─── Active sessions ───────────────────────────────────────
  async getActiveSessions() {
    const [playback, activeLoginSessions] = await Promise.all([
      this.prisma.videoPlaybackSession.findMany({
        where: { isActive: true },
        orderBy: { lastHeartbeatAt: 'desc' },
        take: 200,
        select: {
          id: true,
          startedAt: true,
          lastHeartbeatAt: true,
          ipAddress: true,
          user: {
            select: {
              id: true,
              email: true,
              studentProfile: { select: { firstName: true, lastName: true } },
            },
          },
          video: { select: { id: true, title: true } },
          device: { select: { deviceName: true, deviceType: true } },
        },
      }),
      this.prisma.session.count({ where: { isActive: true, expiresAt: { gt: new Date() } } }),
    ]);
    return { playback, activePlaybackCount: playback.length, activeLoginSessions };
  }

  // ─── Devices ───────────────────────────────────────────────
  async getDevices(query: { page?: number; limit?: number; search?: string; blocked?: boolean }) {
    const page = Number(query.page) || 1;
    const { skip, take } = getPaginationParams({ page, limit: Number(query.limit) || 20 });
    const where: any = {};
    if (query.blocked !== undefined) where.isBlocked = query.blocked;
    if (query.search) {
      where.OR = [
        { deviceName: { contains: query.search, mode: 'insensitive' } },
        { user: { email: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [devices, total] = await Promise.all([
      this.prisma.device.findMany({
        where,
        skip,
        take,
        orderBy: { lastActiveAt: { sort: 'desc', nulls: 'last' } },
        select: {
          id: true,
          deviceName: true,
          deviceType: true,
          osName: true,
          osVersion: true,
          lastIpAddress: true,
          lastActiveAt: true,
          isActive: true,
          isBlocked: true,
          blockedReason: true,
          registeredAt: true,
          user: { select: { id: true, email: true } },
        },
      }),
      this.prisma.device.count({ where }),
    ]);
    return buildPaginatedResult(devices, total, page, take);
  }

  // ─── Platform settings ─────────────────────────────────────
  async getSettings() {
    const rows = await this.prisma.platformSetting.findMany({
      where: { key: { in: Object.keys(PLATFORM_SETTING_DEFAULTS) } },
    });
    const stored = new Map(rows.map((r) => [r.key, r]));
    return Object.entries(PLATFORM_SETTING_DEFAULTS).map(([key, def]) => ({
      key,
      value: stored.get(key)?.value ?? def.value,
      description: def.description,
      updatedAt: stored.get(key)?.updatedAt ?? null,
      updatedBy: stored.get(key)?.updatedBy ?? null,
    }));
  }

  async updateSettings(settings: Record<string, string>, adminUserId: string) {
    const entries = Object.entries(settings).filter(([key]) => key in PLATFORM_SETTING_DEFAULTS);
    await this.prisma.$transaction(
      entries.map(([key, value]) =>
        this.prisma.platformSetting.upsert({
          where: { key },
          update: { value: String(value), updatedBy: adminUserId },
          create: {
            key,
            value: String(value),
            description: PLATFORM_SETTING_DEFAULTS[key].description,
            updatedBy: adminUserId,
          },
        }),
      ),
    );
    await this.prisma.securityEvent.create({
      data: {
        userId: adminUserId,
        type: SecurityEventType.ADMIN_ACTION,
        description: `Updated platform settings: ${entries.map(([k]) => k).join(', ')}`,
        severity: 'INFO',
      },
    });
    return this.getSettings();
  }
}
