/**
 * Video Provider Interface
 *
 * All video providers must implement this interface.
 * This abstraction ensures the platform can switch providers
 * (Cloudflare Stream → Mux, etc.) without changing business logic.
 *
 * IMPORTANT: No implementation should ever expose raw video URLs
 * or storage credentials to the frontend.
 */

export interface PlaybackAuthorization {
  /**
   * Provider-specific playback token/signed URL.
   * Only the information the player needs — never raw storage URLs.
   */
  token?: string;
  signedUrl?: string;
  dashUrl?: string;
  hlsUrl?: string;
  /** Short-lived: seconds until expiry */
  expiresIn: number;
  /** Provider name for the player to use the correct SDK */
  provider: string;
  /** Whether DRM is active for this playback */
  drmEnabled: boolean;
  /** Playback ID within the provider */
  playbackId: string;
  /** Watermark configuration to pass to player */
  watermark?: WatermarkConfig;
}

export interface WatermarkConfig {
  text: string[];       // Lines of text
  opacity: number;      // 0.0 – 1.0
  movePeriodSeconds: number;
}

export interface VideoUploadUrl {
  uploadUrl: string;
  providerVideoId: string;
}

export interface VideoProviderInterface {
  readonly providerName: string;

  /**
   * Generate a short-lived signed playback authorization.
   * Never returns raw storage URLs or credentials.
   */
  generatePlaybackAuthorization(
    providerVideoId: string,
    ttlSeconds: number,
    watermark?: WatermarkConfig,
    /** Provider data stored with the video (e.g. its unsigned manifest URL). */
    opts?: { hlsUrl?: string | null },
  ): Promise<PlaybackAuthorization>;

  /**
   * Get a direct upload URL for a new video.
   */
  getUploadUrl(options: { title: string; requireSignedUrls?: boolean }): Promise<VideoUploadUrl>;

  /**
   * Check whether a video is ready for playback.
   */
  isVideoReady(providerVideoId: string): Promise<boolean>;

  /**
   * Delete a video from the provider.
   */
  deleteVideo(providerVideoId: string): Promise<void>;
}
