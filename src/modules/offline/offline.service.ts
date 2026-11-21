import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { CoursesService } from '../courses/courses.service';
import { SecurityService } from '../security/security.service';
import { VideoProviderFactory } from '../videos/providers/video-provider.factory';
import { SecurityEventType } from '@prisma/client';
import { activeDownloadsWhere, assertOfflineDeviceAllowed, describeDevice } from './offline-device.util';

/**
 * Offline Download Service
 *
 * Controls the "Download for Offline" feature for mobile apps.
 *
 * SECURITY PRINCIPLES:
 * 1. Only DRM-capable providers support offline — stub provider is blocked.
 * 2. Each download is bound to a specific device and user, and a student can
 *    hold downloads on only ONE device at a time (see offline-device.util.ts).
 * 3. Downloads expire with the subscription.
 * 4. Backend can revoke offline access at any time.
 * 5. License key material is NOT stored in this database — only metadata.
 *    The actual DRM license is obtained from the provider and stored securely
 *    by the mobile app (Keychain / EncryptedSharedPreferences).
 *
 * NOTE: The web platform does NOT support offline DRM. Mobile app only.
 */

const MAX_OFFLINE_DOWNLOADS_PER_DEVICE = 30;
const OFFLINE_HEARTBEAT_INTERVAL_HOURS = 24; // App must check in every 24h

@Injectable()
export class OfflineService {
  private readonly logger = new Logger(OfflineService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private coursesService: CoursesService,
    private securityService: SecurityService,
    private videoProviderFactory: VideoProviderFactory,
  ) {}

