import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import {
  VideoProviderInterface,
  PlaybackAuthorization,
  VideoUploadUrl,
  WatermarkConfig,
} from './video-provider.interface';

/** Cloudflare caps self-signed Stream tokens at 24 hours. */
const MAX_TOKEN_SECONDS = 24 * 3600;

export interface StreamVideoDetails {
  uid: string;
  state: 'pendingupload' | 'downloading' | 'queued' | 'inprogress' | 'ready' | 'error' | string;
  pctComplete: number | null;
  readyToStream: boolean;
  durationSeconds: number | null;
  /** Unsigned manifest URL on the account's customer-<code>.cloudflarestream.com domain. */
  hlsUrl: string | null;
  errorReason: string | null;
}

/**
 * Cloudflare Stream — upload, encoding (adaptive HLS/DASH) and delivery.
 *
 * Videos are created with requireSignedURLs, so every playback needs a token
 * signed with the account's Stream signing key.
 *
 * Env vars:
 *   VIDEO_PROVIDER=cloudflare_stream
 *   VIDEO_PROVIDER_ACCOUNT_ID       Cloudflare account id
 *   VIDEO_PROVIDER_API_KEY          API token with Stream:Edit
 *   VIDEO_PROVIDER_SIGNING_KEY_ID   from `npm run stream:setup`
 *   VIDEO_PROVIDER_SIGNING_KEY_PEM  from `npm run stream:setup` (base64, as Cloudflare returns it)
 *   VIDEO_STREAM_TOKEN_TTL_SECONDS  playback token lifetime (default 14400, max 86400)
 *
 * See: https://developers.cloudflare.com/stream/viewing-videos/securing-your-stream/
 */
@Injectable()
export class CloudflareStreamProvider implements VideoProviderInterface {
  readonly providerName = 'cloudflare_stream';
  private readonly logger = new Logger(CloudflareStreamProvider.name);

  private readonly accountId: string;
  private readonly apiKey: string;
  private readonly signingKeyId: string;
  private readonly signingKeyPem: string;

  constructor(private configService: ConfigService) {
    const setting = (key: string) => {
      const value = this.configService.get<string>(key, '');
      return value.startsWith('REPLACE') ? '' : value;
    };
    this.accountId = setting('VIDEO_PROVIDER_ACCOUNT_ID');
    this.apiKey = setting('VIDEO_PROVIDER_API_KEY');
    this.signingKeyId = setting('VIDEO_PROVIDER_SIGNING_KEY_ID');
    const pem = setting('VIDEO_PROVIDER_SIGNING_KEY_PEM').replace(/\\n/g, '\n');
    // Cloudflare returns the PEM base64-encoded; accept either form.
    this.signingKeyPem = pem.includes('BEGIN') ? pem : Buffer.from(pem, 'base64').toString('utf8');
  }

  /** API access (uploads, status, delete). */
  isConfigured() {
    return !!(this.accountId && this.apiKey);
  }

  /** Signed playback. */
  canSign() {
    return !!(this.signingKeyId && this.signingKeyPem);
  }

  /** Short-lived token for one video; works for manifests, segments and thumbnails. */
  signToken(providerVideoId: string, ttlSeconds: number): { token: string; expiresIn: number } {
    if (!this.canSign()) {
      throw new ServiceUnavailableException({
        message: 'Video playback is not configured yet. Please contact support.',
        code: 'STREAM_SIGNING_NOT_CONFIGURED',
      });
    }
    const expiresIn = Math.min(MAX_TOKEN_SECONDS, Math.max(60, Math.floor(ttlSeconds)));
    const now = Math.floor(Date.now() / 1000);
    const token = jwt.sign(
      { sub: providerVideoId, kid: this.signingKeyId, exp: now + expiresIn, nbf: now - 60 },
      this.signingKeyPem,
      { algorithm: 'RS256', keyid: this.signingKeyId },
    );
    return { token, expiresIn };
  }

