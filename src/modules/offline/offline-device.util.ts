import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * One offline device per student.
 *
 * A student's "offline device" is whichever device currently holds active,
 * unexpired downloads. Downloads on any other device are refused until the
 * student switches devices, which revokes everything on the old one.
 */

export function activeDownloadsWhere(userId: string): Prisma.OfflineDownloadWhereInput {
  return { userId, isActive: true, expiresAt: { gt: new Date() } };
}

export function describeDevice(device: { deviceName: string | null; osName: string | null; deviceType: string }) {
  return device.deviceName || device.osName || device.deviceType.toLowerCase();
}

/**
 * Must run inside a transaction. Serialises concurrent download requests for
 * the same student so two devices cannot both claim the slot at once.
 */
export async function assertOfflineDeviceAllowed(
  tx: Prisma.TransactionClient,
  userId: string,
  deviceDbId: string,
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'offline:' + userId}))`;

  const other = await tx.offlineDownload.findFirst({
    where: { ...activeDownloadsWhere(userId), deviceId: { not: deviceDbId } },
    include: { device: { select: { deviceName: true, osName: true, deviceType: true } } },
  });

  if (other) {
    throw new ForbiddenException({
      message:
        `Offline downloads are already active on another device (${describeDevice(other.device)}). ` +
        'You can download on only one device. Switch your offline device to download here — ' +
        'downloads on the other device will stop working.',
      code: 'OFFLINE_DEVICE_LIMIT',
    });
  }
}