  /**
   * Authorize an offline download.
   *
   * Flow:
   * 1. Authenticate user (handled by guard)
   * 2. Verify course entitlement
   * 3. Verify device is registered
   * 4. Check max downloads limit
   * 5. Verify provider supports offline DRM
   * 6. Get offline license from provider
   * 7. Record download in DB
   * 8. Return license metadata (not raw keys)
   */
  async authorizeDownload(
    userId: string,
    videoId: string,
    deviceId: string,
    ipAddress?: string,
  ) {
    const provider = this.videoProviderFactory.getProvider();

    // ── 1. Stub provider cannot support offline DRM ──────────
    if (provider.providerName === 'stub') {
      throw new BadRequestException({
        message:
          'Offline downloads require a DRM-capable video provider. ' +
          'The current configuration (stub) does not support offline DRM. ' +
          'Configure VIDEO_PROVIDER=cloudflare_stream or another DRM provider.',
        code: 'OFFLINE_NOT_SUPPORTED',
      });
    }

    // ── 2. Load video ────────────────────────────────────────
    const video = await this.prisma.video.findUnique({
      where: { id: videoId },
      include: {
        lesson: {
          include: {
            module: { include: { subject: { include: { course: true } } } },
          },
        },
      },
    });

    if (!video || video.status !== 'READY') {
      throw new NotFoundException({
        message: 'Video not found or not available.',
        code: 'VIDEO_NOT_AVAILABLE',
      });
    }

    const courseId = video.lesson?.module?.subject?.courseId;
    if (!courseId) {
      throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    }

    // ── 3. Verify entitlement ────────────────────────────────
    if (!video.lesson.isFree) {
      const hasEntitlement = await this.coursesService.verifyEntitlement(userId, courseId);
      if (!hasEntitlement) {
        throw new ForbiddenException({
          message: 'You do not have access to this course. Please check your subscription.',
          code: 'COURSE_ACCESS_DENIED',
        });
      }
    }

    // ── 4. Verify device ─────────────────────────────────────
    const device = await this.prisma.device.findUnique({
      where: { userId_deviceId: { userId, deviceId } },
    });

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

    // ── 5. Check existing download ───────────────────────────
    const existing = await this.prisma.offlineDownload.findUnique({
      where: { userId_videoId_deviceId: { userId, videoId, deviceId: device.id } },
    });

    if (existing && existing.isActive && existing.expiresAt > new Date()) {
      // Already downloaded and valid — return existing info
      return {
        downloadId: existing.id,
        expiresAt: existing.expiresAt,
        alreadyDownloaded: true,
        message: 'Video already downloaded on this device.',
      };
    }

    // ── 6. Get license expiry from enrollment ────────────────
    const enrollment = await this.prisma.courseEnrollment.findUnique({
      where: { userId_courseId: { userId, courseId } },
    });

    const expiresAt = enrollment?.expiresAt || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

    // ── 7. Generate offline license via provider ─────────────
    // NOTE: In production, call the provider's offline license API.
    // For Cloudflare Stream:
    //   - POST https://api.cloudflare.com/client/v4/accounts/{id}/stream/keys
    //   - This returns a persistent signing key for offline DRM
    // The actual Widevine/FairPlay license is obtained by the mobile app
    // directly from the provider's license server using our signed token.
    //
    // We return the metadata needed for the mobile app to:
    // a) Download the encrypted video stream
    // b) Request the offline DRM license from the provider
    const authorization = await provider.generatePlaybackAuthorization(
      video.providerVideoId,
      Math.floor((expiresAt.getTime() - Date.now()) / 1000), // TTL until expiry
      undefined, // No watermark for offline license (watermark handled differently)
    );

    // ── 8. Enforce one offline device + per-device cap, then record ──
    const download = await this.prisma.$transaction(async (tx) => {
      await assertOfflineDeviceAllowed(tx, userId, device.id);

      const downloadCount = await tx.offlineDownload.count({
        where: { ...activeDownloadsWhere(userId), deviceId: device.id },
      });
      if (downloadCount >= MAX_OFFLINE_DOWNLOADS_PER_DEVICE) {
        throw new ForbiddenException({
          message: `You have reached the maximum number of offline downloads (${MAX_OFFLINE_DOWNLOADS_PER_DEVICE}). Please delete some downloads to continue.`,
          code: 'MAX_OFFLINE_EXCEEDED',
        });
      }

      return tx.offlineDownload.upsert({
        where: { userId_videoId_deviceId: { userId, videoId, deviceId: device.id } },
        create: {
          userId,
          videoId,
          deviceId: device.id,
          providerName: provider.providerName,
          expiresAt,
          isActive: true,
          lastHeartbeatAt: new Date(),
        },
        update: {
          isActive: true,
          expiresAt,
          lastHeartbeatAt: new Date(),
          deletedAt: null,
        },
      });
    });

    await this.securityService.logEvent({
      userId,
      type: SecurityEventType.PLAYBACK_AUTHORIZED,
      description: `Offline download authorized for video: ${videoId}`,
      ipAddress,
      deviceId: device.id,
      severity: 'INFO',
      metadata: { downloadId: download.id, videoId },
    });

    this.logger.log(`Offline download authorized: userId=${userId}, videoId=${videoId}, deviceId=${device.id}`);

    // ── 9. Return license metadata ───────────────────────────
    // We return:
    // - The signed token/URL the mobile app uses to request offline license
    // - Expiry info
    // - The download ID for heartbeat and management
    //
    // We do NOT return:
    // - Raw provider credentials
    // - The actual DRM key material (that comes from provider license server)
    return {
      downloadId: download.id,
      expiresAt: download.expiresAt,
      alreadyDownloaded: false,
      license: {
        provider: authorization.provider,
        // The mobile app uses this token to authenticate with the provider's
        // DRM license server (e.g., Widevine/FairPlay license acquisition)
        playbackToken: authorization.token,
        playbackUrl: authorization.hlsUrl,
        drmEnabled: authorization.drmEnabled,
        playbackId: authorization.playbackId,
      },
      offlineInstructions: {
        android: {
          note: 'Use ExoPlayer offline download API with Widevine DRM. Store in app-private storage (context.filesDir), NOT external storage.',
          storageLocation: 'context.filesDir + /offline_videos/',
          flagSecure: true,
        },
        ios: {
          note: 'Use AVAssetDownloadURLSession with FairPlay streaming. Store in app Library directory.',
          storageLocation: 'Library/OfflineVideos/',
          excludeFromBackup: true,
        },
      },
    };
  }

  /**
   * Heartbeat — mobile app calls this every 24h to validate offline license.
   * If subscription has expired, returns { valid: false } → app blocks playback.
   */
  async heartbeat(userId: string, downloadId: string): Promise<{ valid: boolean; expiresAt: Date | null }> {
    const download = await this.prisma.offlineDownload.findUnique({
      where: { id: downloadId },
    });

    if (!download || download.userId !== userId) {
      return { valid: false, expiresAt: null };
    }

    if (!download.isActive || download.expiresAt < new Date()) {
      return { valid: false, expiresAt: download.expiresAt };
    }

    // Update heartbeat timestamp
    await this.prisma.offlineDownload.update({
      where: { id: downloadId },
      data: { lastHeartbeatAt: new Date() },
    });

    return { valid: true, expiresAt: download.expiresAt };
  }

