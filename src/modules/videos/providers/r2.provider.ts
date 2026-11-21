import { Injectable, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ObjectStorageService } from '../../../common/storage/object-storage.service';
import {
  VideoProviderInterface,
  PlaybackAuthorization,
  VideoUploadUrl,
  WatermarkConfig,
} from './video-provider.interface';

/** Default lifetime of a playback link; the player fetches a new one if it expires mid-video. */
const DEFAULT_URL_TTL_SECONDS = 3600;

/**
 * Videos stored as plain files in the private R2 bucket (VIDEO_PROVIDER=r2).
 *
 * The original upload (MP4/WebM) is played as-is: no transcoding, so no
 * adaptive quality levels. Playback is a short-lived presigned GET URL issued
 * only after the usual entitlement / device / concurrency checks.
 * providerVideoId is the object key.
 */
@Injectable()
export class R2VideoProvider implements VideoProviderInterface {
  readonly providerName = 'r2';

  constructor(
    private storage: ObjectStorageService,
    private configService: ConfigService,
  ) {}

  isConfigured() {
    return this.storage.isEnabled();
  }

  async generatePlaybackAuthorization(
    providerVideoId: string,
    ttlSeconds: number,
    watermark?: WatermarkConfig,
  ): Promise<PlaybackAuthorization> {
    // The browser keeps making range requests with this one URL while the video
    // plays, so it must outlive the short API token TTL.
    const urlTtl = Number(this.configService.get('R2_VIDEO_URL_TTL_SECONDS', DEFAULT_URL_TTL_SECONDS));
    const expiresIn = Math.max(ttlSeconds, urlTtl);
    return {
      signedUrl: await this.storage.presignGet(providerVideoId, expiresIn),
      expiresIn,
      provider: this.providerName,
      drmEnabled: false,
      playbackId: providerVideoId,
      watermark,
    };
  }

  /** R2 uploads use the multipart flow in VideoUploadService instead. */
  async getUploadUrl(): Promise<VideoUploadUrl> {
    throw new BadRequestException({ message: 'Use the multipart upload endpoints for R2 videos.', code: 'USE_MULTIPART_UPLOAD' });
  }

  async isVideoReady(providerVideoId: string): Promise<boolean> {
    return (await this.storage.headObject(providerVideoId)) !== null;
  }

  async deleteVideo(providerVideoId: string): Promise<void> {
    await this.storage.deleteObject(providerVideoId);
  }
}
