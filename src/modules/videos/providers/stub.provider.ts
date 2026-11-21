import { Injectable, Logger } from '@nestjs/common';
import {
  VideoProviderInterface,
  PlaybackAuthorization,
  VideoUploadUrl,
  WatermarkConfig,
} from './video-provider.interface';
import * as crypto from 'crypto';

/**
 * Stub Video Provider — Development Only
 *
 * Simulates DRM-protected video responses without real credentials.
 * Used when VIDEO_PROVIDER=stub in .env.
 *
 * DO NOT use in production. Configure a real DRM-capable provider.
 */
@Injectable()
export class StubVideoProvider implements VideoProviderInterface {
  readonly providerName = 'stub';
  private readonly logger = new Logger(StubVideoProvider.name);

  constructor() {
    this.logger.warn(
      '⚠️  StubVideoProvider is active. This is for development only. ' +
      'Configure VIDEO_PROVIDER=cloudflare_stream or mux for production.',
    );
  }

  async generatePlaybackAuthorization(
    providerVideoId: string,
    ttlSeconds: number,
    watermark?: WatermarkConfig,
  ): Promise<PlaybackAuthorization> {
    // Simulate a signed token — NOT real DRM
    const token = crypto
      .createHmac('sha256', 'STUB_SECRET')
      .update(`${providerVideoId}:${Date.now()}`)
      .digest('hex');

    return {
      token,
      signedUrl: `https://stub-cdn.example.com/videos/${providerVideoId}/manifest.m3u8?token=${token}`,
      hlsUrl: `https://stub-cdn.example.com/videos/${providerVideoId}/manifest.m3u8`,
      expiresIn: ttlSeconds,
      provider: 'stub',
      drmEnabled: false, // Stub cannot provide real DRM
      playbackId: providerVideoId,
      watermark,
    };
  }

  async getUploadUrl(options: { title: string }): Promise<VideoUploadUrl> {
    const id = crypto.randomUUID();
    return {
      uploadUrl: `https://stub-upload.example.com/upload/${id}`,
      providerVideoId: id,
    };
  }

  async isVideoReady(providerVideoId: string): Promise<boolean> {
    return true; // Stub always reports ready
  }

  async deleteVideo(providerVideoId: string): Promise<void> {
    this.logger.log(`[STUB] Delete video: ${providerVideoId}`);
  }
}