  async generatePlaybackAuthorization(
    providerVideoId: string,
    ttlSeconds: number,
    watermark?: WatermarkConfig,
    opts: { hlsUrl?: string | null } = {},
  ): Promise<PlaybackAuthorization> {
    // A playback token must outlive the whole viewing session (manifests and
    // segments are fetched with it), so use the longer stream TTL.
    const streamTtl = Math.max(ttlSeconds, Number(this.configService.get('VIDEO_STREAM_TOKEN_TTL_SECONDS', 14400)));
    const { token, expiresIn } = this.signToken(providerVideoId, streamTtl);

    // The unsigned manifest URL carries the account's customer domain; swap the uid for the token.
    const base = opts.hlsUrl || (await this.getVideoDetails(providerVideoId)).hlsUrl;
    if (!base) {
      throw new ServiceUnavailableException({ message: 'This video is not ready to play yet.', code: 'VIDEO_NOT_READY' });
    }
    const signed = base.replace(providerVideoId, token);

    return {
      token,
      hlsUrl: signed,
      dashUrl: signed.replace(/\/manifest\/video\.m3u8$/, '/manifest/video.mpd'),
      expiresIn,
      provider: this.providerName,
      drmEnabled: false,
      playbackId: providerVideoId,
      watermark,
    };
  }

  /** Signed thumbnail URL on the customer domain. */
  thumbnailUrl(providerVideoId: string, hlsUrl: string, ttlSeconds = 3600) {
    const { token } = this.signToken(providerVideoId, ttlSeconds);
    const origin = new URL(hlsUrl).origin;
    return `${origin}/${token}/thumbnails/thumbnail.jpg?time=5s&height=720`;
  }

  /**
   * Creates a one-time tus upload URL for the browser (direct creator upload),
   * so the file goes straight to Cloudflare and never through our API.
   */
  async createTusUpload(opts: { title: string; uploadLength: number }): Promise<{ uploadUrl: string; providerVideoId: string }> {
    this.assertConfigured();
    const b64 = (v: string) => Buffer.from(v).toString('base64');
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/stream?direct_user=true`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(opts.uploadLength),
          'Upload-Metadata': `name ${b64(opts.title)},requiresignedurls,maxdurationseconds ${b64('21600')}`,
        },
      },
    );
    const uploadUrl = res.headers.get('location');
    const providerVideoId = res.headers.get('stream-media-id');
    if (!res.ok || !uploadUrl || !providerVideoId) {
      const body = await res.text().catch(() => '');
      this.logger.error(`Stream upload URL request failed: ${res.status} ${body.slice(0, 300)}`);
      // 413 = no Stream plan, or storage minutes used up. Each pending upload also
      // reserves maxdurationseconds (6 h) of storage until it finishes.
      if (res.status === 413) {
        throw new ServiceUnavailableException({
          message: 'Cloudflare Stream storage is full or no Stream plan is active. Buy Stream storage minutes in the Cloudflare dashboard (Images & Stream → Plans) or delete unused videos.',
          code: 'STREAM_QUOTA_EXCEEDED',
        });
      }
      throw new ServiceUnavailableException({ message: 'Could not start the video upload. Please try again.', code: 'STREAM_UPLOAD_FAILED' });
    }
    return { uploadUrl, providerVideoId };
  }

  async getVideoDetails(providerVideoId: string): Promise<StreamVideoDetails> {
    this.assertConfigured();
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/stream/${providerVideoId}`,
      { headers: { Authorization: `Bearer ${this.apiKey}` } },
    );
    if (!res.ok) throw new Error(`Stream video lookup failed: ${res.status}`);
    const { result }: any = await res.json();
    return {
      uid: result.uid,
      state: result.status?.state,
      pctComplete: result.status?.pctComplete != null ? Number(result.status.pctComplete) : null,
      readyToStream: !!result.readyToStream,
      durationSeconds: result.duration > 0 ? Math.round(result.duration) : null,
      hlsUrl: result.playback?.hls || null,
      errorReason: result.status?.errorReasonText || result.status?.errorReasonCode || null,
    };
  }

  async getUploadUrl(): Promise<VideoUploadUrl> {
    throw new Error('Use createTusUpload for Cloudflare Stream uploads.');
  }

  async isVideoReady(providerVideoId: string): Promise<boolean> {
    return (await this.getVideoDetails(providerVideoId)).state === 'ready';
  }

  async deleteVideo(providerVideoId: string): Promise<void> {
    this.assertConfigured();
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/stream/${providerVideoId}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${this.apiKey}` } },
    );
    if (!res.ok && res.status !== 404) throw new Error(`Stream delete failed: ${res.status}`);
  }

  private assertConfigured() {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        message: 'Video uploads need Cloudflare Stream to be configured (VIDEO_PROVIDER_ACCOUNT_ID / VIDEO_PROVIDER_API_KEY).',
        code: 'STREAM_NOT_CONFIGURED',
      });
    }
  }
}
