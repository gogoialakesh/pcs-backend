import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { CoursesService } from '../courses/courses.service';
import { SecurityService } from '../security/security.service';
import { VideoProviderFactory } from './providers/video-provider.factory';
import { Role, SecurityEventType } from '@prisma/client';
import { generatePlaybackTokenId } from '../../common/utils/hash.util';
import { activeDownloadsWhere, assertOfflineDeviceAllowed } from '../offline/offline-device.util';

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private coursesService: CoursesService,
    private securityService: SecurityService,
    private videoProviderFactory: VideoProviderFactory,
  ) {}

  /**
   * Core secure playback authorization flow.
   *
   * Steps:
   * 1. Authenticate user (handled by JwtAuthGuard upstream)
   * 2. Verify course entitlement
   * 3. Verify device is registered
   * 4. Check concurrent playback limit
   * 5. Generate short-lived playback token
   * 6. Build watermark
   * 7. Return playback authorization
   *
   * NEVER returns raw storage URLs or provider credentials.
   */
  async authorizePlayback(
    userId: string,
    videoId: string,
    deviceId?: string,
    ipAddress?: string,
    userAgent?: string,
    role?: Role,
  ) {
    // ── 1. Load video ────────────────────────────────────────
    const video = await this.prisma.video.findUnique({
      where: { id: videoId },
      include: {
        lesson: {
          include: {
            module: {
              include: {
                subject: { include: { course: true } },
              },
            },
          },
        },
      },
    });

    if (!video || video.status !== 'READY') {
      throw new NotFoundException({
        message: 'Video not found or is not available.',
        code: 'VIDEO_NOT_AVAILABLE',
      });
    }

    const courseId = video.lesson?.module?.subject?.courseId;
    if (!courseId) {
      throw new NotFoundException({ message: 'Video course not found.', code: 'COURSE_NOT_FOUND' });
    }

    // ── 2. Verify course entitlement ────────────────────────
    if (!video.lesson.isFree && !(await this.canPreview(userId, role, courseId))) {
      const hasEntitlement = await this.coursesService.verifyEntitlement(userId, courseId);
      if (!hasEntitlement) {
        await this.securityService.logEvent({
          userId,
          type: SecurityEventType.PLAYBACK_UNAUTHORIZED,
          description: `Unauthorized video access attempt: videoId=${videoId}, courseId=${courseId}`,
          ipAddress,
          severity: 'WARN',
        });
        throw new ForbiddenException({
          message: 'You do not have access to this course. Please check your subscription.',
          code: 'COURSE_ACCESS_DENIED',
        });
      }
    }

    // ── 3. Verify device ────────────────────────────────────
    // Device locking is a student anti-piracy control; staff previewing
    // content are not bound to registered devices.
    const isStaff = role === Role.ADMIN || role === Role.STAFF || role === Role.TEACHER;
    const device = deviceId
      ? await this.prisma.device.findUnique({ where: { userId_deviceId: { userId, deviceId } } })
      : null;
    if (!isStaff) {
      // No header would otherwise skip the device lock entirely
      if (!deviceId) {
        throw new ForbiddenException({
          message: 'A device ID is required to play this video.',
          code: 'DEVICE_ID_REQUIRED',
        });
      }
      if (!device || !device.isActive) {
        throw new ForbiddenException({
          message: 'This device is not registered on your account.',
          code: 'DEVICE_NOT_REGISTERED',
        });
      }
      if (device.isBlocked) {
        throw new ForbiddenException({
          message: 'This device has been blocked. Please contact support.',
          code: 'DEVICE_BLOCKED',
        });
      }
    }

    // ── 4. Check concurrent playback ────────────────────────
    // The limit is per device: a new request from the same device (reload,
    // another tab, switching lessons) takes over that device's session, and
    // only playback on a *different* device is refused.
    if (device) {
      await this.prisma.videoPlaybackSession.updateMany({
        where: { userId, deviceId: device.id, isActive: true },
        data: { isActive: false, endedAt: new Date() },
      });
    }
    const maxConcurrent = this.configService.get<number>('MAX_CONCURRENT_PLAYBACK', 1);
    const activePlaybackCount = await this.prisma.videoPlaybackSession.count({
      where: {
        userId,
        isActive: true,
        lastHeartbeatAt: { gte: new Date(Date.now() - 60 * 1000) }, // Active in last 60s
        ...(device ? { OR: [{ deviceId: null }, { deviceId: { not: device.id } }] } : {}),
      },
    });

    if (activePlaybackCount >= maxConcurrent && !isStaff) {
      await this.securityService.logEvent({
        userId,
        type: SecurityEventType.CONCURRENT_PLAYBACK_VIOLATION,
        description: `Concurrent playback limit exceeded (active: ${activePlaybackCount}, max: ${maxConcurrent})`,
        ipAddress,
        severity: 'WARN',
      });
      throw new ForbiddenException({
        message: 'Your class is currently playing on another device. Please stop that session first.',
        code: 'CONCURRENT_PLAYBACK_EXCEEDED',
      });
    }

    // ── 5. Build watermark ──────────────────────────────────
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { studentProfile: true },
    });

    const maskedPhone = user?.phone
      ? user.phone.replace(/(\d{2})\d{6}(\d{2})/, '$1XXXXXX$2')
      : '';

    const watermarkText = [
      user?.studentProfile?.displayName || user?.email || 'STUDENT',
      `ID: ${userId.substring(0, 8).toUpperCase()}`,
      maskedPhone,
    ].filter(Boolean);

    // ── 6. Generate playback token via provider ──────────────
    const ttl = this.configService.get<number>('PLAYBACK_TOKEN_TTL_SECONDS', 300);
    const provider = this.videoProviderFactory.getProvider(video.providerName);

    const authorization = await provider.generatePlaybackAuthorization(
      video.providerVideoId,
      ttl,
      {
        text: watermarkText,
        opacity: 0.5,
        movePeriodSeconds: 30,
      },
      { hlsUrl: video.hlsUrl },
    );

    // ── 7. Create playback session record ───────────────────
    const tokenId = generatePlaybackTokenId();
    await this.prisma.videoPlaybackSession.create({
      data: {
        userId,
        videoId,
        deviceId: device?.id,
        tokenId,
        isActive: true,
        ipAddress,
        userAgent,
      },
    });

    // ── 8. Increment view count ──────────────────────────────
    await this.prisma.video.update({
      where: { id: videoId },
      data: { viewCount: { increment: 1 } },
    });

    await this.securityService.logEvent({
      userId,
      type: SecurityEventType.PLAYBACK_AUTHORIZED,
      description: `Playback authorized for videoId=${videoId}`,
      ipAddress,
      severity: 'INFO',
    });

    // ── 9. Return ONLY what the player needs ─────────────────
    return {
      tokenId,
      expiresIn: authorization.expiresIn,
      provider: authorization.provider,
      drmEnabled: authorization.drmEnabled,
      playbackId: authorization.playbackId,
      // Only include URLs/token — never raw storage or provider credentials
      token: authorization.token,
      hlsUrl: authorization.hlsUrl,
      dashUrl: authorization.dashUrl,
      // R2: short-lived link to the video file itself
      signedUrl: authorization.signedUrl,
      watermark: authorization.watermark,
      video: {
        id: video.id,
        title: video.title,
        durationSeconds: video.durationSeconds,
        thumbnailUrl: video.thumbnailUrl,
      },
    };
  }

  /**
   * Public course preview — anyone, signed in or not, may watch the video the
   * admin chose as the course preview. No session or device checks: it is
   * marketing content, so only a short-lived stream token is issued.
   */
  async authorizeCoursePreview(courseId: string) {
    const video = await this.coursesService.getPreviewVideo(courseId);
    const ttl = this.configService.get<number>('PLAYBACK_TOKEN_TTL_SECONDS', 300);
    const authorization = await this.videoProviderFactory.getProvider(video.providerName).generatePlaybackAuthorization(
      video.providerVideoId,
      ttl,
      { text: ['PCS Academy · Preview'], opacity: 0.5, movePeriodSeconds: 30 },
      { hlsUrl: video.hlsUrl },
    );
    await this.prisma.video.update({ where: { id: video.id }, data: { viewCount: { increment: 1 } } });

    return {
      expiresIn: authorization.expiresIn,
      provider: authorization.provider,
      drmEnabled: authorization.drmEnabled,
      playbackId: authorization.playbackId,
      token: authorization.token,
      hlsUrl: authorization.hlsUrl,
      dashUrl: authorization.dashUrl,
      // R2: short-lived link to the video file itself
      signedUrl: authorization.signedUrl,
      watermark: authorization.watermark,
      video: {
        id: video.id,
        title: video.title,
        durationSeconds: video.durationSeconds,
        thumbnailUrl: video.thumbnailUrl,
      },
    };
  }

  /**
   * Admins/staff, and teachers of the course, may watch without an enrollment
   * so they can review uploads before publishing.
   */
  private async canPreview(userId: string, role: Role | undefined, courseId: string) {
    if (role === Role.ADMIN || role === Role.STAFF) return true;
    if (role !== Role.TEACHER) return false;
    try {
      await this.coursesService.assertCanEditCourse({ id: userId, role }, courseId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Heartbeat — keeps playback session alive.
   * Client should call every 30 seconds.
   */
  async heartbeat(userId: string, tokenId: string) {
    const { count } = await this.prisma.videoPlaybackSession.updateMany({
      where: { userId, tokenId, isActive: true },
      data: { lastHeartbeatAt: new Date() },
    });
    // Ended by an admin, or taken over by newer playback — tell the player to stop.
    if (count === 0) {
      throw new ForbiddenException({
        message: 'This playback session has ended.',
        code: 'PLAYBACK_SESSION_ENDED',
      });
    }
  }

  /**
   * End a playback session.
   */
  async endPlayback(userId: string, tokenId: string) {
    await this.prisma.videoPlaybackSession.updateMany({
      where: { userId, tokenId },
      data: { isActive: false, endedAt: new Date() },
    });
  }

  /**
   * Admin — terminate another user's active playback sessions.
   */
  async terminateUserPlayback(userId: string) {
    await this.prisma.videoPlaybackSession.updateMany({
      where: { userId, isActive: true },
      data: { isActive: false, endedAt: new Date() },
    });
  }

  // ── Offline Mobile DRM Methods ──
  
  /**
   * Generates a persistent offline license for mobile app downloads.
   * This should only be hit by native mobile apps.
   */
  async generateOfflineLicense(userId: string, videoId: string, deviceId: string) {
    // 1. Verify device exists and belongs to user
    const device = await this.prisma.device.findUnique({
      where: { userId_deviceId: { userId, deviceId } },
    });
    if (!device || !device.isActive) {
      throw new ForbiddenException({ message: 'Device not registered', code: 'DEVICE_NOT_REGISTERED' });
    }
    if (device.isBlocked) {
      throw new ForbiddenException({ message: 'This device has been blocked. Please contact support.', code: 'DEVICE_BLOCKED' });
    }

    // 2. Load video and verify course entitlement
    const video = await this.prisma.video.findUnique({
      where: { id: videoId },
      include: { lesson: { include: { module: { include: { subject: true } } } } },
    });

    if (!video || video.status !== 'READY') {
      throw new NotFoundException({ message: 'Video not available', code: 'VIDEO_NOT_AVAILABLE' });
    }

    const courseId = video.lesson?.module?.subject?.courseId;
    if (!courseId) {
      throw new NotFoundException({ message: 'Course not found', code: 'COURSE_NOT_FOUND' });
    }

    if (!video.lesson.isFree) {
      const hasEntitlement = await this.coursesService.verifyEntitlement(userId, courseId);
      if (!hasEntitlement) {
        throw new ForbiddenException({ message: 'No active subscription for this course', code: 'COURSE_ACCESS_DENIED' });
      }
    }

    // 3. Generate persistent license (mocked for now, normally calls Widevine/FairPlay APIs)
    const provider = this.videoProviderFactory.getProvider();
    const offlineToken = `OFFLINE_LIC_${Buffer.from(`${userId}:${videoId}:${Date.now()}`).toString('base64')}`;

    // License valid for 30 days
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // 4. Enforce one offline device + per-device cap, then record.
    // OfflineDownload.deviceId is the Device row id, not the client fingerprint.
    const MAX_OFFLINE_VIDEOS = 10;
    await this.prisma.$transaction(async (tx) => {
      await assertOfflineDeviceAllowed(tx, userId, device.id);

      const currentDownloads = await tx.offlineDownload.count({
        where: { ...activeDownloadsWhere(userId), deviceId: device.id, videoId: { not: videoId } },
      });
      if (currentDownloads >= MAX_OFFLINE_VIDEOS) {
        throw new ForbiddenException({
          message: `Maximum offline videos (${MAX_OFFLINE_VIDEOS}) reached on this device.`,
          code: 'MAX_OFFLINE_LIMIT_REACHED'
        });
      }

      await tx.offlineDownload.upsert({
        where: {
          userId_videoId_deviceId: { userId, videoId, deviceId: device.id }
        },
        create: {
          userId,
          videoId,
          deviceId: device.id,
          providerName: provider.providerName,
          providerLicenseId: offlineToken,
          expiresAt,
          isActive: true,
        },
        update: {
          expiresAt,
          isActive: true,
          deletedAt: null,
          providerLicenseId: offlineToken,
        },
      });
    });

    await this.securityService.logEvent({
      userId,
      type: SecurityEventType.PLAYBACK_AUTHORIZED, // Using existing event type for logging
      description: `Offline download license generated for video ${videoId} on device ${deviceId}`,
      severity: 'INFO',
    });

    return {
      offlineLicenseToken: offlineToken,
      expiresAt,
      videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4' // Mock URL
    };
  }

  /**
   * Syncs offline playback data when mobile app reconnects to internet.
   */
  async syncOfflinePlayback(userId: string, data: { videoId: string; deviceId: string; watchDurationSeconds: number }[]) {
    for (const record of data) {
      // Very basic mock sync logic:
      // Update the heartbeats of the offline download to keep it alive
      const device = await this.prisma.device.findUnique({
        where: { userId_deviceId: { userId, deviceId: record.deviceId } }
      });
      
      if (device) {
        await this.prisma.offlineDownload.updateMany({
          where: { userId, videoId: record.videoId, deviceId: device.id },
          data: { lastHeartbeatAt: new Date() }
        });
      }
    }
    return { success: true, syncedRecords: data.length };
  }

  async getVideosForAdmin(query: { page?: number; limit?: number }) {
    return this.prisma.video.findMany({
      orderBy: { createdAt: 'desc' },
      take: query.limit || 20,
      skip: ((query.page || 1) - 1) * (query.limit || 20),
      select: {
        id: true,
        title: true,
        status: true,
        durationSeconds: true,
        viewCount: true,
        isDrmEnabled: true,
        providerName: true,
        createdAt: true,
        lesson: { select: { title: true, module: { select: { subject: { select: { course: { select: { title: true } } } } } } } },
      },
    });
  }
}