  /**
   * Delete a download (user or admin action).
   * Mobile app removes the local files and license.
   */
  async deleteDownload(userId: string, downloadId: string, isAdmin = false) {
    const download = await this.prisma.offlineDownload.findUnique({
      where: { id: downloadId },
    });

    if (!download) {
      throw new NotFoundException({ message: 'Download not found.', code: 'DOWNLOAD_NOT_FOUND' });
    }

    if (!isAdmin && download.userId !== userId) {
      throw new ForbiddenException({ message: 'Access denied.', code: 'ACCESS_DENIED' });
    }

    await this.prisma.offlineDownload.update({
      where: { id: downloadId },
      data: { isActive: false, deletedAt: new Date() },
    });

    this.logger.log(`Offline download revoked: ${downloadId} (admin=${isAdmin})`);
    return { message: 'Download removed. Please delete the content from your device.' };
  }

  /**
   * Get all offline downloads for the current user on the current device.
   */
  async getMyDownloads(userId: string, deviceId?: string) {
    const where: any = { userId, isActive: true };
    if (deviceId) {
      const device = await this.prisma.device.findUnique({
        where: { userId_deviceId: { userId, deviceId } },
      });
      if (device) where.deviceId = device.id;
    }

    return this.prisma.offlineDownload.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        video: {
          select: {
            id: true,
            title: true,
            durationSeconds: true,
            thumbnailUrl: true,
            lesson: {
              select: {
                title: true,
                module: {
                  select: {
                    title: true,
                    subject: { select: { title: true, course: { select: { title: true } } } },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  /**
   * Which device holds this student's offline downloads, and whether the
   * calling device is it. `offlineDevice` is null when nothing is downloaded.
   */
  async getOfflineDeviceStatus(userId: string, deviceId?: string) {
    const current = deviceId
      ? await this.prisma.device.findUnique({ where: { userId_deviceId: { userId, deviceId } } })
      : null;

    const downloads = await this.prisma.offlineDownload.groupBy({
      by: ['deviceId'],
      where: activeDownloadsWhere(userId),
      _count: true,
    });

    if (downloads.length === 0) {
      return { offlineDevice: null, isThisDevice: false, canDownload: !!current };
    }

    const holder = await this.prisma.device.findUnique({ where: { id: downloads[0].deviceId } });
    const isThisDevice = !!current && holder?.id === current.id;
    return {
      offlineDevice: holder && {
        name: describeDevice(holder),
        deviceType: holder.deviceType,
        lastActiveAt: holder.lastActiveAt,
        downloadCount: downloads[0]._count,
      },
      isThisDevice,
      canDownload: isThisDevice,
    };
  }

  /**
   * Make the calling device the student's offline device. Every download on
   * other devices is revoked, so their next heartbeat fails and playback stops.
   */
  async switchOfflineDevice(userId: string, deviceId: string, ipAddress?: string) {
    const device = deviceId
      ? await this.prisma.device.findUnique({ where: { userId_deviceId: { userId, deviceId } } })
      : null;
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

    const revoked = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'offline:' + userId}))`;
      return tx.offlineDownload.updateMany({
        where: { userId, isActive: true, deviceId: { not: device.id } },
        data: { isActive: false, deletedAt: new Date() },
      });
    });

    await this.securityService.logEvent({
      userId,
      type: SecurityEventType.ADMIN_ACTION,
      description: `Offline device switched to ${describeDevice(device)}; ${revoked.count} download(s) revoked on other devices`,
      ipAddress,
      deviceId: device.id,
      severity: revoked.count > 0 ? 'WARN' : 'INFO',
      metadata: { action: 'OFFLINE_DEVICE_SWITCH', revoked: revoked.count },
    });

    return {
      revoked: revoked.count,
      message: revoked.count > 0
        ? `This is now your offline device. ${revoked.count} download(s) on your other device were removed.`
        : 'This is now your offline device.',
    };
  }

  /**
   * Admin: revoke all offline downloads for a user.
   */
  async adminRevokeAllForUser(targetUserId: string) {
    const count = await this.prisma.offlineDownload.updateMany({
      where: { userId: targetUserId, isActive: true },
      data: { isActive: false, deletedAt: new Date() },
    });
    return { revoked: count.count };
  }

  /**
   * Admin: get offline download stats.
   */
  async getStats() {
    const [total, active, byDevice] = await Promise.all([
      this.prisma.offlineDownload.count(),
      this.prisma.offlineDownload.count({ where: { isActive: true } }),
      this.prisma.offlineDownload.groupBy({
        by: ['deviceId'],
        _count: true,
        where: { isActive: true },
      }),
    ]);
    return {
      total,
      active,
      uniqueDevicesWithDownloads: byDevice.length,
    };
  }
}
